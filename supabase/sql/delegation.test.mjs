// Runs the real client_cadence, touchpoint_email_feed, ops_alerts, delegation_holding_pen, delegation_projects and
// delegation_morning_list SQL (each twice) in PGlite, on a tasks table shaped like the live one, and checks the holding pen,
// projects, the morning list, replies, undo, the Task Desk secret, the shadow copy and the investor policy.
//   PGLITE_DIR=/path/to/dir node supabase/sql/delegation.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const BASE = ['client_cadence.sql', 'touchpoint_email_feed.sql', 'ops_alerts.sql'].map(read);
const PEN = read('delegation_holding_pen.sql'), PROJ = read('delegation_projects.sql'), LIST = read('delegation_morning_list.sql');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function fresh(pen = PEN, proj = PROJ, list = LIST) {
    const db = new PGlite();
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create table jwt_email (v text); insert into jwt_email values (null);
        create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('email', (select v from jwt_email)) $$;
        create function auth.email() returns text language sql stable as $$ select v from jwt_email $$;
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
        create table tasks (id bigint generated always as identity primary key, created_at timestamptz default now(),
            updated_at timestamptz default now(), title text, client text, stage text, p smallint default 3, u smallint default 3,
            e smallint default 3, score smallint default 50, due date, status text default 'Not Started', assignee text,
            type text default 'One-off', template text, notes text, checklist_group text, client_visible boolean default true,
            archived_at timestamptz, archived_by text);
        alter table tasks enable row level security;
        create policy "Admin and Investor Task Access" on tasks for all
            using (auth.email() = any (array['video@midasmediafirm.com','info@midasmediafirm.com','alpha@pandenconstruction.com']));
        insert into clients (name, status, client_email, contract_start_date, current_stage) values
            ('PANDEN Construction', 'active', 'x@panden.example', '2025-01-01', 'Optimizing'),
            ('New Co', 'active', 'a@newco.example', '2026-12-20', 'Onboarding'),
            ('Gone Co', 'archived', 'g@gone.example', '2025-01-01', 'Optimizing');
        insert into tasks (title, client) values ('Old task', 'PANDEN Construction');
    `);
    for (const f of BASE) await db.exec(f);
    for (const f of [pen, proj, list]) { await db.exec(f); await db.exec(f); }
    return db;
}
const q = async (db, sql, args) => (await db.query(sql, args)).rows;
const cid = async (db, name) => (await q(db, `select id from clients where name = $1`, [name]))[0].id;

async function run(srcs = {}) {
    const r = {};
    const db = await fresh(srcs.pen, srcs.proj, srcs.list);

    // Projects seeded per Option C.
    const projs = await q(db, `select c.name, p.name pname, p.kind, p.phase from projects p join clients c on c.id = p.client_id order by 1, 2`);
    r.accountProjects = projs.filter((p) => p.kind === 'account' && p.phase === 'Live').length === 2;
    r.onboardingOnlyForOnboarding = projs.some((p) => p.name === 'New Co' && p.kind === 'onboarding') && !projs.some((p) => p.name === 'PANDEN Construction' && p.kind === 'onboarding');
    r.noArchivedProjects = !projs.some((p) => p.name === 'Gone Co');
    r.oldTaskUntouched = (await q(db, `select task_key, client_visible from tasks where title = 'Old task'`))[0].client_visible === true;

    // Task keys and the holding pen.
    const panden = await cid(db, 'PANDEN Construction'), newco = await cid(db, 'New Co');
    await db.query(`insert into task_inbox (client_id, title, owner, score, score_factors, bundle_hash, finder_version) values
        ($1, 'Send Danny the cost survey questions', 'aidan', 72, '{"client_facing":true}', 'b1', 'v1'),
        ($1, 'Ask Dan about the January budget', 'aidan', 80, '{"client_facing":true}', 'b2', 'v1'),
        ($2, 'Build the New Co welcome calendar', 'khaila', 55, '{}', 'b3', 'v1'),
        ($2, 'Tidy an old note', null, 10, '{}', 'b4', 'v1')`, [panden, newco]);
    await db.query(`insert into task_inbox (client_id, title, owner, score, sensitive_tags, bundle_hash, finder_version) values ($1, 'Answer the refund question', 'aidan', 65, '{money}', 'b5', 'v1')`, [panden]);
    await db.query(`insert into task_inbox (kind, client_id, title, target_task_key, bundle_hash, finder_version) values ('close', $1, '"looks great". Close T-1001?', 'T-1001', 'b6', 'v1')`, [panden]);
    const keys = (await q(db, `select task_key from task_inbox order by task_key`)).map((x) => x.task_key);
    r.taskKeys = keys[0] === 'T-1001' && keys.every((k) => /^T-\d+$/.test(k));
    let dup = false;
    try { await db.query(`insert into task_inbox (title, bundle_hash, finder_version) values ('again', 'b1', 'v1')`); } catch (e) { dup = true; }
    r.bundleDedupe = dup;
    let sens = false;
    try { await db.query(`insert into task_inbox (title, owner, sensitive_tags) values ('price for x', 'kj', '{money}')`); } catch (e) { sens = true; }
    r.sensitiveForcesAidan = sens;

    // Feeds are live (a text and an email logged for PANDEN today), so New Co's missed windows are real red alerts.
    await db.query(`insert into client_touchpoints (client_id, channel, occurred_at, source, source_ref, written_by) values
        ($1, 'text', now(), 'imessage', 'x1', 'n8n'), ($1, 'email', now(), 'gmail', 'x2', 'n8n')`, [panden]);

    // Build the list (as the SQL Editor would: no JWT).
    const day = (await q(db, `select (now() at time zone 'America/Denver')::date::text d`))[0].d;
    const L = (await q(db, `select build_morning_list($1::date) j`, [day]))[0].j;
    const lab = (l) => L.items.find((i) => i.label === l);
    r.orderByScore = /Ask Dan/.test(lab('1')?.line || '') && /refund/.test(lab('3')?.line || '');
    r.sensitiveMarked = /\$ PANDEN/.test(lab('3')?.line || '');
    r.autoHeld = (await q(db, `select status from task_inbox where title = 'Tidy an old note'`))[0].status === 'Held'
                 && !L.items.some((i) => /Tidy/.test(i.line));
    r.closeItem = L.items.some((i) => i.label === 'C1' && i.kind === 'close');
    r.alertItem = L.items.some((i) => i.kind === 'alert' && i.client === 'New Co');   // new client, nothing logged: red, but provisional?
    r.bodyHasHint = /Reply like/.test(L.body) && !/!/.test(L.body);

    // Twelve or more drafts: capped with a "more" line.
    for (let i = 0; i < 12; i++) await db.query(`insert into task_inbox (client_id, title, owner, score, score_factors) values ($1, $2, 'kj', 50, '{"client_facing":true}')`, [panden, 'Extra ' + i]);
    await db.query(`delete from morning_lists`);
    const L2 = (await q(db, `select build_morning_list($1::date) j`, [day]))[0].j;
    r.capAt12 = L2.items.filter((i) => i.kind === 'task').length === 12 && /\+\d+ more/.test(L2.body);
    await db.query(`delete from task_inbox where title like 'Extra %'`);
    await db.query(`delete from morning_lists`);
    const L3 = (await q(db, `select build_morning_list($1::date) j`, [day]))[0].j;

    // The Task Desk path: secret required, list marked sent, reply applied to that list.
    const secret = (await q(db, `select decrypted_secret s from vault.decrypted_secrets where name = 'task_desk_secret'`))[0].s;
    let refused = false;
    try { await db.query(`select task_desk_list('nope')`); } catch (e) { refused = /refused/.test(e.message); }
    r.listNeedsSecret = refused;
    await db.query(`select task_desk_list($1)`, [secret]);
    r.markedSent = (await q(db, `select sent_at from morning_lists where list_date = $1::date`, [day]))[0].sent_at !== null;
    const cur = (await q(db, `select task_desk_current($1) j`, [secret]))[0].j;
    r.currentList = cur.date === day && cur.labels.includes('1') && cur.labels.includes('C1');
    const item = (l) => L3.items.find((i) => i.label === l);
    const parsed = { actions: [
        { label: '1', action: 'approve', owner: 'kj', due: '2027-01-01' },
        { label: '2', action: 'edit', title: 'Send Danny the 6 cost survey questions' },
        { label: '3', action: 'approve', owner: 'kj' },
        { label: '4', action: 'hold', hold_until: '2026-12-31' },
        { label: 'C1', action: 'close' },
        { label: '9', action: 'approve' }
    ], missed: ['Caliber wants a new calendar'], why: ['wrong client'], source: ['1'], unclear: [] };
    const res = (await q(db, `select task_desk_reply($1, $2::jsonb, $3) j`, ['1 kj fri ...', JSON.stringify(parsed), secret]))[0].j;
    const row = async (key) => (await q(db, `select * from task_inbox where task_key = $1`, [key]))[0];
    const r1 = await row(item('1').task_key), r2 = await row(item('2').task_key), r3 = await row(item('3').task_key), r4 = await row(item('4').task_key);
    r.approveAssignDue = r1.status === 'Approved' && r1.owner === 'kj' && String(r1.due_on).length > 0;
    r.editTitle = r2.status === 'Approved' && r2.title === 'Send Danny the 6 cost survey questions';
    r.sensitiveOwnerKept = r3.status === 'Approved' && r3.owner === 'aidan';
    r.hold = r4.status === 'Held';
    r.close = (await q(db, `select status from task_inbox where kind = 'close'`))[0].status === 'Approved';
    r.notOnList = (res.applied?.not_on_list || []).includes('9');
    r.missedDraft = (await q(db, `select count(*)::int n from task_inbox where title = 'Caliber wants a new calendar' and status = 'Proposed'`))[0].n === 1;
    r.whyLogged = (await q(db, `select count(*)::int n from corrections where why = 'wrong client'`))[0].n === 1;
    r.sourceReturned = (res.sources || []).some((s) => s.label === '1');
    r.decisionsLogged = (await q(db, `select count(*)::int n from task_decisions where reply_id is not null`))[0].n >= 5;

    // Undo the last reply.
    const u = (await q(db, `select task_desk_reply('undo', '{"undo":"last","actions":[]}'::jsonb, $1) j`, [secret]))[0].j;
    const r1b = await row(item('1').task_key), r2b = await row(item('2').task_key);
    r.undoRestores = u.undo?.undone >= 5 && r1b.status === 'Proposed' && r1b.owner === 'aidan' && r2b.title === 'Send Danny the cost survey questions';

    // A item approve makes an approved task for Aidan.
    const alert = L3.items.find((i) => i.kind === 'alert');
    if (alert) {
        await q(db, `select task_desk_reply('A1 yes', $1::jsonb, $2)`, [JSON.stringify({ actions: [{ label: alert.label, action: 'approve' }] }), secret]);
        r.alertBecomesTask = (await q(db, `select count(*)::int n from task_inbox where status = 'Approved' and owner = 'aidan' and title = $1`, [alert.alert]))[0].n === 1;
    } else r.alertBecomesTask = false;

    // Shadow copy.
    await q(db, `select task_desk_reply('1 yes', '{"actions":[{"label":"1","action":"approve","owner":"kj"}]}'::jsonb, $1)`, [secret]);
    const n = (await q(db, `select copy_approved_to_goldeneye() n`))[0].n;
    const copied = await q(db, `select * from tasks where task_key is not null order by id`);
    r.copied = n >= 2 && copied.every((t) => t.client_visible === false && /^\[T-\d+\]$/.test(t.notes) && t.status === 'Not Started');
    r.copiedAssignee = copied.some((t) => t.assignee === 'KJ' && t.stage === 'Optimizing');
    r.copyOnce = (await q(db, `select copy_approved_to_goldeneye() n`))[0].n === 0;
    let leak = false;
    try { await db.query(`update tasks set client_visible = true where task_key is not null`); } catch (e) { leak = true; }
    r.systemRowsPrivate = leak;

    // Investor policy: alpha@ loses only the delegation tasks.
    const pol = (await q(db, `select qual from pg_policies where tablename = 'tasks' and policyname = 'Admin and Investor Task Access'`))[0].qual;
    r.investorPolicyNarrowed = /alpha@pandenconstruction\.com/.test(pol) && /task_key IS NULL/i.test(pol) && /info@midasmediafirm\.com/.test(pol);

    // A signed-in non-admin can't build or answer the list; tables are closed to anon.
    await db.exec(`set request.jwt.claims = '{"role":"authenticated"}'`);
    let denied = false;
    try { await db.query(`select build_morning_list()`); } catch (e) { denied = /admins/.test(e.message); }
    r.nonAdminRefused = denied;
    await db.exec(`reset request.jwt.claims`);
    r.anonClosed = (await q(db, `select has_table_privilege('anon', 'public.task_inbox', 'select') a`))[0].a === false
                   && (await q(db, `select has_table_privilege('anon', 'public.projects', 'select') a`))[0].a === false;

    // Purge cuts old message text to a fingerprint.
    await db.query(`insert into intake_messages (source, native_id, occurred_at, body, received_at) values ('gmail', 'm1', now(), 'secret words', now() - interval '31 days')`);
    await db.query(`select purge_old_intake_text()`);
    const im = (await q(db, `select body, body_hash from intake_messages where native_id = 'm1'`))[0];
    r.purge = im.body === null && im.body_hash === (await q(db, `select md5('secret words') h`))[0].h;
    await db.close();
    return r;
}

const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);

const breaks = {
    pen: {
        'no bundle dedupe': PEN.replace('  unique (bundle_hash, finder_version)\n);', '  dummy int\n);'),
        'sensitive owner allowed': PEN.replace("check (cardinality(sensitive_tags) = 0 or owner is null or owner = 'aidan')", 'check (true)'),
    },
    proj: {
        'system rows can show': PROJ.replace('check (task_key is null or client_visible = false)', 'check (true)'),
        'investor keeps delegation tasks': PROJ.replace(/and tasks\.task_key is null\)/g, ')'),
    },
    list: {
        'no auto-hold': LIST.replace("and coalesce((t.score_factors ->> 'client_facing')::boolean, false) = false;", 'and false;'),
        'sensitive owner overwritten': LIST.replace("(cardinality(t.sensitive_tags) = 0 or v_owner = 'aidan')", 'true'),
        'no undo snapshot': LIST.replace("p_channel, v_reply, v_before);", 'p_channel, v_reply, null);'),
        'secret not checked': LIST.replace("coalesce(v_given, '') <> v_secret then", 'false then'),
        'no admin check': LIST.replace("and not public.current_user_is_admin() then\n    raise exception 'the morning list is for admins'", "and false then\n    raise exception 'the morning list is for admins'"),
        'no cap': LIST.replace('if v_n >= 12 then', 'if v_n >= 99 then'),
    },
};
let caught = 0, total = 0;
for (const [file, list] of Object.entries(breaks)) {
    for (const [name, src] of Object.entries(list)) {
        total++;
        const orig = file === 'pen' ? PEN : file === 'proj' ? PROJ : LIST;
        if (src === orig) { console.log('BREAK DID NOT APPLY:', name); continue; }
        let r; try { r = await run({ [file]: src }); } catch (e) { caught++; continue; }
        if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
    }
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${total} breakages caught`);
process.exit(fail ? 1 : 0);
