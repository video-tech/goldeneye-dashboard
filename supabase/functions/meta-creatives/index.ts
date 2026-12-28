// meta-creatives: what each ad actually is. For every client ad account it reads each ad's creative
// (pictures, video ids, wording), says whether an ad repeats an older one, and has the model write one
// plain line for each picture. The pictures themselves are never stored or shown.
// Separate from meta-sync on purpose: the morning audit waits on that one.
//
// Modes (POST body):
//   { mode: "check", client? }   Can the token read creatives? Writes nothing, needs no tables.
//   {}                           Load new and edited ads, judge them, describe new pictures. pg_cron, daily.
//   { client, describe: 80 }     One client, describing up to 80 pictures.
// A first load of a big account takes several runs; each carries on where the last stopped.
//
// Who may call: the x-cron-secret header, or a signed-in admin.
// Secrets: META_ACCESS_TOKEN (ads_read), MAKE_WEBHOOK_SECRET, OPENAI_API_KEY. All already set.
// Schema: meta-creatives/schema.sql, then deploy, then schedule.sql.

import { createClient } from "npm:@supabase/supabase-js@2";
import { adminCheck, cronCheck } from "../_shared/admin-auth.ts";
import { pickAccounts, scrubToken } from "../meta-sync/parse.ts";
import { checkAccount, syncAccounts, type Deps } from "./run.ts";

const TIME_BUDGET_MS = 120_000; // the gateway kills at 150s
const DESCRIBE_PER_ACCOUNT = 25;

async function loadAccounts(db: any, onlyClient?: string) {
    const { data, error } = await db.from("clients").select("name, status, ad_account_id");
    if (error) throw new Error(`clients: ${error.message}`);
    // A client split out of another's ad account by campaign has a made-up account id Meta doesn't know
    const { data: splits, error: splitErr } = await db.from("campaign_splits").select("split_account");
    const madeUp = new Set(splitErr ? [] : (splits ?? []).map((s: any) => String(s.split_account)));
    return pickAccounts((data ?? []).filter((c: any) => !madeUp.has(String(c.ad_account_id ?? "").replace(/\D/g, ""))), onlyClient);
}

Deno.serve(async (req: Request) => {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json().catch(() => ({}));

    if (!cronCheck(req, Deno.env.get("MAKE_WEBHOOK_SECRET"))) {
        const who = await adminCheck(db, req);
        if (!who.ok) {
            console.warn(`meta-creatives REFUSED: ${who.reason}`);
            return Response.json({ error: who.reason }, { status: 403 });
        }
    }
    const token = (Deno.env.get("META_ACCESS_TOKEN") ?? "").trim();
    if (!token) return Response.json({ error: "META_ACCESS_TOKEN isn't set" }, { status: 500 });

    const deps: Deps = {
        db, fetch, token, openaiKey: Deno.env.get("OPENAI_API_KEY") ?? undefined,
        now: Date.now, deadline: Date.now() + TIME_BUDGET_MS,
        describeLimit: Math.max(0, Math.min(100, Number(body?.describe ?? DESCRIBE_PER_ACCOUNT) || 0)),
    };

    try {
        const accounts = await loadAccounts(db, body?.client);
        if (!accounts.length) return Response.json({ ok: false, reason: `No ad account on file for ${body?.client ?? "any client"}.` });
        if (body?.mode === "check") {
            const out = [];
            for (const a of accounts) {
                try { out.push(await checkAccount(deps, a)); }
                catch (e) { out.push({ client: a.client_name, ok: false, reason: scrubToken(String((e as Error).message)) }); }
            }
            return Response.json({ ok: out.every((o) => o.ok), accounts: out });
        }
        const results = await syncAccounts(deps, accounts);
        console.log(`meta-creatives: ${JSON.stringify(results).slice(0, 2000)}`);
        return Response.json({ results });
    } catch (e) {
        const msg = scrubToken(String((e as Error).message));
        console.error(`meta-creatives failed: ${msg}`);
        return Response.json({ error: msg }, { status: 500 });
    }
});
