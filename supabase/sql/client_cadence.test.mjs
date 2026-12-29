// Runs supabase/sql/client_cadence.sql (twice) in PGlite and checks the contact cadence rules at fixed times.
//   PGLITE_DIR=/path/to/dir node supabase/sql/client_cadence.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const SQL = fs.readFileSync(path.join(here, 'client_cadence.sql'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function fresh(sql = SQL) {
    const db = new PGlite();
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
        create function auth.email() returns text language sql stable as $$ select auth.jwt() ->> 'email' $$;
        grant usage on schema auth, public to anon, authenticated;
        alter default privileges in schema public grant all on tables to anon, authenticated;
        create table user_profiles (email text, role text);
        create function current_user_is_admin() returns boolean language sql stable security definer set search_path to 'public' as $$
            select exists (select 1 from user_profiles p where lower(p.email) = lower(coalesce((auth.jwt() ->> 'email'), '')) and p.role = 'admin') $$;
        insert into user_profiles values ('info@midasmediafirm.com', 'admin');
        create table clients (id uuid primary key default gen_random_uuid(), name text, status text,
            contract_start_date text, created_at timestamptz default now(), ad_account_id text);
        create table daily_reports (date date, ad_account_id text, "Leads" integer, spend numeric);
        grant select on clients, daily_reports to authenticated;
    `);
    await db.exec(sql); await db.exec(sql);
    await db.exec(`
        insert into clients (name, status, contract_start_date, ad_account_id) values
          ('New Overdue', 'active', '2026-12-21', null),
          ('New Fine', 'active', '2026-12-21', null),
          ('New Called', 'active', '2026-12-21', null),
          ('Ongoing NoMonday', 'active', '2026-06-01', null),
          ('Ongoing Fine', 'active', '2026-06-01', null),
          ('High Volume', 'active', '2026-06-01', 'act_111'),
          ('HV One Day', 'active', '2026-06-01', '333'),
          ('Low Volume', 'active', '2026-06-01', '222'),
          ('Midas Media', 'active', '2026-06-01', null),
          ('Gone', 'archived', '2026-12-21', null);
        insert into clients (name, status, contract_start_date, created_at) values ('No Start Text', 'active', '', '2026-12-28 17:00Z');
    `);
    const id = async n => (await db.query('select id from clients where name = $1', [n])).rows[0].id;
    const touch = async (n, ch, at) => db.query(
        `insert into client_touchpoints (client_id, channel, occurred_at, source, written_by) values ($1, $2, $3, 'manual', 'test')`, [await id(n), ch, at]);
    // Denver is UTC-7 in December.
    await touch('New Overdue', 'email', '2026-12-29 16:00Z');  // Tue 9am
    await touch('New Overdue', 'text',  '2026-12-29 16:00Z');
    await touch('New Fine', 'email', '2026-12-30 15:00Z');     // Wed 8am
    await touch('New Fine', 'text',  '2026-12-29 16:00Z');
    await touch('New Called', 'email', '2026-12-26 19:00Z');   // Sat noon, long overdue on its own
    await touch('New Called', 'call',  '2026-12-30 15:00Z');   // Wed 8am call resets both
    await touch('Ongoing Fine', 'email', '2026-12-28 17:00Z'); // Mon 10am
    await touch('Ongoing Fine', 'text',  '2026-12-29 17:00Z'); // Tue
    await touch('Ongoing Fine', 'call',  '2027-01-01 17:00Z'); // Fri
    await touch('Ongoing NoMonday', 'text', '2026-12-29 17:00Z');
    for (let d = 1; d <= 30; d++) {
        const day = new Date(Date.UTC(2026, 11, 30 - d)).toISOString().slice(0, 10);
        // High Volume: no leads on both of the last 2 days. HV One Day: no leads yesterday only.
        await db.query(`insert into daily_reports values ($1, '111', $2, 50), ($1, '222', $3, 50), ($1, '333', $4, 50)`,
            [day, d <= 2 ? 0 : 2, d % 2 ? 0 : 1, d === 1 ? 0 : 2]);
    }
    return db;
}

const status = async (db, at) => Object.fromEntries((await db.query('select * from client_cadence_status($1)', [at])).rows.map(r => [r.client_name, r]));
const WED = '2026-12-30 18:00Z', FRI = '2027-01-01 18:00Z', SUN = '2027-01-03 18:00Z';

async function run(sql = SQL) {
    const db = await fresh(sql);
    const r = {};
    const w = await status(db, WED);
    r.excludes = !w['Midas Media'] && !w['Gone'];
    r.newOverdueRed = w['New Overdue']?.red_alert === true && w['New Overdue'].phase === 'new' && w['New Overdue'].week === 2
        && w['New Overdue'].reasons.some(x => x.startsWith('New client (week 2): no email'));
    r.newFineQuiet = w['New Fine']?.red_alert === false;
    r.callResets = w['New Called']?.red_alert === false;
    r.noStartTextFallsBack = w['No Start Text']?.start_date && String(w['No Start Text'].start_date).length > 0;
    r.mondayMissingFlag = w['Ongoing NoMonday']?.monday_email_missing === true && w['Ongoing NoMonday'].flagged === true && w['Ongoing NoMonday'].red_alert === false;
    r.mondayDone = w['Ongoing Fine']?.monday_email_missing === false;
    r.highVolumeRed = w['High Volume']?.high_volume === true && w['High Volume'].red_alert === true
        && w['High Volume'].reasons.some(x => x.startsWith('High-volume client: $100 spent over the last 2 days'));
    r.oneNoLeadDayQuiet = w['HV One Day']?.high_volume === true && w['HV One Day'].red_alert === false;
    r.lowVolumeQuiet = w['Low Volume']?.high_volume === false && w['Low Volume'].red_alert === false;
    const f = await status(db, FRI);
    r.thursdayMissing = f['Ongoing Fine']?.thursday_email_missing === true;
    const s = await status(db, SUN);
    r.textsShort = s['Ongoing NoMonday']?.weekly_texts_short === true && s['Ongoing NoMonday'].weekly_texts === 1;
    r.callCountsAsText = s['Ongoing Fine']?.weekly_texts === 2 && s['Ongoing Fine'].weekly_texts_short === false;
    // Sundays don't count: Sat Dec 26 noon + 24h = Mon Dec 28 noon Mountain
    r.sundayPause = (await db.query(`select cadence_add_hours('2026-12-26 19:00Z', 24) = '2026-12-28 19:00Z'::timestamptz ok`)).rows[0].ok;
    r.weekdayPlain = (await db.query(`select cadence_add_hours('2026-12-29 19:00Z', 24) = '2026-12-30 19:00Z'::timestamptz ok`)).rows[0].ok;
    // Access
    const as = async (email, q) => {
        await db.exec(`set role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ email })}', false);`);
        try { return (await db.query(q)).rows; } catch (e) { return { error: e.message }; }
        finally { await db.exec(`reset role; select set_config('request.jwt.claims', '', false);`); }
    };
    const kj = await as('kj@midasmediafirm.com', 'select count(*)::int n from client_touchpoints');
    r.teamReads = kj[0]?.n === 10;
    const cl = await as('client@acme.com', 'select count(*)::int n from client_touchpoints');
    r.clientSeesNone = cl[0]?.n === 0;
    const upd = await as('kj@midasmediafirm.com', `update client_touchpoints set channel = 'text'`);
    r.noUpdates = !!upd.error;
    await db.exec('set role anon');
    let anonErr = false; try { await db.query(`select * from client_cadence_status()`); } catch { anonErr = true; }
    await db.exec('reset role');
    r.anonRefused = anonErr;
    return r;
}

const r = await run();
for (const [k, v] of Object.entries(r)) ok(v, k);

// Breakages the checks must catch.
const breaks = [
    ['no Sunday skip', SQL.replace("<> 0 then", "<> 9 then"), x => !x.sundayPause],
    ['calls ignored', SQL.replace(/coalesce\(t\.last_call, '-infinity'\),\n\s+\(b\.start_date::timestamp at time zone 'America\/Denver'\)\) as email_ref/, "(b.start_date::timestamp at time zone 'America/Denver')) as email_ref"), x => !x.callResets],
    ['week 1-4 at 48h', SQL.replace('case when s.week <= 4 then 24 else 48 end', '48'), x => !x.newOverdueRed],
    ['high volume bar at 3', SQL.replace('coalesce(s.avg30, 0) >= 1', 'coalesce(s.avg30, 0) >= 3'), x => !x.highVolumeRed],
    ['back to one day', SQL.replace("and coalesce(r.d2_spend, 0) > 0 and coalesce(r.d2_leads, 0) = 0", ''), x => !x.oneNoLeadDayQuiet],
    ['Midas not excluded', SQL.replace("and c.name not in ('Midas Media', 'Midas Listings')", ''), x => !x.excludes],
];
let caught = 0;
for (const [name, sql, isCaught] of breaks) {
    if (sql === SQL) { console.log('BREAK NOT APPLIED:', name); continue; }
    try { if (isCaught(await run(sql))) caught++; else console.log('NOT CAUGHT:', name); } catch { caught++; }
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${breaks.length} breakages caught`);
process.exit(fail || caught < breaks.length ? 1 : 0);
