// Runs supabase/sql/ad_strategy.sql twice in PGlite against a minimal schema with known answers.
//   PGLITE_DIR=/path/to/dir node supabase/sql/ad_strategy.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
let pass = 0, fail = 0;
const ok = (c, n, got) => { if (c) pass++; else { fail++; console.log('FAIL:', n, got === undefined ? '' : JSON.stringify(got)); } };
const db = new PGlite();
await db.exec(`
 create role anon nologin; create role authenticated nologin; create role service_role nologin; create role supabase_read_only_user nologin;
 create table clients (name text, status text, current_stage text, industry text, contractor text, target_cpl text, gsc_property text, ad_account_id text, created_at timestamptz default now());
 create table client_services (client_name text, service_key text, status text);
 create table daily_reports (date text, spend numeric, "Leads" text, ad_account_id text);
 create table meta_ad_daily (client_name text, ad_account_id text, date date, ad_id text, ad_name text, adset_name text, spend numeric, impressions int, link_clicks int, leads int);
 create table meta_sync_state (client_name text, last_run_at timestamptz, last_window text, last_error text);
 create table meta_creative_state (ad_account_id text, complete boolean, total_ads int, last_error text);
 create table meta_ad_creatives (ad_id text primary key, ad_account_id text, ad_name text, kind text, visual_keys text[], headline text, body text, origin text);
 create table meta_visuals (ad_account_id text, visual_key text, description text, edited_description text);
 create table meta_activity (client_name text, event_time timestamptz, category text, object_type text, object_name text, actor_is_meta boolean, extra jsonb, significant boolean);
 create table weekly_checkins (client_name text, week_start date, estimates_count int, closes_count int, revenue_total numeric, closes_by_source jsonb);
 create table ghl_contacts (client_name text, created_at timestamptz);
 create table onboarding_answers (client_name text, answers jsonb); create table onboarding_private_answers (client_name text, answers jsonb);
 create table client_profiles (client_name text, notes text);
 create table weekly_reports (id bigint, client_name text); create table weekly_report_inputs (report_id bigint, notes text, created_at timestamptz);
 create table seo_queries_daily (client_name text, date date, query text, impressions int, clicks int, position numeric);
 create table morning_audits (created_at timestamptz, html_body text);
 insert into clients (name,status,target_cpl,ad_account_id) values ('A','active','50','act_1'), ('O''Neil','active',null,'2'), ('Quiet','active',null,null);
`);
const END = '2026-12-20';
const day = (n) => new Date(Date.parse(END) - n * 86400000).toISOString().slice(0, 10);
// ad(client, acct, id, {spend a day, leads by day-ago, first, last (days ago)})
const totals = new Map();
async function ad(client, acct, id, { spend, leads = {}, first = 20, last = 0, keys = [`i:${id}`], kind = 'image' }) {
    for (let n = first; n >= last; n--) {
        const l = leads[n] ?? 0;
        await db.query(`insert into meta_ad_daily values ($1,$2,$3,$4,$5,'set',$6,1000,10,$7)`, [client, acct, day(n), id, `name ${id}`, spend, l]);
        const k = `${acct}|${day(n)}`, t = totals.get(k) ?? { s: 0, l: 0 }; t.s += spend; t.l += l; totals.set(k, t);
    }
    await db.query(`insert into meta_ad_creatives values ($1,$2,$3,$4,$5,'H','B','brand_new')`, [id, acct, `name ${id}`, kind, keys]);
}
const spread = (n, over = 14) => { const o = {}; for (let i = 0; i < n; i++) o[i % over] = (o[i % over] ?? 0) + 1; return o; };
await ad('A', '1', 'dead', { spend: 11 });                               // $154, 3.08x, no leads: e^-3.08 = 0.046
await ad('A', '1', 'nearly', { spend: 10 });                             // $140, 2.8x, no leads: 0.061
await ad('A', '1', 'winner', { spend: 40, leads: spread(14) });          // $560 / 14 = 40
await ad('A', '1', 'fading', { spend: 40, leads: { 13: 5, 12: 5, 11: 4 } }); // under target over 14 days, nothing in the last 7
await ad('A', '1', 'keep', { spend: 10, leads: { 2: 2, 9: 2 } });        // $140 / 4 = 35
await ad('A', '1', 'watch', { spend: 20, leads: { 2: 2, 9: 2 } });       // $280 / 4 = 70, 5.6 expected
await ad('A', '1', 'early', { spend: 2 });
await ad('A', '1', 'new', { spend: 100, first: 2 });                     // $300 no leads but 3 days old
await ad('A', '1', 'stopped', { spend: 30, last: 3 });
await ad('A', '1', 'old', { spend: 30, first: 40, last: 20 });           // nothing in the window
// Three copies of one picture: none is bad enough alone, together they are
for (const c of ['c1', 'c2', 'c3']) await ad('A', '1', c, { spend: 5, keys: ['i:same'] });
// Two video ads that share one of their two files, and two carousels that only share a picture
await ad('A', '1', 'v1', { spend: 1, keys: ['v:1', 'v:2'], kind: 'video' });
await ad('A', '1', 'v2', { spend: 1, keys: ['v:2', 'v:3'], kind: 'video' });
await ad('A', '1', 'k1', { spend: 1, keys: ['i:x', 'i:same'], kind: 'carousel' });
await ad('A', '1', 'k2', { spend: 1, keys: ['i:x', 'i:y'], kind: 'carousel' });
await ad('A', '1', 'odd', { spend: 1, keys: ['i:odd'], kind: 'unknown' });
await ad("O'Neil", '2', 'one', { spend: 20, leads: spread(7), first: 29 });
for (const [k, t] of totals) { const [acct, d] = k.split('|'); await db.query(`insert into daily_reports values ($1,$2,$3,$4)`, [d, t.s, String(t.l), `act_${acct}`]); }
await db.query(`insert into meta_visuals values ('1','i:same','model words','our words')`);
await db.query(`insert into meta_visuals values ('1','i:odd','a jar of remedy',null)`);
await db.query(`insert into onboarding_answers values ('A', '{"a_services":{"label":"Services","value":"Decks"},"a_email":{"label":"Email","value":"x@y.z"}}')`);
await db.query(`insert into onboarding_private_answers values ('A', '{"d_job":{"label":"Job value","value":"900"},"b_ein":{"label":"EIN","value":"12-3456789"}}')`);
await db.query(`insert into morning_audits values ('${END} 16:00+00', '<p><b>A</b> red alert</p><p>Ads to turn off</p><p>A target $50</p>')`);

const sql = fs.readFileSync(path.join(here, 'ad_strategy.sql'), 'utf8');
await db.exec(sql); await db.exec(sql);
const q = async (fn, c = 'A', end = END) => (await db.query(`select ${fn}($1, $2) r`, [c, end])).rows.map((x) => x.r);
const ads = Object.fromEntries((await q('ad_verdicts')).map((r) => [r.ad_id, r]));
const want = { dead: 'TURN OFF', nearly: 'WATCH', winner: 'SCALE', fading: 'KEEP', keep: 'KEEP', watch: 'WATCH', early: 'TOO EARLY', new: 'LEARNING', stopped: 'ALREADY OFF', c1: 'WATCH' };
for (const [id, v] of Object.entries(want)) ok(ads[id]?.verdict === v, `${id} is ${v}`, ads[id]);
ok(ads.odd.picture === null, 'no guessed picture when the format is unknown', ads.odd);
ok(!ads.old, 'an ad with no spend in the window is left out');
ok(ads.dead.chance_if_really_at_target === 0.046, 'the chance is worked out right', ads.dead);
ok(ads.winner.cpl14 === 40 && ads.winner.spend14 === 560, '14-day figures', ads.winner);
const ideas = await q('ad_idea_verdicts');
const same = ideas.find((r) => r.picture === 'our words' && r.format === 'image');
ok(same?.verdict === 'TURN OFF' && same.copies === 3 && same.spend14 === 210, 'copies of one picture are judged together', same);
ok(ideas.filter((r) => r.format === 'video').length === 1, 'videos that share a file are one idea');
ok(ideas.filter((r) => r.format === 'carousel').length === 2, 'carousels that share one picture stay apart');
ok(ideas.find((r) => r.example_ad === 'name old')?.verdict === 'NOT RUNNING', 'an idea that stopped');
const on = await q('ad_verdicts', "O'Neil");
ok(on[0].yardstick_kind === 'own 30-day cost' && on[0].yardstick === 86, 'no target: their own 30-day cost, and an apostrophe is fine', on);
// Meta over-counting: the pull says half the leads
await db.exec(`update daily_reports set "Leads" = ("Leads"::numeric/2)::text where ad_account_id = 'act_1'`);
ok((await q('ad_verdicts')).find((r) => r.ad_id === 'winner').leads14 === 7, 'leads are scaled to the daily pull');
ok((await q('ad_verdicts')).find((r) => r.ad_id === 'winner').verdict === 'WATCH', 'and the verdict uses the scaled count');
// Replaying an earlier day sees nothing after it
ok(!(await q('ad_verdicts', 'A', day(5))).some((r) => r.ad_id === 'new'), 'an earlier date does not see later ads');
const f = (await q('ad_strategy_facts'))[0];
ok(f.client[0].name === 'A' && f.account[0].account.last_14_days.days_with_data === 14, 'facts: client and account', f.account);
const words = JSON.stringify(f.client_words);
ok(words.includes('Decks') && words.includes('900'), 'services and job value are read');
ok(!words.includes('12-3456789') && !words.includes('x@y.z'), 'EIN and contact details are not');
ok(f.formats.length === 4 && f.audit.length === 1, 'formats and audit', f.audit);
const quiet = (await q('ad_strategy_facts', 'Quiet'))[0];
ok(quiet.client.length === 1 && quiet.formats === null && (await q('ad_verdicts', 'Quiet')).length === 0, 'a client with no ads answers calmly', quiet);
ok((await q('ad_strategy_facts', 'Nobody'))[0].client === null, 'an unknown name comes back empty');
const can = async (role, fn) => (await db.query(`select has_function_privilege($1, $2, 'execute') x`, [role, `${fn}(text, date)`])).rows[0].x;
for (const fn of ['ad_verdicts', 'ad_idea_verdicts', 'ad_strategy_facts']) {
    ok(!(await can('anon', fn)) && !(await can('authenticated', fn)), `${fn}: not for browsers`);
    ok((await can('service_role', fn)) && (await can('supabase_read_only_user', fn)), `${fn}: for the server and Claude`);
}
// An account spending over 100x its target must not overflow
await db.exec(`update clients set target_cpl = '1' where name = 'A'`);
ok((await q('ad_verdicts')).find((r) => r.ad_id === 'winner').verdict === 'TURN OFF', 'very large spend still gets a verdict');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
