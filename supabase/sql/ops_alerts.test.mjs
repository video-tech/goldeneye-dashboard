// Runs the real client_cadence.sql, touchpoint_email_feed.sql and ops_alerts.sql (twice) in PGlite, with the pull and sync
// checks stubbed: each kind of problem shows up once with a fix, archived clients never do, time gates hold, cadence lines are
// marked provisional until a feed logs, one broken check never hides the others, the bot wrapper needs the secret, and a
// signed-in non-admin is refused.
//   PGLITE_DIR=/path/to/dir node supabase/sql/ops_alerts.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const CADENCE = read('client_cadence.sql'), EMAIL = read('touchpoint_email_feed.sql'), OPS = read('ops_alerts.sql');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

// 2026-12-30 is a Wednesday. 18:00 UTC = 11:00 Mountain; 15:00 UTC = 08:00 Mountain.
const LATE = '2026-12-30T18:00:00Z', EARLY = '2026-12-30T15:00:00Z';

async function fresh(ops = OPS, { brokenPull = false } = {}) {
    const db = new PGlite();
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
        create function auth.email() returns text language sql stable as $$ select null::text $$;
        create table admin_flag (v boolean); insert into admin_flag values (false);
        create function current_user_is_admin() returns boolean language sql stable as $$ select v from admin_flag $$;
        create schema vault;
        create table vault.secrets (name text primary key, secret text, description text);
        create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets;
        create function vault.create_secret(p_secret text, p_name text, p_description text default null) returns void language sql as
            $$ insert into vault.secrets values (p_name, p_secret, p_description) $$;
        create table clients (id uuid primary key default gen_random_uuid(), name text, status text, client_email text,
                              ad_account_id text, contract_start_date text, created_at timestamptz default now(), current_stage text);
        create table client_contacts (client_name text, contact_name text, email text, phone text);
        create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
        create table meta_sync_state (client_name text, ad_account_id text, last_run_at timestamptz, last_window text, last_error text);
        create table seo_sync_state (client_name text, source text, last_run_at timestamptz, last_error text);
        create table client_ghl_contacts (client_name text, email text, status text, checked_at timestamptz);
        create table ghl_accounts (client_name text, status text, last_error text, updated_at timestamptz);
        create table morning_audits (id bigint generated always as identity, created_at timestamptz, html_body text);
        create schema cron;
        create table cron.job (jobid int, jobname text);
        create table cron.job_run_details (jobid int, status text, start_time timestamptz, return_message text);
        insert into clients (name, status, client_email, contract_start_date, current_stage) values
            ('New Co', 'active', 'a@newco.example', '2026-12-20', 'Onboarding'),
            ('Steady Co', 'active', 'b@steady.example', '2026-01-01', 'Optimizing'),
            ('Gone Co', 'archived', 'c@gone.example', '2026-01-01', 'Optimizing');
        insert into meta_sync_state values
            ('Steady Co', '1', now(), null, 'OAuthException 200: Ad account owner has NOT grant ads_read'),
            ('Gone Co', '2', now(), null, 'OAuthException 200: NOT grant'),
            ('New Co', '3', now(), null, 'partial: one week skipped');
        insert into seo_sync_state values ('Steady Co', 'gsc', now(), 'GSC 403 on sc-domain:steady.example');
        insert into client_ghl_contacts values ('New Co', 'a@newco.example', 'missing', now()), ('Steady Co', 'b@steady.example', 'missing', now());
        insert into ghl_accounts values ('New Co', 'created', 'install timed out', now());
        insert into cron.job values (1, 'seo-sync-daily');
        insert into cron.job_run_details values (1, 'failed', '2026-12-30T17:00:00Z', 'ERROR: boom'), (1, 'failed', '2026-12-28T17:00:00Z', 'old');
        create function daily_pull_check(p_send boolean default true, p_day date default null) returns jsonb language plpgsql as $$
        begin ${brokenPull ? "raise exception 'pull check broke';" : ''} return '{"ok":true,"missing":["Steady Co"]}'::jsonb; end $$;
        create function meta_sync_check(p_send boolean default true) returns jsonb language sql as $$ select '{"ok":true,"behind":["New Co"]}'::jsonb $$;
    `);
    await db.exec(CADENCE);
    await db.exec(EMAIL);
    await db.exec(ops); await db.exec(ops);
    return db;
}
const alerts = async (db, at) => (await db.query(`select * from ops_alerts($1::timestamptz)`, [at])).rows;

async function run(ops = OPS) {
    const r = {};
    let db = await fresh(ops);
    let a = await alerts(db, LATE);
    const has = (area, client, re) => a.some((x) => x.area === area && (client === null ? x.client_name === null : x.client_name === client) && (!re || re.test(x.what)));
    r.cadenceRed = a.some((x) => x.area === 'Client contact' && x.client_name === 'New Co' && x.severity === 'red');
    r.cadenceProvisional = a.filter((x) => x.area === 'Client contact' && /text|email/i.test(x.what)).every((x) => /provisional/.test(x.what));
    r.pullMissing = has('Daily ad pull', 'Steady Co');
    r.metaBehind = has('Meta sync', 'New Co', /behind/);
    r.metaAccess = has('Meta sync', 'Steady Co', /can't read/);
    r.metaAccessFix = a.some((x) => x.client_name === 'Steady Co' && /Golden Eye Sync/.test(x.what_to_do));
    r.noArchived = !a.some((x) => x.client_name === 'Gone Co');
    r.partialNotAlerted = !a.some((x) => x.area === 'Meta sync' && x.client_name === 'New Co' && /partial/.test(x.what));
    r.seo403 = a.some((x) => x.area === 'SEO sync (gsc)' && /service account/.test(x.what_to_do));
    r.ghlContactOnboardingOnly = has('GHL contact', 'New Co') && !has('GHL contact', 'Steady Co');
    r.ghlAccount = has('GHL account', 'New Co');
    r.cronRecentOnly = a.some((x) => x.area === 'Scheduled job' && /failed 1 time in/.test(x.what));
    r.noAuditCard = has('Morning audit', null);
    r.everyLineHasFix = a.every((x) => x.what && x.what_to_do);

    const early = await alerts(db, EARLY);
    r.timeGates = !early.some((x) => ['Daily ad pull', 'Morning audit'].includes(x.area)) && !early.some((x) => x.area === 'Meta sync' && /behind/.test(x.what));

    await db.exec(`insert into morning_audits (created_at) values ('2026-12-30T16:10:00Z')`);
    r.auditCardClears = !(await alerts(db, LATE)).some((x) => x.area === 'Morning audit');

    // Once a text and an email have been logged, cadence lines are no longer provisional.
    const nc = (await db.query(`select id from clients where name = 'New Co'`)).rows[0].id;
    await db.query(`insert into client_touchpoints (client_id, channel, occurred_at, source, source_ref, written_by, created_at) values
        ($1, 'text', '2026-12-21T18:00:00Z', 'imessage', 't1', 'n8n', '2026-12-29T18:00:00Z'),
        ($1, 'email', '2026-12-21T18:00:00Z', 'gmail', 'e1', 'n8n', '2026-12-29T18:00:00Z')`, [nc]);
    a = await alerts(db, LATE);
    r.notProvisionalOnceLive = a.filter((x) => x.area === 'Client contact').length > 0 && !a.some((x) => /provisional/.test(x.what));

    // A feed that went quiet: last n8n row for imessage is 3 days old at a later time.
    a = await alerts(db, '2027-01-02T18:00:00Z');
    r.quietFeed = a.some((x) => x.area === 'Contact feed' && /imessage/.test(x.what));

    // Bot wrapper.
    const secret = (await db.query(`select decrypted_secret s from vault.decrypted_secrets where name = 'touchpoint_ingest_secret'`)).rows[0].s;
    let refused = false;
    try { await db.query(`select ops_alerts_for_bots('nope')`); } catch (e) { refused = /refused/.test(e.message); }
    r.botNeedsSecret = refused;
    const j = (await db.query(`select ops_alerts_for_bots($1) j`, [secret])).rows[0].j;
    r.botJson = Array.isArray(j.alerts) && j.alerts.length > 0 && j.alerts[0].severity === 'red';

    // Signed-in non-admin refused; admin allowed.
    await db.exec(`set request.jwt.claims = '{"role":"authenticated"}'`);
    let denied = false;
    try { await alerts(db, LATE); } catch (e) { denied = /admins/.test(e.message); }
    r.nonAdminRefused = denied;
    await db.exec(`update admin_flag set v = true`);
    r.adminAllowed = (await alerts(db, LATE)).length > 0;
    await db.exec(`reset request.jwt.claims`);
    r.anonCantCall = (await db.query(`select has_function_privilege('anon', 'public.ops_alerts(timestamptz)', 'execute') a`)).rows[0].a === false;
    await db.close();

    // One broken check never hides the others.
    db = await fresh(ops, { brokenPull: true });
    a = await alerts(db, LATE);
    r.brokenCheckReported = a.some((x) => x.area === 'Daily ad pull' && /Could not run/.test(x.what)) && a.some((x) => x.area === 'GHL account');
    await db.close();
    return r;
}

const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);

const breaks = {
    'archived clients included': OPS.replace("where c.status = 'active' and m.last_error is not null", "where m.last_error is not null"),
    'no time gate on pull': OPS.replace('if v_mins >= 10 * 60 then', 'if true then'),
    'never provisional': OPS.replace("and not v_text_live then", "and false then"),
    'secret not checked': OPS.replace("coalesce(v_given, '') <> v_secret", 'false'),
    'admin check dropped': OPS.replace("and not public.current_user_is_admin() then", "and false then"),
    'pull error hides list': OPS.replace("what := 'Could not run the pull check: ' || sqlerrm;", "raise; what := '';"),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === OPS) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = await run(src); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
