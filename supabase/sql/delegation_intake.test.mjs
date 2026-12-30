// Runs the real cadence, email feed, holding pen, projects and delegation_intake SQL in PGlite: messages are logged once and
// matched to one client, bundles group a thread with that client's open items, drafts without a word-for-word quote are dropped,
// sensitive drafts go to Aidan, scores come from the factors, late messages can't score as Today, refiling makes no duplicate.
//   PGLITE_DIR=/path/to/dir node supabase/sql/delegation_intake.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const BASE = ['client_cadence.sql', 'touchpoint_email_feed.sql', 'delegation_holding_pen.sql', 'delegation_projects.sql'].map(read);
const SQL = read('delegation_intake.sql');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function run(sql = SQL) {
  const r = {};
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
    create function auth.email() returns text language sql stable as $$ select null::text $$;
    create function current_user_is_admin() returns boolean language sql stable as $$ select false $$;
    create schema vault;
    create table vault.secrets (name text primary key, secret text, description text);
    create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets;
    create function vault.create_secret(p_secret text, p_name text, p_description text default null) returns void language sql as
        $$ insert into vault.secrets values (p_name, p_secret, p_description) $$;
    create table clients (id uuid primary key default gen_random_uuid(), name text, status text, client_email text,
                          ad_account_id text, contract_start_date text, created_at timestamptz default now(), current_stage text);
    create table client_contacts (client_name text, contact_name text, email text, phone text);
    create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
    create table tasks (id bigint generated always as identity primary key, created_at timestamptz default now(), updated_at timestamptz default now(),
        title text, client text, stage text, score smallint default 50, due date, status text default 'Not Started', assignee text,
        type text default 'One-off', notes text, client_visible boolean default true, archived_at timestamptz);
    create policy "Admin and Investor Task Access" on tasks for all using (true);
    insert into clients (name, status, client_email, current_stage) values ('PANDEN Construction', 'active', 'danny@panden.example', 'Optimizing');
    insert into client_contacts values ('PANDEN Construction', 'Danny', null, '8014001081');
    insert into tasks (title, client) values ('Fix the calculator form', 'PANDEN Construction');`);
  for (const f of BASE) await db.exec(f);
  await db.exec(sql); await db.exec(sql);
  const q = async (s, a) => (await db.query(s, a)).rows;
  const secret = (await q(`select decrypted_secret s from vault.decrypted_secrets where name = 'touchpoint_ingest_secret'`))[0].s;
  const now = Date.now(), iso = (h) => new Date(now - h * 3600e3).toISOString();
  const msgs = [
    { source: 'imessage', native_id: 'g1', thread_key: 'chatA', sender: '8014001081', handles: ['+18014001081'], occurred_at: iso(2), body: 'Can you send me the 6 cost survey questions by Friday?' },
    { source: 'imessage', native_id: 'g2', thread_key: 'chatA', sender: 'aidan', handles: ['+18014001081'], occurred_at: iso(1.9), body: 'Yes I will send them tomorrow.' },
    { source: 'imessage', native_id: 'g3', thread_key: 'chatB', sender: '8015559999', handles: ['8015559999'], occurred_at: iso(20), body: 'Old note about lunch' },
  ];
  let refused = false;
  try { await q(`select log_intake_messages($1::jsonb, 'nope')`, [JSON.stringify(msgs)]); } catch (e) { refused = /refused/.test(e.message); }
  r.secretRequired = refused;
  const l1 = (await q(`select log_intake_messages($1::jsonb, $2) j`, [JSON.stringify(msgs), secret]))[0].j;
  const l2 = (await q(`select log_intake_messages($1::jsonb, $2) j`, [JSON.stringify(msgs), secret]))[0].j;
  r.loggedOnce = l1.logged === 3 && l2.logged === 0;
  r.clientMatched = (await q(`select count(*)::int n from intake_messages where client_id is not null`))[0].n === 2;
  r.healthTouched = (await q(`select last_success_at from connection_health where source = 'imessage'`))[0].last_success_at !== null;

  const B = (await q(`select intake_bundles(10, $1) j`, [secret]))[0].j;
  const a = B.find((b) => b.thread === 'chatA'), bb = B.find((b) => b.thread === 'chatB');
  r.bundled = a && a.messages.length === 2 && a.client === 'PANDEN Construction' && bb && bb.messages.length === 1;
  r.openItemsGiven = a && a.open_items.some((x) => x.title === 'Fix the calculator form') && a.projects.some((p) => p.kind === 'account');
  const ids = a.messages.map((m) => m.id);
  const drafts = [
    { kind: 'task', title: 'Send Danny the 6 cost survey questions', owner: 'kj', due_on: null, factors: { client_facing: true, promised: true, quick_win: true }, source_quote: 'send me the 6 cost survey   questions', sensitive_tags: [] },
    { kind: 'task', title: 'Made-up task', owner: 'kj', factors: {}, source_quote: 'this was never said', sensitive_tags: [] },
    { kind: 'task', title: 'Answer pricing question', owner: 'kj', factors: { money_at_risk: true }, source_quote: 'Can you send me', sensitive_tags: ['money'] },
    { kind: 'task', title: 'Personal errand', owner: 'aidan', factors: {}, source_quote: 'Yes I will', personal: true },
  ];
  const f1 = (await q(`select file_task_drafts($1, $2::bigint[], $3::jsonb, 'v1', 'claude-opus-5-5', 0.02, $4) j`, [a.bundle_key, ids, JSON.stringify(drafts), secret]))[0].j;
  r.fileCounts = f1.filed === 2 && f1.dropped.length === 2;
  const rows = await q(`select title, owner, score, status from task_inbox order by title`);
  const s = rows.find((x) => x.title.startsWith('Send Danny'));
  r.scoreFromFactors = s && s.score === 35 && s.status === 'Proposed';
  r.sensitiveToAidan = rows.find((x) => x.title === 'Answer pricing question')?.owner === 'aidan';
  r.noInvented = !rows.some((x) => x.title === 'Made-up task' || x.title === 'Personal errand');
  r.processed = (await q(`select count(*)::int n from intake_messages where processed_at is not null`))[0].n === 2;
  const f2 = (await q(`select file_task_drafts($1, $2::bigint[], $3::jsonb, 'v1', null, null, $4) j`, [a.bundle_key, ids, JSON.stringify(drafts), secret]))[0].j;
  r.refileNoDup = f2.filed === 0 && (await q(`select count(*)::int n from task_inbox`))[0].n === 2;
  r.modelRunLogged = (await q(`select count(*)::int n from model_runs where job = 'task_finder'`))[0].n === 2;

  // A late bundle (20 hours old) can't score as Today on its own.
  const idsB = bb.messages.map((m) => m.id);
  await q(`select file_task_drafts($1, $2::bigint[], $3::jsonb, 'v1', null, null, $4)`, [bb.bundle_key, idsB,
     JSON.stringify([{ title: 'Lunch thing', owner: 'aidan', due_on: new Date().toISOString().slice(0, 10), factors: { money_at_risk: true, client_facing: true, promised: true, new_revenue: true }, source_quote: 'about lunch' }]), secret]);
  const late = (await q(`select score, late from task_inbox where title = 'Lunch thing'`))[0];
  r.lateCapped = late && late.late === true && late.score === 74;
  r.skip = (await q(`select skip_intake_bundle(array[999]::bigint[], $1) n`, [secret]))[0].n === 0;
  await db.close();
  return r;
}
const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);
const breaks = {
  'quotes not checked': SQL.replace("or position(lower(regexp_replace(d ->> 'source_quote', '\\s+', ' ', 'g')) in v_norm) = 0 then", 'or false then'),
  'sensitive owner kept': SQL.replace("case when cardinality(v_tags) > 0 then 'aidan'\n                    when", "case when"),
  'no late cap': SQL.replace('least(delegation_score(coalesce(d -> \'factors\', \'{}\'::jsonb), v_due, v_today), 74)', "delegation_score(coalesce(d -> 'factors', '{}'::jsonb), v_due, v_today)"),
  'personal kept': SQL.replace("if coalesce((d ->> 'personal')::boolean, false) then", 'if false then'),
  'secret not checked': SQL.replace("coalesce(v_given, '') <> v_secret then\n    raise exception 'intake refused", "false then\n    raise exception 'intake refused"),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
  if (src === SQL) { console.log('BREAK DID NOT APPLY:', name); continue; }
  let r; try { r = await run(src); } catch (e) { caught++; continue; }
  if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
