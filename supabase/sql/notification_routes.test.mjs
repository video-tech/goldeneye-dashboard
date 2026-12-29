// Runs the real daily_pull_check.sql and meta_sync_check.sql, then notification_routes.sql (twice), in PGlite: both checks
// still text exactly what they did (Tenny), a route change moves the text, nobody reachable means no text, and access.
//   PGLITE_DIR=/path/to/dir node supabase/sql/notification_routes.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const PULL = read('daily_pull_check.sql'), SYNC = read('meta_sync_check.sql'), ROUTES = read('notification_routes.sql');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function fresh(routes = ROUTES) {
    const db = new PGlite();
    const today = (await db.query(`select (now() at time zone 'America/Denver')::date d`)).rows[0].d;
    const ymd = (o) => { const d = new Date(today); d.setUTCDate(d.getUTCDate() + o); return d.toISOString().slice(0, 10); };
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
        create table user_profiles (email text, role text);
        create function current_user_is_admin() returns boolean language sql stable security definer set search_path to 'public' as $$
            select exists (select 1 from user_profiles p where lower(p.email) = lower(coalesce((auth.jwt() ->> 'email'), '')) and p.role = 'admin') $$;
        create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
        insert into vault.decrypted_secrets values ('make_onboarding_hook_secret', 's3cret');
        create schema net; create table net.sent (url text, body jsonb);
        create function net.http_post(url text, headers jsonb, body jsonb) returns bigint language sql as $$ insert into net.sent values (url, body) returning 1::bigint $$;
        create schema cron; create table cron.job (jobname text, schedule text, command text);
        create function cron.schedule(n text, s text, c text) returns int language sql as $$ insert into cron.job values (n, s, c) returning 1 $$;
        create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n returning true $$;
        create table clients (name text, status text, ad_account_id text, business_id text);
        create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
        create table meta_sync_state (client_name text, last_window text, last_error text);
        create table admin_alert_recipients (id serial, name text, phone text, active boolean);
        create table team_contacts (name text, phone text);
        insert into admin_alert_recipients (name, phone, active) values ('Tenny', '8017098501', true), ('Aidan', '8017870370', true);
        insert into team_contacts values ('KJ', '+639616184346');
        insert into clients values ('Steady', 'active', 'act_1', 'b1'), ('Behind', 'active', 'act_2', 'b2');
        insert into meta_sync_state values ('Behind', '${ymd(-9)}..${ymd(-2)}', null);
    `);
    for (let d = 2; d <= 8; d++) await db.query(`insert into daily_reports values ($1, '1', 1, 10)`, [ymd(-d)]);
    await db.exec(PULL); await db.exec(SYNC);
    await db.exec(routes); await db.exec(routes);
    return db;
}
const q1 = async (db, s) => (await db.query(s)).rows[0];
const sent = async (db) => (await db.query(`select body from net.sent`)).rows.map((r) => r.body);

async function run(routes = ROUTES) {
    const r = {};
    const db = await fresh(routes);
    const dry = (await q1(db, `select daily_pull_check(false) r`)).r;
    r.pullStillFindsMissing = dry.missing?.join() === 'Steady';
    r.dryShowsTenny = dry.to?.length === 1 && dry.to[0].name === 'Tenny' && dry.to[0].phone === '+18017098501';
    await db.query(`select daily_pull_check()`); await db.query(`select meta_sync_check()`);
    let s = await sent(db);
    r.bothTextTennyAsBefore = s.length === 2 && s.every((b) => b.recipients.length === 1 && b.recipients[0].phone === '+18017098501' && b.secret === 's3cret');
    r.sameShapeAsBefore = s[0].event === 'client_request' && s[0].kind === 'pull_check' && s[1].kind === 'meta_sync_check';
    await db.exec(`delete from net.sent; update notification_routes set recipients = array['Aidan', 'KJ'] where alert_key = 'daily_pull_check'`);
    await db.query(`select daily_pull_check()`);
    s = await sent(db);
    r.routeChangeMoves = s.length === 1 && s[0].recipients.map((x) => x.phone).join() === '+18017870370,+639616184346';
    await db.exec(`delete from net.sent; update notification_routes set recipients = array['Nobody'] where alert_key = 'meta_sync_check'`);
    const none = (await q1(db, `select meta_sync_check() r`)).r;
    r.nobodyMeansNoText = none.texted === false && none.reason === 'no recipients' && (await sent(db)).length === 0;
    await db.exec(`update notification_routes set recipients = array['Tenny'] where alert_key = 'meta_sync_check'; update admin_alert_recipients set active = false where name = 'Tenny'`);
    const off = (await q1(db, `select meta_sync_check() r`)).r;
    r.inactiveTennyNotTexted = off.reason === 'no recipients' && (await sent(db)).length === 0;
    await db.exec(`update notification_routes set active = false where alert_key = 'daily_pull_check'`);
    r.routeOffSendsNothing = (await q1(db, `select daily_pull_check() r`)).r.reason === 'no recipients';
    const priv = (role, f) => db.query(`select has_function_privilege('${role}', '${f}', 'execute') p`).then((x) => x.rows[0].p);
    r.privateFunctions = !(await priv('anon', 'notification_recipients(text)')) && !(await priv('authenticated', 'notification_recipients(text)'))
        && !(await priv('authenticated', 'daily_pull_check(boolean, date)')) && !(await priv('authenticated', 'meta_sync_check(boolean)'));
    r.routesKeptOnRerun = (await q1(db, `select count(*)::int n from notification_routes`)).n === 2;
    return r;
}

const res = await run();
for (const [k, v] of Object.entries(res)) ok(v, k);

const breaks = [
    ['first name ignored', ROUTES.replace("or lower(split_part(a.name, ' ', 1)) = lower(v_name)", 'or false'), (x) => true],
    ['no empty check', ROUTES.replace(/    if jsonb_array_length\(v_recipients\) = 0 then[\s\S]*?end if;\n\n/g, ''), (x) => !x.nobodyMeansNoText],
    ['inactive admins counted', ROUTES.replace('where coalesce(a.active, true)', 'where true'), (x) => !x.inactiveTennyNotTexted],
    ['intl number made US', ROUTES.replace("case when v_intl then '+' || v_phone else", "case when false then '' else"), (x) => !x.routeChangeMoves],
];
let caught = 0, applied = 0;
for (const [name, sql, isCaught] of breaks.slice(1)) {
    if (sql === ROUTES) { console.log('BREAK NOT APPLIED:', name); continue; }
    applied++;
    try { if (isCaught(await run(sql))) caught++; else console.log('NOT CAUGHT:', name); } catch { caught++; }
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${applied} breakages caught`);
process.exit(fail || caught < applied ? 1 : 0);
