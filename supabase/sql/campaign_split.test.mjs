// Runs supabase/sql/campaign_split.sql twice in PGlite on the real figures of Nov 23-29: the two Midas campaigns come apart,
// other accounts are untouched, and it holds through meta-sync re-syncs and Make's own insert.
//   PGLITE_DIR=/path/to/dir node supabase/sql/campaign_split.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;

const schema = fs.readFileSync(path.join(here, '../functions/meta-sync/schema.sql'), 'utf8');
await db.exec(`create role anon; create role authenticated; create role service_role;
create function current_user_is_admin() returns boolean language sql as 'select coalesce(current_setting(''t.admin'', true), '''') = ''1''';
create schema cron; create table cron.job (jobname text primary key, schedule text, command text);
create function cron.schedule(a text, b text, c text) returns int language sql as 'insert into cron.job values (a,b,c) on conflict (jobname) do update set schedule = excluded.schedule returning 1';
create table clients (name text, status text, ad_account_id text, business_id text);
create table daily_reports (id serial primary key, date date not null, account_name text not null, spend numeric default 0, impressions int, reach int, unique_link_clicks int, "Leads" int, client_email text, ad_account_id text);
create unique index on daily_reports (ad_account_id, date);
insert into clients values ('Midas Media','active','883976381299352','b'),('Midas Listings','active','883976381299352','b'),('Other','active','111','b');`);
await db.exec(schema);
// date, builders spend/leads, listings spend, Make's account total and leads (null = Make has no row)
const days = [['2026-11-23', 58.89, 2, 0, null, null], ['2026-11-24', 46.39, 1, 0, null, null], ['2026-11-25', 37.43, 1, 20.72, 58.04, 1], ['2026-11-26', 33.35, 2, 21.24, 54.56, 2],
    ['2026-11-27', 35.06, 0, 33.28, 68.04, 0], ['2026-11-28', 27.27, 1, 45.93, 73.2, 1], ['2026-11-29', 53.84, 0, 32.71, 86.51, 0]];
const ad = (client, acct, d, id, camp, spend, leads) => db.query(`insert into meta_ad_daily (client_name, ad_account_id, date, ad_id, adset_id, campaign_id, campaign_name, spend, impressions, reach, link_clicks, leads)
  values ($1,$2,$3,$4,$5,$6,$7,$8,100,90,5,$9) on conflict (ad_account_id, date, ad_id) do update set client_name = excluded.client_name, spend = excluded.spend, leads = excluded.leads`,
[client, acct, d, id, 'set' + id, 'c' + camp, camp, spend, leads]);
const shift = (d) => new Date(Date.now() - (Date.parse('2026-11-30') - Date.parse(d))).toISOString().slice(0, 10);
const B = 'Custom Home Builders - Call Funnel', L = 'midas listings', SRC = '883976381299352', V = '88397638129935201';
for (const [d, bs, bl, ls, ms, ml] of days) {
    await ad('Midas Listings', SRC, shift(d), 'b1', B, bs, bl);
    if (ls) await ad('Midas Listings', SRC, shift(d), 'l1', L, ls, 0);
    if (ms != null) await db.query(`insert into daily_reports (date, account_name, spend, "Leads", ad_account_id) values ($1,'Backup Midas Account',$2,$3,$4)`, [shift(d), ms, ml, SRC]);
}
await ad('Other', '111', shift('2026-11-28'), 'o1', 'midas listings lookalike', 9, 4);
await db.query(`insert into daily_reports (date, account_name, spend, "Leads", ad_account_id) values ($1,'Other Co',10,3,'111')`, [shift('2026-11-28')]);
const act = (key, obj, name) => db.query(`insert into meta_activity (event_key, client_name, ad_account_id, event_time, event_type, object_id, object_name, category) values ($1,'Midas Media',$2,now(),'x',$3,$4,'budget') on conflict (event_key) do update set client_name = excluded.client_name`, [key, SRC, obj, name]);
await act('k1', 'setl1', 'An ad set'); await act('k2', 'b1', 'An ad');
await db.exec(`insert into meta_sync_state values ('Midas Listings','${SRC}',now(),'a..2026-11-29',null), ('Midas Media','539',now(),null,'refused')`);

const sql = fs.readFileSync(path.join(here, 'campaign_split.sql'), 'utf8');
await db.exec(sql); await db.exec(sql);
const total = async (acct) => (await q(`select sum(spend)::text s, sum("Leads")::int l, count(*)::int n from daily_reports where ad_account_id=$1`, [acct]))[0];
let l = await total(V), b = await total(SRC);
ok(l.s === '153.88' && l.l === 0, 'listings: $153.88 and no leads, as Meta shows');
ok(b.s === '292.23' && b.l === 7 && b.n === 7, 'home builders: $292.23 and 7 leads, as Meta shows, Nov 23 and 24 filled in');
ok(l.n === 5, 'no row for the days listings did not run');
ok((await q(`select "Leads" l from daily_reports where ad_account_id=$1 order by date`, [SRC])).map(r => r.l).join() === '2,1,1,2,0,1,0', 'leads on the right days');
const o = await total('111');
ok(o.s === '10' && o.l === 3, 'another account is untouched, even with the same campaign name');
ok((await q(`select client_name c from meta_ad_daily where ad_account_id='111'`))[0].c === 'Other', "another account's ad rows keep their client");
const c = (await q(`select ad_account_id a, business_id b from clients where name='Midas Listings'`))[0];
ok(c.a === V && c.b === null, 'listings gets the made-up account and no business id');
ok((await q(`select ad_account_id a from clients where name='Midas Media'`))[0].a === SRC, 'Midas Media keeps the real account');
ok((await q(`select distinct campaign_name from meta_ad_daily where client_name='Midas Listings'`)).map(r => r.campaign_name).join() === L, 'per-ad rows follow their campaign');
const a = Object.fromEntries((await q(`select event_key k, client_name c from meta_activity`)).map(r => [r.k, r.c]));
ok(a.k1 === 'Midas Listings' && a.k2 === 'Midas Media', 'the change log follows its campaign too');
ok((await q(`select count(*)::int n from cron.job`))[0].n === 1, 'one schedule');
ok((await q(`select last_window w from meta_sync_state where client_name='Midas Listings'`))[0].w === 'a..2026-11-29', 'sync state is kept while the source has never loaded');

// Tomorrow: the sync relabels everything as Midas Media, with a late lead on listings
await ad('Midas Media', SRC, shift('2026-11-29'), 'l1', L, 32.71, 1);
await db.exec(`update meta_sync_state set last_window='x..2026-11-30', last_error=null where client_name='Midas Media'`);
await act('k1', 'setl1', 'An ad set');
await db.exec(`select apply_campaign_splits()`);
l = await total(V); b = await total(SRC);
ok(l.l === 1 && b.l === 7, 'a re-sync keeps the split and a late lead lands on the right client');
ok((await q(`select client_name c from meta_activity where event_key='k1'`))[0].c === 'Midas Listings', 'a re-synced change keeps its client');
ok((await q(`select last_window w from meta_sync_state where client_name='Midas Listings'`))[0].w === 'x..2026-11-30', "listings takes the source's sync state");
// A day with only listings running: Make's total must not stand for home builders
await ad('Midas Media', SRC, shift('2026-11-30'), 'l1', L, 40, 0);
await db.query(`insert into daily_reports (date, account_name, spend, "Leads", ad_account_id) values ($1,'Backup Midas Account',40,0,$2)`, [shift('2026-11-30'), SRC]);
await db.exec(`select apply_campaign_splits()`);
ok(Number((await q(`select spend from daily_reports where ad_account_id=$1 and date=$2`, [SRC, shift('2026-11-30')]))[0].spend) === 0, "home builders reads 0 on a day only listings ran");
// A day Make has and the sync does not yet: Make's row stands
await db.query(`insert into daily_reports (date, account_name, spend, "Leads", ad_account_id) values ($1,'Backup Midas Account',77,2,$2)`, [shift('2026-12-01'), SRC]);
await db.exec(`select apply_campaign_splits()`);
ok(Number((await q(`select spend from daily_reports where ad_account_id=$1 and date=$2`, [SRC, shift('2026-12-01')]))[0].spend) === 77, "a day not synced yet keeps Make's total");
let err = ''; try { await db.query(`insert into daily_reports (date, account_name, ad_account_id) values ($1,'x',$2)`, [shift('2026-11-29'), SRC]); } catch (e) { err = e.message; }
ok(/duplicate/.test(err), "Make's late insert is refused as a duplicate, which its Ignore handler drops");
// Access
await db.exec(`grant select on campaign_splits to authenticated; set role authenticated`);
ok((await q(`select * from campaign_splits`)).length === 0, 'a client cannot read the rules');
err = ''; try { await q(`select apply_campaign_splits()`); } catch (e) { err = e.message; }
ok(/permission denied/.test(err), 'a signed-in user cannot run the split');
console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
