// meta-sync: per-ad daily numbers and the ad account change log, from Meta's Graph API into
// meta_ad_daily and meta_activity. Golden Eye's daily_reports (the Make pull) is account level,
// so before this nothing could say which ad did what, or line a change up against its effect.
// The weekly report reads both (buildReportAdActivityBlock in app.js).
//
// Modes (POST body):
//   {}                                   daily: the last 8 days for every client. pg_cron, daily.
//   { mode: "backfill", days: 90, client? }  Up to 180 days, one client or all.
//   { mode: "backfill", days: 90, client, chunked: true, skip_days: 42 }
//        For an account Meta refuses big requests for: straight to 7-day pieces (no doomed first
//        attempt), leaving out the newest 42 days because they are already loaded.
//   { mode: "check", client? }           Can the token read each client's ad account?
//   { mode: "fill" }                     Yesterday's ad rows for accounts that spent but have none yet.
//                                        pg_cron, every 15 min in the morning (morning_audit_wait_for_data.sql).
//
// Who may call: the x-cron-secret header (pg_cron, or a one-off call from the SQL Editor), or a
// signed-in admin. Refused calls are logged as "meta-sync REFUSED: …".
//
// Secrets:  META_ACCESS_TOKEN  a System User token with ads_read only. Never logged: Meta's
//                              paging links carry it, so every error string goes through scrubToken.
//           MAKE_WEBHOOK_SECRET (the cron secret, shared with the other scheduled functions)
// Schema:   meta-sync/schema.sql, then supabase/sql/rename_client.sql. Schedule: schedule.sql.

import { createClient } from "npm:@supabase/supabase-js@2";
import { adminCheck, cronCheck } from "../_shared/admin-auth.ts";
import {
    parseInsights, parseActivities, isRateLimit, scrubToken, windowEndingYesterday,
    pickAccounts, windowsInChunks, accountsToFill, runPool, type AdDayRow, type ActivityRow,
} from "./parse.ts";

const GRAPH = "https://graph.facebook.com/v21.0";
const DAILY_DAYS = 8;          // Meta keeps attributing leads to the click day for 7 days
const MAX_BACKFILL_DAYS = 180;
const TIME_BUDGET_MS = 120_000; // stop starting new clients past this; the gateway kills at 150s
// When Meta refuses a big request for an account (error code 2, "service temporarily unavailable",
// seen on Caliber Cabinets at 30 and 90 days while its 8-day daily pull worked), the same window is
// pulled in pieces this long, each retried once.
const CHUNK_DAYS = 7;
const PARALLEL_ACCOUNTS = 3; // clients synced at once, so one slow account can't use the whole budget
const REQUEST_DEADLINE_MS = 135_000; // no new piece starts past this, measured from the start of the request (the gateway kills at 150s)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class GraphError extends Error {
    constructor(message: string, public code?: number) { super(message); }
}

async function graphGetAll(url: string, token: string, maxPages = 40): Promise<any[]> {
    const out: any[] = [];
    let next: string | null = url;
    for (let page = 0; next && page < maxPages; page++) {
        const res = await fetch(next, { headers: { Authorization: `Bearer ${token}` } });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json?.error) {
            const e = json?.error ?? {};
            throw new GraphError(scrubToken(`${e.type ?? "Graph"} ${e.code ?? res.status}: ${e.message ?? res.statusText}`), Number(e.code));
        }
        out.push(json);
        next = json?.paging?.next ?? null;
    }
    return out;
}

function insightsUrl(acct: string, since: string, until: string) {
    const p = new URLSearchParams({
        level: "ad",
        time_increment: "1",
        time_range: JSON.stringify({ since, until }),
        fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,impressions,reach,inline_link_clicks,actions",
        limit: "500",
    });
    return `${GRAPH}/act_${acct}/insights?${p}`;
}

function activitiesUrl(acct: string, since: string, until: string) {
    const p = new URLSearchParams({
        since: String(Math.floor(Date.parse(since + "T00:00:00Z") / 1000)),
        // through the end of `until`
        until: String(Math.floor(Date.parse(until + "T00:00:00Z") / 1000) + 86400),
        fields: "event_time,event_type,translated_event_type,object_id,object_name,object_type,actor_id,actor_name,application_name,extra_data",
        limit: "500",
    });
    return `${GRAPH}/act_${acct}/activities?${p}`;
}

async function upsertChunks(db: any, table: string, rows: any[], onConflict: string) {
    for (let i = 0; i < rows.length; i += 500) {
        const { error } = await db.from(table).upsert(rows.slice(i, i + 500), { onConflict });
        if (error) throw new Error(`${table}: ${error.message}`);
    }
}

async function loadAccounts(db: any, onlyClient?: string) {
    const { data, error } = await db.from("clients").select("name, status, ad_account_id");
    if (error) throw new Error(`clients: ${error.message}`);
    // A client split out of another's ad account by campaign (supabase/sql/campaign_split.sql) has a made-up account id Meta
    // doesn't know: its numbers come from the source account's sync. No table yet = nobody is split.
    const { data: splits, error: splitErr } = await db.from("campaign_splits").select("split_account");
    const madeUp = new Set(splitErr ? [] : (splits ?? []).map((s: any) => String(s.split_account)));
    const real = (data ?? []).filter((c: any) => !madeUp.has(String(c.ad_account_id ?? "").replace(/\D/g, "")));
    return pickAccounts(real, onlyClient);
}

async function syncWindow(db: any, token: string, a: { ad_account_id: string; client_name: string }, since: string, until: string) {
    const ctx = { client_name: a.client_name, ad_account_id: a.ad_account_id };

    const insightPages = await graphGetAll(insightsUrl(a.ad_account_id, since, until), token);
    const adRows: AdDayRow[] = insightPages.flatMap((j) => parseInsights(j, ctx));
    await upsertChunks(db, "meta_ad_daily", adRows, "ad_account_id,date,ad_id");

    const activityPages = await graphGetAll(activitiesUrl(a.ad_account_id, since, until), token);
    // The same change can come back on two pages if it straddles a page boundary
    const seen = new Set<string>();
    const actRows: ActivityRow[] = activityPages.flatMap((j) => parseActivities(j, ctx))
        .filter((r) => !seen.has(r.event_key) && seen.add(r.event_key));
    await upsertChunks(db, "meta_activity", actRows, "event_key");

    return { since, until, ad_rows: adRows.length, changes: actRows.length, significant: actRows.filter((r) => r.significant).length };
}

// The same window in short pieces. A piece that fails twice is skipped and named, and the rest still
// load, so one bad week no longer costs the whole history. If nothing at all loads, the last error
// is thrown so the caller reports it exactly as before. A rate limit stops everything at once.
async function syncInChunks(db: any, token: string, a: { ad_account_id: string; client_name: string }, days: number, deadline: number, skipDays = 0) {
    // skipDays leaves out the newest pieces, for a rerun that only needs the older history
    const windows = windowsInChunks(new Date(), days, CHUNK_DAYS).slice(Math.ceil(Math.max(0, skipDays) / CHUNK_DAYS));
    if (!windows.length) throw new Error(`nothing to load: skip_days (${skipDays}) covers all ${days} days`);
    let ad_rows = 0, changes = 0, significant = 0, loaded = 0;
    const failed: string[] = [];
    let lastErr: unknown = null;
    for (const w of windows) {
        if (Date.now() > deadline) { failed.push(`${w.since}..${w.until} (out of time)`); continue; }
        let done = false;
        for (let attempt = 0; attempt < 2 && !done; attempt++) {
            try {
                const r = await syncWindow(db, token, a, w.since, w.until);
                ad_rows += r.ad_rows; changes += r.changes; significant += r.significant; loaded++;
                done = true;
            } catch (e) {
                lastErr = e;
                if (e instanceof GraphError && isRateLimit(e)) throw e;
                if (attempt === 0) await sleep(1500);
            }
        }
        if (!done) failed.push(`${w.since}..${w.until}`);
    }
    if (!loaded) throw lastErr ?? new Error("no window could be loaded");
    return {
        since: windows[windows.length - 1].since, until: windows[0].until,
        ad_rows, changes, significant, chunked: true as const, failed_windows: failed,
    };
}

// One big request first, which is how every other account works. If Meta refuses it, fall back to pieces.
async function syncAccount(
    db: any, token: string, a: { ad_account_id: string; client_name: string }, days: number,
    opts: { chunked?: boolean; skipDays?: number; deadline?: number } = {},
) {
    const deadline = opts.deadline ?? Date.now() + REQUEST_DEADLINE_MS;
    // Asked for pieces outright (an account Meta is known to refuse big requests for): no first attempt
    if (opts.chunked && days > CHUNK_DAYS) return await syncInChunks(db, token, a, days, deadline, opts.skipDays ?? 0);
    const { since, until } = windowEndingYesterday(new Date(), days);
    try {
        return await syncWindow(db, token, a, since, until);
    } catch (e) {
        if (days <= CHUNK_DAYS || (e instanceof GraphError && isRateLimit(e))) throw e;
        console.warn(`meta-sync ${a.client_name}: ${scrubToken(String((e as Error).message))}; retrying in ${CHUNK_DAYS}-day pieces`);
        return await syncInChunks(db, token, a, days, deadline);
    }
}

async function recordState(db: any, client: string, patch: Record<string, unknown>) {
    await db.from("meta_sync_state").upsert({ client_name: client, ...patch }, { onConflict: "client_name" });
}

Deno.serve(async (req: Request) => {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json().catch(() => ({}));
    const mode = body?.mode ?? "daily";

    // Who's asking, before anything is read. Unlike client-summary, the cron secret may run every
    // mode: they all only read from Meta and write these two tables (no model calls, no texts, no
    // money), and the secret lives only in Vault and function secrets. That lets the one-time
    // backfill and the token check run from the SQL Editor (schedule.sql has both).
    let caller: "cron" | "admin";
    if (cronCheck(req, Deno.env.get("MAKE_WEBHOOK_SECRET"))) {
        caller = "cron";
    } else {
        const who = await adminCheck(db, req);
        if (!who.ok) {
            console.warn(`meta-sync REFUSED: ${who.reason}`);
            return Response.json({ error: who.reason }, { status: 403 });
        }
        caller = "admin";
    }

    const token = (Deno.env.get("META_ACCESS_TOKEN") ?? "").trim();
    if (!token) {
        return Response.json({ error: "META_ACCESS_TOKEN isn't set. Create a System User token with ads_read and set it with supabase secrets set." }, { status: 500 });
    }

    try {
        if (mode === "check") {
            const accounts = await loadAccounts(db, body?.client);
            if (!accounts.length) return Response.json({ ok: false, reason: `No ad account on file for ${body?.client ?? "that client"}.` });
            const out = [];
            for (const a of accounts) {
                try {
                    const [j] = await graphGetAll(`${GRAPH}/act_${a.ad_account_id}?fields=name,account_status,currency,timezone_name`, token, 1);
                    out.push({ client: a.client_name, ok: true, name: j.name, account_status: j.account_status, currency: j.currency, timezone: j.timezone_name });
                } catch (e) {
                    out.push({ client: a.client_name, ok: false, reason: scrubToken(String((e as Error).message)) });
                }
            }
            return Response.json({ ok: out.every((o) => o.ok), accounts: out });
        }

        // Fill (2026-10-23): pg_cron calls this every 15 minutes in the morning, after the full daily sync,
        // so yesterday's ad rows are in before the morning audit lists the ads to turn off. Only accounts
        // that spent yesterday by the daily pull and still have no ad rows for it are asked, on a 2-day
        // window; when nobody is missing it makes no call to Meta at all.
        if (mode === "fill") {
            const yesterday = windowEndingYesterday(new Date(), 1).until;
            const spentAccts: string[] = [], haveAccts: string[] = [];
            const [accounts, dailyRes, stateRes] = await Promise.all([
                loadAccounts(db),
                // `*`: daily_reports carries a quoted "Leads" column, so a column list can 400
                db.from("daily_reports").select("*").eq("date", yesterday),
                db.from("meta_sync_state").select("client_name, last_window"),
            ]);
            if (dailyRes.error) throw new Error(`daily_reports: ${dailyRes.error.message}`);
            if (stateRes.error) throw new Error(`meta_sync_state: ${stateRes.error.message}`);
            for (const r of dailyRes.data ?? []) {
                const row: Record<string, unknown> = {};
                for (const k in r) row[k.toLowerCase().trim()] = (r as Record<string, unknown>)[k];
                if (parseFloat(String(row.spend ?? "")) > 0) spentAccts.push(String(row.ad_account_id ?? ""));
            }
            for (let from = 0; ; from += 1000) {
                const { data, error } = await db.from("meta_ad_daily").select("ad_account_id").eq("date", yesterday).range(from, from + 999);
                if (error) throw new Error(`meta_ad_daily: ${error.message}`);
                haveAccts.push(...(data ?? []).map((r: any) => String(r.ad_account_id)));
                if (!data || data.length < 1000) break;
            }
            const connectedClients = (stateRes.data ?? []).filter((s: any) => String(s.last_window ?? "").includes("..")).map((s: any) => s.client_name);
            const todo = accountsToFill(accounts, { spentAccts, haveAccts, connectedClients });
            const started = Date.now();
            let fillLimited = false;
            const results: any[] = await runPool(todo, PARALLEL_ACCOUNTS, async (a) => {
                try {
                    const r: any = await syncAccount(db, token, a, 2, { deadline: started + REQUEST_DEADLINE_MS });
                    // last_window is left alone: it records the full daily sync's window
                    await recordState(db, a.client_name, { ad_account_id: a.ad_account_id, last_run_at: new Date().toISOString(), last_error: null });
                    return { client: a.client_name, ...r };
                } catch (e) {
                    const msg = scrubToken(String((e as Error).message));
                    await recordState(db, a.client_name, { ad_account_id: a.ad_account_id, last_run_at: new Date().toISOString(), last_error: msg });
                    if (e instanceof GraphError && isRateLimit(e)) fillLimited = true;
                    return { client: a.client_name, error: msg };
                }
            }, () => !fillLimited && Date.now() - started <= TIME_BUDGET_MS,
               (a) => ({ client: a.client_name, skipped: fillLimited ? "Meta rate limit" : "out of time this run" }));
            if (todo.length) console.log(`meta-sync fill by ${caller} for ${yesterday}: ${JSON.stringify(results).slice(0, 2000)}`);
            return Response.json({ mode, yesterday, missing: todo.map((a) => a.client_name), results });
        }

        const days = mode === "backfill"
            ? Math.max(1, Math.min(MAX_BACKFILL_DAYS, Number(body?.days) || 90))
            : DAILY_DAYS;
        if (mode !== "daily" && mode !== "backfill") {
            return Response.json({ error: `Unknown mode ${mode}` }, { status: 400 });
        }

        const accounts = await loadAccounts(db, body?.client);
        const started = Date.now();
        const chunked = mode === "backfill" && body?.chunked === true;
        const skipDays = mode === "backfill" ? Math.max(0, Math.floor(Number(body?.skip_days) || 0)) : 0;
        // Rate limited: everything after would fail the same way, so nothing more starts. Tomorrow's run
        // re-pulls the whole window, so nothing is lost by stopping.
        let rateLimited = false;
        const results: any[] = await runPool(accounts, PARALLEL_ACCOUNTS, async (a) => {
            const t0 = Date.now();
            try {
                const r: any = await syncAccount(db, token, a, days, { chunked, skipDays, deadline: started + REQUEST_DEADLINE_MS });
                // A piece that could not load is named here, so it shows up in the sync state and not only a log
                const partial = r.failed_windows?.length ? `partial: ${r.failed_windows.length} window(s) not loaded: ${r.failed_windows.join(", ")}`.slice(0, 500) : null;
                await recordState(db, a.client_name, { ad_account_id: a.ad_account_id, last_run_at: new Date().toISOString(), last_error: partial, ...(skipDays > 0 ? {} : { last_window: `${r.since}..${r.until}` }) });
                return { client: a.client_name, seconds: Math.round((Date.now() - t0) / 1000), ...r };
            } catch (e) {
                const msg = scrubToken(String((e as Error).message));
                await recordState(db, a.client_name, { ad_account_id: a.ad_account_id, last_run_at: new Date().toISOString(), last_error: msg });
                console.error(`meta-sync ${a.client_name}: ${msg}`);
                if (e instanceof GraphError && isRateLimit(e)) rateLimited = true;
                return { client: a.client_name, error: msg };
            }
        }, () => !rateLimited && Date.now() - started <= TIME_BUDGET_MS,
           (a) => ({ client: a.client_name, skipped: rateLimited ? "Meta rate limit; the next run picks up the rest" : "out of time this run" }));
        console.log(`meta-sync ${mode} by ${caller}: ${JSON.stringify(results).slice(0, 2000)}`);
        return Response.json({ mode, days, results });
    } catch (e) {
        const msg = scrubToken(String((e as Error).message));
        console.error(`meta-sync failed: ${msg}`);
        return Response.json({ error: msg }, { status: 500 });
    }
});
