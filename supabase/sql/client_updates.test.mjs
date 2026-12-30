// Runs the real cadence, feed, ops, delegation and client_updates SQL in PGlite and checks the Monday/Thursday update facts,
// saving drafts, "U yes except", the send window and the secret.
//   PGLITE_DIR=/path/to/dir node supabase/sql/client_updates.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const BASE = ['client_cadence.sql', 'touchpoint_email_feed.sql', 'ops_alerts.sql', 'delegation_holding_pen.sql', 'delegation_projects.sql', 'delegation_morning_list.sql'].map(read);
const UPD = read('client_updates.sql');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function run(upd = UPD) {
    const r = {};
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
        create table client_contacts (client_name text, contact_name text, email text, phone text, role text, active boolean default true);
        create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
        create table tasks (id bigint generated always as identity primary key, created_at timestamptz default now(),
            updated_at timestamptz default now(), title text, client text, stage text, p smallint default 3, u smallint default 3,
            e smallint default 3, score smallint default 50, due date, status text default 'Not Started', assignee text,
            type text default 'One-off', template text, notes text, checklist_group text, client_visible boolean default true,
            archived_at timestamptz, archived_by text);
        create policy "Admin and Investor Task Access" on tasks for all using (true);
        insert into clients (name, status, client_email, ad_account_id, contract_start_date, current_stage) values
            ('PANDEN Construction', 'active', E'danny@panden.example, \\r\\nops@panden.example', 'act_111', '2025-01-01', 'Optimizing'),
            ('Caliber Cabinets', 'active', 'alex@caliber.example', 'act_222', '2025-01-01', 'Optimizing'),
            ('Quiet Co', 'active', 'q@quiet.example', null, '2025-01-01', 'Optimizing');
        insert into client_contacts values ('PANDEN Construction', 'Danny Smith', null, null, 'owner', true),
                                           ('PANDEN Construction', 'Lacy Office', null, null, 'office', true);
    `);
    for (const f of BASE) await db.exec(f);
    await db.exec(upd); await db.exec(upd);
    const q = async (sql, a) => (await db.query(sql, a)).rows;
    await db.exec(`update clients set updates_enabled = true where name in ('PANDEN Construction', 'Caliber Cabinets', 'Quiet Co')`);
    const today = (await q(`select (now() at time zone 'America/Denver')::date d`))[0].d;
    await db.query(`insert into daily_reports values (current_date - 2, '111', 4, 612.4), (current_date - 3, '111', 2, 628), (current_date - 20, '111', 9, 999)`);
    await db.query(`insert into tasks (title, client, status, updated_at, notes, due, client_visible) values
        ('Launch the winter special ads', 'PANDEN Construction', 'Complete', now(), 'Danny is slow, push him', null, true),
        ('Internal: fix the pixel', 'PANDEN Construction', 'Complete', now(), null, null, false),
        ('Build the follow-up texts', 'Panden construction', 'Not Started', now(), null, current_date + 1, true),
        ('Old archived thing', 'PANDEN Construction', 'Complete', now(), null, null, true)`);
    await db.query(`update tasks set archived_at = now() where title = 'Old archived thing'`);
    await db.query(`insert into tasks (title, client, status, client_visible, task_key, client_reportable, client_title, updated_at)
        values ('T: ask Travis for footage', 'Caliber Cabinets', 'Complete', false, 'T-9001', true, 'Collected footage for the new ads', now())`);

    const secret = (await q(`select decrypted_secret s from vault.decrypted_secrets where name = 'task_desk_secret'`))[0].s;
    let refused = false;
    try { await q(`select client_update_facts_for_bots('monday', 'nope')`); } catch (e) { refused = /refused/.test(e.message); }
    r.factsNeedSecret = refused;
    const F = (await q(`select client_update_facts_for_bots('thursday', $1) j`, [secret]))[0].j;
    const p = F.clients.find((c) => c.client === 'PANDEN Construction');
    const c = F.clients.find((c) => c.client === 'Caliber Cabinets');
    r.onlyEnabled = F.clients.length === 3;
    r.recipientsCleaned = p && p.to_emails.join() === 'danny@panden.example,ops@panden.example';
    r.ownerFirstNameOnly = p && p.first_names.join() === 'Danny';
    r.doneVisibleOnly = p && p.done_this_week.join() === 'Launch the winter special ads';
    r.openDue = p && p.open_due_by_friday.join() === 'Build the follow-up texts';
    r.reportableUsesClientTitle = c && c.done_this_week.join() === 'Collected footage for the new ads';
    r.results7d = p && p.leads_last_7_days === 6 && p.spend_last_7_days === '$1,240';
    r.notesOnlyAsSnippets = p && p.internal_snippets.join().includes('Danny is slow') && !JSON.stringify(p.done_this_week).includes('slow');
    r.otherNamesListed = F.all_client_names.includes('Caliber Cabinets');

    // Drafts, "U yes except Caliber", the send window.
    const pid = p.client_id, cid = c.client_id;
    const save = (id, status, draftId) => q(`select save_client_update_draft($1, 'thursday', $2::date, '{x@y.example}', 'Subject', 'Body', $3, $4, null, $5) id`,
        [id, F.week_of, draftId, status, secret]);
    await save(pid, 'draft', 'g1'); await save(cid, 'draft', 'g2');
    await save((F.clients.find((x) => x.client === 'Quiet Co')).client_id, 'skipped', null);
    let bad = false;
    try { await save(pid, 'sent', 'g1'); } catch (e) { bad = true; }
    r.cantSaveAsSent = bad;
    const n = (await q(`select approve_client_updates(array['caliber']) n`))[0].n;
    const st = Object.fromEntries((await q(`select c.name, d.status from client_update_drafts d join clients c on c.id = d.client_id`)).map((x) => [x.name, x.status]));
    r.exceptHonored = n === 1 && st['PANDEN Construction'] === 'approved' && st['Caliber Cabinets'] === 'draft' && st['Quiet Co'] === 'skipped';
    await save(pid, 'draft', 'g9');
    r.approvedNotOverwritten = (await q(`select d.gmail_draft_id g, d.status from client_update_drafts d join clients c on c.id = d.client_id where c.name = 'PANDEN Construction'`))[0].g === 'g1';
    await db.exec(`update clients set timezone = 'Pacific/Kiritimati' where name = 'PANDEN Construction'`);
    const local = (await q(`select (now() at time zone 'Pacific/Kiritimati')::time t`))[0].t;
    const due = (await q(`select client_updates_to_send($1) j`, [secret]))[0].j;
    const inWindow = local >= '08:30:00' && local < '20:00:00';
    r.sendWindow = inWindow ? due.length === 1 && due[0].gmail_draft_id === 'g1' : due.length === 0;
    const id = (await q(`select id from client_update_drafts where gmail_draft_id = 'g1'`))[0].id;
    await q(`select mark_client_update_sent($1, true, null, $2)`, [id, secret]);
    r.markedSent = (await q(`select status from client_update_drafts where id = $1`, [id]))[0].status === 'sent';

    // The morning list shows the U line and "U yes" approves through it.
    await save(cid, 'draft', 'g2');
    const L = (await q(`select build_morning_list() j`))[0].j;
    r.uLine = L.items.some((i) => i.label === 'U' && /1 client update is ready/.test(i.line));
    await q(`update morning_lists set sent_at = now()`);
    await q(`select task_desk_reply('U yes', '{"actions":[{"label":"U","action":"send_updates","except":[]}]}'::jsonb, $1)`, [secret]);
    r.uYesApproves = (await q(`select status from client_update_drafts where gmail_draft_id = 'g2'`))[0].status === 'approved';

    await db.exec(`set request.jwt.claims = '{"role":"authenticated"}'`);
    let denied = false;
    try { await q(`select client_update_facts('monday')`); } catch (e) { denied = /admins/.test(e.message); }
    r.nonAdminRefused = denied;
    await db.close();
    return r;
}

const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);
const breaks = {
    'hidden tasks included': UPD.replace("and (tk.client_visible or (tk.task_key is not null and tk.client_reportable and tk.client_title is not null))", ''),
    'except ignored': UPD.replace("and not exists (select 1 from unnest(coalesce(p_except, '{}')) x", "and not exists (select 1 from unnest('{}'::text[]) x"),
    'approved overwritten': UPD.replace("where client_update_drafts.status in ('draft', 'blocked', 'skipped')", ''),
    'archived included': UPD.replace('where tk.archived_at is null', 'where true'),
    'secret not checked': UPD.replace("perform task_desk_check_secret(p_secret);\n  return client_update_facts(p_kind, now());", "return client_update_facts(p_kind, now());"),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === UPD) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = await run(src); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
