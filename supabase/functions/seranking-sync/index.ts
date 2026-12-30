// SE Ranking sync — pulls tracked rank into seo_rank_locations / seo_keywords /
// seo_rank_checks for every client with a seranking_site_id set.
//
// Companion to seo-sync (Search Console) and ghl-lead-webhook (organic leads). This is the
// piece that answers "are we ranking for a term we don't have impressions on yet" — GSC
// only reports a query once it earns an impression, so a client at position 40 for a real
// money term is invisible to it. SE Ranking checks a keyword whether or not the client
// shows up yet. See CLAUDE.md, SEO measurement, for the fuller reasoning.
//
// Three calls per client, matching how SE Ranking's own data is shaped:
//   1. search engines  -> seo_rank_locations  (which cities/devices are tracked)
//   2. keyword list    -> seo_keywords        (site_engine_ids per keyword is recorded,
//                                               not assumed — see the comment on that below)
//   3. positions       -> seo_rank_checks     (organic AND map-pack rank, one row each)
//
// Deploy:  supabase functions deploy seranking-sync --project-ref hugnttsqucetldllfgoi
// Secret:  SERANKING_API_KEY
// Schema:  seranking-sync/schema.sql, then supabase/sql/rename_client.sql

import { createClient } from "npm:@supabase/supabase-js@2";
import { LOCAL_BASE, monthsBack, parseGbpKeywords, parseGbpMetrics, parseGbpSearches, parseReviews, parseReviewsOverview } from "./gbp-parse.ts";
import { mergeIdeaRows, parseLongtailKeywords, parseQuestionKeywords, pickSeedKeywords, unitsLeft } from "./content-ideas-parse.ts";
import { competitorDomain, keywordsToRetire, parseAuditList, parseAuditReport, parseCompetitorPositions, parseCompetitors, pickClientAudit, parseKeywordMetrics, parseKeywords, parsePositions, parsePotential, parseSearchEngines, parseSummary, parseTop10Domains, type KeywordMetricRow } from "./parse.ts";

const API_BASE = "https://api.seranking.com/v1/project-management";

// Confirmed from SE Ranking's own docs and examples (their getting-started page 403'd a
// direct fetch, but the Authorization: Token format is documented and shown working in
// their curl examples elsewhere). Untested against OUR key until the first live sync —
// that call is what actually proves it, the same way the Google auth code was built
// against the documented flow and confirmed by the first real token exchange.
function authHeaders(key: string): Record<string, string> {
    return { "Authorization": `Token ${key}`, "Content-Type": "application/json" };
}

async function seRankingGet(key: string, path: string): Promise<unknown> {
    const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders(key) });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`SE Ranking ${res.status} on ${path}: ${text.slice(0, 400)}`);
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`SE Ranking returned non-JSON from ${path}: ${text.slice(0, 400)}`);
    }
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

async function loadSeRankingClients(db: any, only?: string) {
    const { data, error } = await db.from("clients").select("name, status, seranking_site_id, gsc_property");
    if (error) throw new Error(`clients: ${error.message}`);
    const normalize = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return (data ?? []).filter((c: any) => {
        if (!c.seranking_site_id) return false;
        if (only && normalize(c.name) !== normalize(only)) return false;
        return true;
    });
}
// No status check here — same fix as seo-sync's loadSeoClients, found the same day. This
// is exactly what surfaced the bug: Midas Media's seranking_site_id was set and saved, but
// "Test SE Ranking" (which calls this same function) refused it with "no client... has a
// seranking_site_id set" because its status is 'paused'. Presence of seranking_site_id is
// meant to be the only switch, matching gsc_property's own rule.

async function upsertChunked(db: any, table: string, rows: any[], onConflict: string, chunk = 1000) {
    for (let i = 0; i < rows.length; i += chunk) {
        const { error } = await db.from(table).upsert(rows.slice(i, i + chunk), { onConflict });
        if (error) throw new Error(`${table}: ${error.message}`);
    }
}

async function saveState(db: any, clientName: string, patch: Record<string, unknown>) {
    const { error } = await db.from("seo_sync_state").upsert(
        [{ client_name: clientName, source: "seranking", last_run_at: new Date().toISOString(), ...patch }],
        { onConflict: "client_name,source" },
    );
    if (error) console.error(`seo_sync_state upsert failed for ${clientName}:`, error.message);
}

// The window a rank-tracking sync actually needs is small: a project's own history starts
// the day someone added the keyword, not 16 months ago like Search Console. 35 days
// comfortably covers "since the last successful run" even after a missed week, without
// ever asking SE Ranking for a range unrelated to what the account has tracked.
const HISTORY_DAYS = 35;

async function syncClient(db: any, key: string, client: { name: string; seranking_site_id: number; gsc_property?: string | null }) {
    const siteId = client.seranking_site_id;

    const engines = parseSearchEngines(await seRankingGet(key, `/sites/search-engines?site_id=${siteId}`));
    if (engines.length) {
        await upsertChunked(db, "seo_rank_locations", engines.map((e) => ({
            client_name: client.name,
            seranking_site_id: siteId,
            site_engine_id: e.site_engine_id,
            label: e.label,
            device: e.device,
            synced_at: new Date().toISOString(),
        })), "seranking_site_id,site_engine_id");
    }

    const keywords = parseKeywords(await seRankingGet(key, `/keywords?site_id=${siteId}`));
    if (keywords.length) {
        // active: true re-activates a keyword that was removed in SE Ranking and later added back
        await upsertChunked(db, "seo_keywords", keywords.map((k) => ({
            client_name: client.name,
            seranking_keyword_id: k.seranking_keyword_id,
            keyword: k.keyword,
            target_page: k.target_page,
            active: true,
        })), "client_name,keyword");

        // Keywords removed in SE Ranking stop showing in Golden Eye. Their stored rank history is
        // kept (active = false, never deleted), so a report for an older week still has it.
        const { data: current } = await db.from("seo_keywords").select("keyword").eq("client_name", client.name).eq("active", true);
        const retire = keywordsToRetire((current ?? []).map((r: any) => r.keyword), keywords);
        for (let i = 0; i < retire.length; i += 100) {
            const { error } = await db.from("seo_keywords").update({ active: false })
                .eq("client_name", client.name).in("keyword", retire.slice(i, i + 100));
            if (error) throw new Error(`retiring keywords: ${error.message}`);
        }
    }
    const keywordById = new Map(keywords.map((k) => [k.seranking_keyword_id, k.keyword]));

    const dateTo = new Date().toISOString().slice(0, 10);
    const dateFrom = new Date(Date.now() - HISTORY_DAYS * 86400000).toISOString().slice(0, 10);

    let checksWritten = 0;
    const metricsByKeyword = new Map<string, KeywordMetricRow>();
    for (const engine of engines) {
        // with_landing_pages=1: SE Ranking only includes each keyword's ranking page when asked.
        // Without it, every ranking_url is stored null.
        const raw = await seRankingGet(
            key,
            `/sites/positions?site_id=${siteId}&site_engine_id=${engine.site_engine_id}&date_from=${dateFrom}&date_to=${dateTo}&with_landing_pages=1`,
        );
        // Volume and CPC ride along in the same response. Across locations, the highest figure wins.
        for (const m of parseKeywordMetrics(raw, keywordById)) {
            const prev = metricsByKeyword.get(m.keyword);
            const hi = (a: number | null, b: number | null) => a == null ? b : b == null ? a : Math.max(a, b);
            metricsByKeyword.set(m.keyword, prev
                ? { keyword: m.keyword, search_volume: hi(prev.search_volume, m.search_volume), cpc: hi(prev.cpc, m.cpc), competition: hi(prev.competition, m.competition) }
                : m);
        }
        const checks = parsePositions(raw, keywordById);
        if (!checks.length) continue;
        await upsertChunked(db, "seo_rank_checks", checks.map((c) => ({
            client_name: client.name,
            keyword: c.keyword,
            site_engine_id: engine.site_engine_id,
            date: c.date,
            organic_rank: c.organic_rank,
            map_rank: c.map_rank,
            ranking_url: c.ranking_url,
        })), "client_name,keyword,site_engine_id,date");
        checksWritten += checks.length;
    }

    if (metricsByKeyword.size) {
        const now = new Date().toISOString();
        await upsertChunked(db, "seo_keywords", [...metricsByKeyword.values()].map((m) => ({
            client_name: client.name,
            keyword: m.keyword,
            search_volume: m.search_volume,
            cpc: m.cpc,
            competition: m.competition,
            metrics_updated_at: now,
        })), "client_name,keyword");
    }

    // The daily snapshot is extra: a failure here must not undo a rank sync that already
    // succeeded, so it reports its own error instead of throwing.
    let snapshot: string = "ok";
    try {
        snapshot = await syncProjectSnapshot(db, key, client, siteId);
    } catch (err) {
        snapshot = `error: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    }

    // Same rule for competitors: a client with none configured, or an endpoint that changes
    // shape, must not cost the rank sync that already worked.
    let competitors: string = "ok";
    try {
        competitors = await syncCompetitors(db, key, client, siteId, keywordById, engines, dateFrom, dateTo);
    } catch (err) {
        competitors = `error: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    }

    let audit: string = "ok";
    try {
        audit = await syncSiteAudit(db, key, client, siteId);
    } catch (err) {
        audit = `error: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    }

    return { engines: engines.length, keywords: keywords.length, rank_checks: checksWritten, keyword_metrics: metricsByKeyword.size, snapshot, competitors, audit };
}

// One row a day per client: SE Ranking's visibility and authority, for the SEO tab's trend lines.
// SEO potential ("room to grow") changes slowly and may cost API units, so it's fetched at most
// once every 7 days, and days between keep null in those columns.
async function syncProjectSnapshot(db: any, key: string, client: { name: string }, siteId: number): Promise<string> {
    const today = new Date().toISOString().slice(0, 10);
    const summary = parseSummary(await seRankingGet(key, `/sites/summary?site_id=${siteId}`));
    const row: Record<string, unknown> = { client_name: client.name, date: today, ...summary, synced_at: new Date().toISOString() };

    const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const { data: recent, error } = await db.from("seo_project_daily")
        .select("date").eq("client_name", client.name).gte("date", weekAgo)
        .not("seo_potential_value", "is", null).limit(1);
    if (error) throw new Error(`seo_project_daily read: ${error.message}`);

    let potential = "skipped (fetched in the last 7 days)";
    if (!recent?.length) {
        const p = parsePotential(await seRankingGet(key, `/analytics/seo-potential?site_id=${siteId}&top_n=3`));
        row.seo_potential_traffic = p.traffic;
        row.seo_potential_value = p.value;
        potential = "fetched";
    }

    const { error: upErr } = await db.from("seo_project_daily").upsert([row], { onConflict: "client_name,date" });
    if (upErr) throw new Error(`seo_project_daily: ${upErr.message}`);
    return `ok (potential ${potential})`;
}

// Competitors: who else ranks for this client's keywords. Three parts, all Project API, all on
// checks the account already pays for. See supabase/sql/seo_competitors.sql for the tables.
//
// The top-10 snapshot is the part worth protecting: SE Ranking keeps it about 14 days, so the
// daily copy here is the only long-run record of who owns a client's market, and it's what the
// quarterly review reads when choosing the next competitor to track.
async function syncCompetitors(
    db: any,
    key: string,
    client: { name: string },
    siteId: number,
    keywordById: Map<number, string>,
    engines: { site_engine_id: number }[],
    dateFrom: string,
    dateTo: string,
): Promise<string> {
    const competitors = parseCompetitors(await seRankingGet(key, `/competitors?site_id=${siteId}`));
    const now = new Date().toISOString();

    if (competitors.length) {
        await upsertChunked(db, "seo_competitors", competitors.map((c) => ({
            client_name: client.name,
            seranking_competitor_id: c.seranking_competitor_id,
            name: c.name,
            url: c.url,
            domain: c.domain,
            domain_trust: c.domain_trust,
            active: true,
            synced_at: now,
        })), "client_name,seranking_competitor_id");

        // Removed in SE Ranking: marked inactive, their history kept, exactly like keywords.
        // Never on an empty response, which is far more likely a hiccup than "they deleted all".
        const ids = competitors.map((c) => c.seranking_competitor_id);
        const { error: offErr } = await db.from("seo_competitors").update({ active: false })
            .eq("client_name", client.name).eq("active", true).not("seranking_competitor_id", "in", `(${ids.join(",")})`);
        if (offErr) throw new Error(`retiring competitors: ${offErr.message}`);
    }

    let rankRows = 0;
    for (const c of competitors) {
        // site_engine_id left off on purpose: one call returns every city for that competitor.
        const raw = await seRankingGet(
            key,
            `/competitors/positions?competitor_id=${c.seranking_competitor_id}&date_from=${dateFrom}&date_to=${dateTo}`,
        );
        const rows = parseCompetitorPositions(raw, keywordById);
        if (!rows.length) continue;
        await upsertChunked(db, "seo_competitor_ranks", rows.map((r) => ({
            client_name: client.name,
            seranking_competitor_id: c.seranking_competitor_id,
            keyword: r.keyword,
            site_engine_id: r.site_engine_id,
            date: r.date,
            rank: r.rank,
        })), "client_name,seranking_competitor_id,keyword,site_engine_id,date");
        rankRows += rows.length;
    }

    // Today's top 10, per city. Asked for today only: the endpoint needs an exact date, and a
    // day with no check simply returns nothing.
    const today = new Date().toISOString().slice(0, 10);
    let topRows = 0;
    for (const engine of engines) {
        const domains = parseTop10Domains(await seRankingGet(
            key,
            `/competitors/metrics?site_id=${siteId}&date=${today}&site_engine_id=${engine.site_engine_id}`,
        ));
        if (!domains.length) continue;
        await upsertChunked(db, "seo_serp_top10_daily", domains.map((d) => ({
            client_name: client.name,
            date: today,
            site_engine_id: engine.site_engine_id,
            domain: d.domain,
            visibility: d.visibility,
            backlinks: d.backlinks,
            ref_domains: d.ref_domains,
            synced_at: now,
        })), "client_name,date,site_engine_id,domain");
        topRows += domains.length;
    }

    return `ok (${competitors.length} tracked, ${rankRows} rank rows, ${topRows} top-10 rows)`;
}

// Site audit: SE Ranking crawls on each audit's own monthly schedule; this only notices a newer
// finished run and stores it once. One free read when nothing is new, two when something is.
async function syncSiteAudit(db: any, key: string, client: { name: string; gsc_property?: string | null }, siteId: number): Promise<string> {
    const audits = parseAuditList(await seRankingGet(key, `/audits?limit=100`));
    const gsc = String(client.gsc_property ?? "").replace(/^sc-domain:/i, "");
    const latest = pickClientAudit(audits, siteId, competitorDomain(gsc));
    if (!latest) return "ok (no finished audit for this project)";

    // Already stored? A run is identified by audit id plus the day SE Ranking last updated it.
    if (latest.last_update) {
        const { data: have, error } = await db.from("seo_site_audits").select("audit_time")
            .eq("client_name", client.name).eq("seranking_audit_id", latest.audit_id)
            .gte("audit_time", `${latest.last_update}T00:00:00Z`).limit(1);
        if (error) throw new Error(`seo_site_audits read: ${error.message}`);
        if (have?.length) return `ok (audit from ${latest.last_update} already stored)`;
    }

    const report = parseAuditReport(await seRankingGet(key, `/audits/report?audit_id=${latest.audit_id}`));
    const auditTime = report.audit_time ?? (latest.last_update ? `${latest.last_update}T00:00:00Z` : null);
    if (!auditTime) throw new Error(`audit ${latest.audit_id} has no audit_time`);

    const { error: upErr } = await db.from("seo_site_audits").upsert([{
        client_name: client.name,
        seranking_audit_id: latest.audit_id,
        audit_time: auditTime,
        score: report.score,
        pages_crawled: report.pages_crawled,
        errors: report.errors,
        warnings: report.warnings,
        notices: report.notices,
        passed: report.passed,
        domain_trust: report.domain_trust,
        issues: report.issues,
        synced_at: new Date().toISOString(),
    }], { onConflict: "client_name,seranking_audit_id,audit_time" });
    if (upErr) throw new Error(`seo_site_audits: ${upErr.message}`);
    return `ok (stored audit: score ${report.score}, ${report.issues.length} issues)`;
}

// ---------------------------------------------------------------------------
// Google Business Profile, through SE Ranking Local Marketing (built 2026-09-16)
// ---------------------------------------------------------------------------
// clients.seranking_local_id (the Local Marketing location id) is the switch. Its own sync state is
// seo_sync_state source 'gbp', so a GBP failure never marks the rank sync as failed.

async function localGet(key: string, path: string): Promise<any> {
    const res = await fetch(`${LOCAL_BASE}${path}`, { headers: authHeaders(key) });
    const text = await res.text();
    if (!res.ok) throw new Error(`SE Ranking Local ${res.status} on ${path.split("?")[0]}: ${text.slice(0, 300)}`);
    try { return JSON.parse(text); } catch { throw new Error(`SE Ranking Local returned non-JSON from ${path.split("?")[0]}: ${text.slice(0, 300)}`); }
}

async function loadGbpClients(db: any, only?: string) {
    const { data, error } = await db.from("clients").select("name, seranking_local_id");
    if (error) {
        // Before supabase/sql/gbp.sql has run the column doesn't exist; rank syncing must carry on
        if (/seranking_local_id/.test(error.message)) return [];
        throw new Error(`clients: ${error.message}`);
    }
    const normalize = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return (data ?? []).filter((c: any) => c.seranking_local_id && (!only || normalize(c.name) === normalize(only)));
}

// Google keeps about 18 months of Business Profile performance data.
const GBP_HISTORY_DAYS = 540;
// Google restates recent days for a while; re-fetching 45 days keeps them right.
const GBP_WINDOW_DAYS = 45;

async function syncGbp(db: any, key: string, client: { name: string; seranking_local_id: number }) {
    const loc = Number(client.seranking_local_id);
    const today = new Date();
    const day = (n: number) => new Date(today.getTime() - n * 86400000).toISOString().slice(0, 10);
    const yesterday = day(1);

    const { count: haveDays } = await db.from("gbp_daily").select("date", { count: "exact", head: true }).eq("client_name", client.name);
    const metrics = parseGbpMetrics(client.name, await localGet(key, `/locations/${loc}/gbp-metrics?from=${day(haveDays ? GBP_WINDOW_DAYS : GBP_HISTORY_DAYS)}&to=${yesterday}`));
    await upsertChunked(db, "gbp_daily", metrics, "client_name,date");

    const searches = parseGbpSearches(client.name, await localGet(key, `/locations/${loc}/gbp-searches?from=${monthsBack(today, 18)[0].from}&to=${yesterday}`));
    await upsertChunked(db, "gbp_searches_monthly", searches, "client_name,month");

    const { count: haveKeywords } = await db.from("gbp_keywords_monthly").select("month", { count: "exact", head: true }).eq("client_name", client.name);
    let keywordRows = 0;
    for (const m of monthsBack(today, haveKeywords ? 2 : 12)) {
        let token: string | null = null;
        let pages = 0;
        do {
            const q = `from=${m.from}&to=${m.to}&page_size=1000${token ? `&page_token=${encodeURIComponent(token)}` : ""}`;
            const { rows, next } = parseGbpKeywords(client.name, m.month, await localGet(key, `/locations/${loc}/gbp-keywords?${q}`));
            await upsertChunked(db, "gbp_keywords_monthly", rows, "client_name,month,keyword");
            keywordRows += rows.length;
            token = next;
        } while (token && ++pages < 10);
    }

    await upsertChunked(db, "gbp_reviews_daily",
        [parseReviewsOverview(client.name, today.toISOString().slice(0, 10), await localGet(key, `/locations/${loc}/reviews/overview`))],
        "client_name,date");
    const reviews = parseReviews(client.name, await localGet(key, `/locations/${loc}/reviews?limit=1000&sort=created_at&sort_order=desc`));
    await upsertChunked(db, "gbp_reviews", reviews, "client_name,review_id");

    return { days: metrics.length, months: searches.length, keywords: keywordRows, reviews: reviews.length };
}

async function saveGbpState(db: any, clientName: string, patch: Record<string, unknown>) {
    const { error } = await db.from("seo_sync_state").upsert(
        [{ client_name: clientName, source: "gbp", last_run_at: new Date().toISOString(), ...patch }],
        { onConflict: "client_name,source" },
    );
    if (error) console.error(`seo_sync_state (gbp) upsert failed for ${clientName}:`, error.message);
}

// ---------------------------------------------------------------------------
// Content ideas (built 2026-09-16) — the first thing here that spends Data API units
// ---------------------------------------------------------------------------
// Every other SE Ranking pull in this codebase uses the Project API (rank checks, competitors,
// audits), which the account's 25,000/month unit budget doesn't meter. The Data API's keyword
// discovery endpoints do: questions cost 10 credits per RETURNED keyword, longtail 1 credit per
// RETURNED keyword (seranking.com/api/data/keyword-research) — cost follows real rows returned,
// not the limit asked for, so a niche seed with few real questions costs less than the cap below
// suggests. Approved sizing (2026-09-16): 5 seeds/client, longtail capped at 25, questions at 15 —
// at most 5 * (25 + 15*10) = 875 units per client per run, run at most once a month per client.
const DATA_BASE = "https://api.seranking.com";
const IDEA_SEEDS_PER_CLIENT = 5;
const IDEA_LONGTAIL_LIMIT = 25;
const IDEA_QUESTIONS_LIMIT = 15;
// A floor, not a hope: if the account is already low this billing cycle (site audits, snapshots
// and the rest of this file all draw from the same pool), skip content ideas entirely this run
// rather than spend into a shortage that would starve something else. null (subscription
// endpoint's shape couldn't be read) fails OPEN — a metering hiccup shouldn't silently cancel
// every client's run every month.
const IDEA_UNITS_FLOOR = 3000;

async function dataApiGet(key: string, path: string): Promise<any> {
    const res = await fetch(`${DATA_BASE}${path}`, { headers: authHeaders(key) });
    const text = await res.text();
    if (!res.ok) throw new Error(`SE Ranking Data API ${res.status} on ${path.split("?")[0]}: ${text.slice(0, 300)}`);
    try { return JSON.parse(text); } catch { throw new Error(`SE Ranking Data API returned non-JSON from ${path.split("?")[0]}: ${text.slice(0, 300)}`); }
}

// Its own source ('content_ideas', added to seo_sync_state's check constraint by
// seo_content_ideas.sql) — never "seranking", which the rank sync above already owns. Sharing it
// would make a content-ideas run falsely mark the rank sync as "already ran today", or the reverse.
async function saveIdeasState(db: any, clientName: string, patch: Record<string, unknown>) {
    const { error } = await db.from("seo_sync_state").upsert(
        [{ client_name: clientName, source: "content_ideas", last_run_at: new Date().toISOString(), ...patch }],
        { onConflict: "client_name,source" },
    );
    if (error) console.error(`seo_sync_state (content_ideas) upsert failed for ${clientName}:`, error.message);
}

// The monthly content-ideas run read its "already ran this month" state with loadState(), which only exists in seo-sync's
// index.ts, so every run since it shipped failed with "loadState is not defined" (seen in seo_sync_state 2026-12-30).
async function loadState(db: any, clientName: string, source: string) {
    const { data } = await db
        .from("seo_sync_state")
        .select("*")
        .eq("client_name", clientName)
        .eq("source", source)
        .maybeSingle();
    return data;
}

async function loadContentIdeaClients(db: any, only?: string) {
    const { data, error } = await db.from("clients").select("name, seranking_site_id");
    if (error) throw new Error(`clients: ${error.message}`);
    const normalize = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return (data ?? []).filter((c: any) => c.seranking_site_id && (!only || normalize(c.name) === normalize(only)));
}

async function syncContentIdeasForClient(db: any, key: string, client: { name: string }) {
    const { data: activeKeywords, error } = await db.from("seo_keywords")
        .select("keyword, search_volume").eq("client_name", client.name).eq("active", true);
    if (error) throw new Error(`seo_keywords: ${error.message}`);
    if (!activeKeywords?.length) return "no tracked keywords yet";

    const seeds = pickSeedKeywords(client.name, activeKeywords, IDEA_SEEDS_PER_CLIENT);
    if (!seeds.length) return "every tracked keyword looks like a brand search — nothing usable as a seed";

    const rows: any[] = [];
    for (const seed of seeds) {
        const q = encodeURIComponent(seed);
        const longtail = parseLongtailKeywords(client.name, seed,
            await dataApiGet(key, `/v1/keywords/longtail?source=us&keyword=${q}&limit=${IDEA_LONGTAIL_LIMIT}`));
        const questions = parseQuestionKeywords(client.name, seed,
            await dataApiGet(key, `/v1/keywords/questions?source=us&keyword=${q}&limit=${IDEA_QUESTIONS_LIMIT}`));
        rows.push(...longtail, ...questions);
    }

    const merged = mergeIdeaRows(rows).map((r) => ({ ...r, last_seen: new Date().toISOString().slice(0, 10) }));
    // first_seen and dismissed are deliberately left out of the payload: PostgREST's upsert sets
    // every column it's given, and a column a row doesn't mention keeps its stored value (or the
    // table default, on insert) — so a repeat sighting never resets first_seen, and a sync can
    // never un-dismiss something an admin already dismissed.
    if (merged.length) await upsertChunked(db, "seo_content_ideas", merged, "client_name,keyword");
    return `${seeds.length} seed(s), ${merged.length} idea(s)`;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const ALLOWED_ORIGINS = [
    "https://goldeneye.midasmediafirm.com",
    "https://video-tech.github.io",
];

function corsHeaders(req: Request): Record<string, string> {
    const origin = req.headers.get("Origin") ?? "";
    return {
        "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Vary": "Origin",
    };
}

async function callerIsAdmin(db: any, req: Request): Promise<boolean> {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return false;
    const { data, error } = await db.auth.getUser(jwt);
    const email = data?.user?.email;
    if (error || !email) return false;
    const { data: profile } = await db.from("user_profiles").select("role").eq("email", email).maybeSingle();
    return profile?.role === "admin";
}

Deno.serve(async (req: Request) => {
    const cors = corsHeaders(req);
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

    try {
        const body = await req.json().catch(() => ({}));
        const only = body?.client ? String(body.client) : undefined;
        const mode = String(body?.mode ?? "sync");

        const db = createClient(
            Deno.env.get("SUPABASE_URL")!,
            Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
        );
        const key = Deno.env.get("SERANKING_API_KEY");
        if (!key) return Response.json({ error: "SERANKING_API_KEY is not set" }, { status: 500, headers: cors });

        if (mode === "check") {
            if (!await callerIsAdmin(db, req)) {
                return Response.json({ error: "admin sign-in required" }, { status: 403, headers: cors });
            }
            if (!only) return Response.json({ error: "check needs a client" }, { status: 400, headers: cors });
            // The Test Business Profile button: checks the location id typed in the box
            if (body?.local_id !== undefined) {
                const loc = String(body.local_id ?? "").replace(/\D/g, "");
                if (!loc) return Response.json({ ok: false, message: "Enter the SE Ranking Local location ID first." }, { headers: cors });
                try {
                    const l = await localGet(key, `/locations/${loc}`);
                    const connected = String(l?.connection_status ?? "") === "connected";
                    return Response.json({
                        ok: connected,
                        message: connected
                            ? `Connected — "${l?.title ?? "location " + loc}" is linked to its Google Business Profile.`
                            : `Found "${l?.title ?? "location " + loc}", but its Google connection is "${l?.connection_status ?? "unknown"}". Reconnect it in SE Ranking → Local Marketing.`,
                    }, { headers: cors });
                } catch (err) {
                    return Response.json({ ok: false, message: String((err as Error)?.message ?? err) }, { headers: cors });
                }
            }
            const [client] = await loadSeRankingClients(db, only);
            if (!client) {
                return Response.json({ ok: false, message: `No client named "${only}" has a seranking_site_id set.` }, { headers: cors });
            }
            try {
                const engines = parseSearchEngines(await seRankingGet(key, `/sites/search-engines?site_id=${client.seranking_site_id}`));
                return Response.json({
                    ok: true,
                    message: `Connected — project ${client.seranking_site_id}, ${engines.length} search engine(s) configured.`,
                }, { headers: cors });
            } catch (err) {
                return Response.json({ ok: false, message: String((err as Error)?.message ?? err) }, { headers: cors });
            }
        }

        if (mode === "content_ideas") {
            const ideaClients = await loadContentIdeaClients(db, only);
            if (!ideaClients.length) {
                return Response.json({ mode, results: {}, note: "no clients have a seranking_site_id set" }, { headers: cors });
            }
            const left = unitsLeft(await dataApiGet(key, "/v1/account/subscription").catch((err) => {
                console.error("seranking-sync: couldn't read units_left, proceeding anyway:", err);
                return null;
            }));
            if (left !== null && left < IDEA_UNITS_FLOOR) {
                return Response.json({ mode, results: {}, skipped: `only ${left} units left this cycle (floor is ${IDEA_UNITS_FLOOR})` }, { headers: cors });
            }
            const todayISO = new Date().toISOString().slice(0, 10);
            const ideaResults: Record<string, unknown> = {};
            for (const c of ideaClients) {
                try {
                    const st = await loadState(db, c.name, "content_ideas");
                    // Once a month per client, like the SEO-potential fetch — this call spends
                    // real units, unlike the daily rank sync it shares a function with.
                    if (!force && st?.last_daily_run && st.last_daily_run.slice(0, 7) === todayISO.slice(0, 7)) {
                        ideaResults[c.name] = "already ran this month";
                        continue;
                    }
                    ideaResults[c.name] = await syncContentIdeasForClient(db, key, c);
                    await saveIdeasState(db, c.name, { last_daily_run: todayISO, last_error: null });
                } catch (err) {
                    const msg = String((err as Error)?.message ?? err);
                    console.error(`seranking-sync content ideas failed for ${c.name}:`, msg);
                    await saveIdeasState(db, c.name, { last_error: msg.slice(0, 500) });
                    ideaResults[c.name] = `error: ${msg}`;
                }
            }
            return Response.json({ mode, results: ideaResults }, { headers: cors });
        }

        const clients = await loadSeRankingClients(db, only);
        const gbpClients = await loadGbpClients(db, only);
        if (!clients.length && !gbpClients.length) {
            return Response.json({ mode, results: {}, note: "no clients have a seranking_site_id or seranking_local_id set" }, { headers: cors });
        }

        // Business Profile first: it's a handful of fast calls and must not be starved by a slow rank sync
        const gbp: Record<string, unknown> = {};
        for (const c of gbpClients) {
            try {
                gbp[c.name] = await syncGbp(db, key, c);
                await saveGbpState(db, c.name, { last_daily_run: new Date().toISOString().slice(0, 10), last_error: null });
            } catch (err) {
                const msg = String((err as Error)?.message ?? err);
                console.error(`seranking-sync gbp failed for ${c.name}:`, msg);
                await saveGbpState(db, c.name, { last_error: msg.slice(0, 500) });
                gbp[c.name] = `error: ${msg}`;
            }
        }

        const results: Record<string, unknown> = {};
        for (const c of clients) {
            try {
                const counts = await syncClient(db, key, c);
                // Rank data synced. A snapshot failure is still surfaced in last_error, marked so
                // it's clearly not the rank sync failing.
                const sideErrors = [
                    String(counts.snapshot).startsWith("error:") ? `snapshot ${counts.snapshot}` : null,
                    String(counts.competitors).startsWith("error:") ? `competitors ${counts.competitors}` : null,
                    String(counts.audit).startsWith("error:") ? `audit ${counts.audit}` : null,
                ].filter(Boolean).join(" | ") || null;
                await saveState(db, c.name, { last_daily_run: new Date().toISOString().slice(0, 10), last_error: sideErrors });
                results[c.name] = counts;
            } catch (err) {
                // One client's rate limit or a shape SE Ranking changed must never stop the
                // other nine — same discipline as seo-sync. The raw failure lands in
                // last_error, readable from the SQL Editor, not just a function log.
                const msg = String((err as Error)?.message ?? err);
                console.error(`seranking-sync failed for ${c.name}:`, msg);
                await saveState(db, c.name, { last_error: msg.slice(0, 500) });
                results[c.name] = `error: ${msg}`;
            }
        }

        return Response.json({ mode, results, gbp }, { headers: cors });
    } catch (err) {
        console.error("seranking-sync failed:", err);
        return Response.json({ error: String((err as Error)?.message ?? err) }, { status: 500, headers: cors });
    }
});
