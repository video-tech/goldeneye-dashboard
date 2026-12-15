// training_videos.sql in PGlite (in-memory Postgres), on top of the real service_onboarding.sql, onboarding_facts.sql,
// onboarding_client_facts_fix.sql and auto_check_reconcile.sql.
//   PGLITE_DIR=/path/to/dir node supabase/sql/training_videos.test.mjs      (PGlite 0.2.x)
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite 0.2.x installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

const db = new PGlite();
await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin;
    create schema auth;
    create function auth.role() returns text language sql stable as $$ select coalesce(current_setting('test.role', true), '') $$;
    create function auth.email() returns text language sql stable as $$ select nullif(current_setting('test.email', true), '') $$;
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create function current_user_is_admin() returns boolean language sql stable as $$ select coalesce(current_setting('test.admin', true), '') = 'true' $$;
    create function client_row_visible(p text) returns boolean language sql stable as $$
        select current_user_is_admin() or p = any (string_to_array(coalesce(current_setting('test.visible', true), ''), ',')) $$;
    create table clients (id serial primary key, name text, status text default 'active', current_stage text default 'Onboarding',
        gsc_property text, seranking_site_id bigint, ad_account_id text, ghl_location_id text, seo_start_date date,
        seo_monthly_fee numeric, ga4_property_id text, created_at timestamptz default now());
    create table onboarding_steps (id uuid primary key default gen_random_uuid(), title text not null, description text,
        step_type text not null default 'action', embed_url text, linked_task_title text, sort_order integer default 0,
        active boolean default true, created_at timestamptz default now(), owner text not null default 'client',
        assignee text, due_days integer default 0, notes text, questions jsonb);
    create table stage_templates (id serial primary key, stage text, task_title text, task_type text, sort_order integer,
        assignee text, due_days integer, default_notes text, priority int, urgency int, effort int, checklist_group text);
    create table client_onboarding_progress (id serial primary key, client_name text, step_id uuid, completed_at timestamptz,
        completed_by text);
    create table tasks (id bigserial primary key, client text, title text, status text, stage text, type text, notes text, updated_at timestamptz, archived_at timestamptz);
`);
await db.exec(`set check_function_bodies = off`);
await db.exec(read('service_onboarding.sql'));
await db.exec(read('onboarding_facts.sql'));
await db.exec(read('onboarding_client_facts_fix.sql'));
await db.exec(`set check_function_bodies = on`);

await db.exec(`set check_function_bodies = off`);
// The facts as they are live (seo_only_package.sql and contractor_fact.sql, which need every live step to run)
await db.exec(`
    alter table clients add column if not exists base_package text, add column if not exists contractor text;
    create or replace function onboarding_fact_defaults() returns jsonb language sql immutable as $$
        select '{"facebook_page": "yes", "crm_choice": "no", "base_package": "yes", "contractor": "yes"}'::jsonb $$;
    create or replace function onboarding_client_facts(p_client text) returns jsonb language sql stable security definer set search_path = public as $$
        select onboarding_fact_defaults() || coalesce((select jsonb_strip_nulls(jsonb_build_object('facebook_page', c.facebook_page,
            'crm_choice', c.crm_choice, 'base_package', c.base_package, 'contractor', c.contractor))
            from clients c where c.name = p_client order by c.created_at desc nulls last limit 1), '{}'::jsonb) $$;`);
await db.exec(read('auto_check_reconcile.sql'));
await db.exec(`
    create table if not exists daily_reports (ad_account_id text, spend text);
    create table if not exists seo_daily (client_name text); create table if not exists seo_rank_checks (client_name text);
    create table if not exists seo_webhook_configs (client_name text); create table if not exists seo_changelog (client_name text, created_by text);
    create table if not exists lead_sources (client_name text, source text);
    set check_function_bodies = on;
    insert into clients (name, current_stage, base_package) values ('Ads Base', 'Onboarding', null), ('Ads NoBase', 'Campaign Building', 'no'),
        ('Seo Base', 'Onboarding', 'yes'), ('Launched', 'Optimizing', null);
    delete from client_services;
    insert into client_services (client_name, service_key, status) values ('Ads Base', 'ads', 'onboarding'), ('Ads NoBase', 'ads', 'active'),
        ('Seo Base', 'seo', 'onboarding'), ('Launched', 'ads', 'active');
    insert into stage_templates (stage, task_title, task_type, checklist_group, sort_order) values
        ('Campaign Building', 'Approval', 'Setup step', 'Launch ads', 5), ('Campaign Building', 'Launch', 'Setup step', 'Launch ads', 6),
        ('Campaign Building', 'First lead', 'Setup step', 'Launch ads', 7);`);
const q = async (s, p) => (await db.query(s, p)).rows;
const before = await q(`select check_key from onboarding_auto_checks(null) order by 1`);
const sql = read('training_videos.sql');
await db.exec(sql); await db.exec(sql);

ok((await q(`select 1 from training_videos`)).length === 1, 're-running adds the video once');
const order = (await q(`select task_title from stage_templates where stage = 'Campaign Building' and checklist_group = 'Launch ads' order by sort_order`)).map(r => r.task_title);
ok(order.join('|') === 'Approval|Training \u2014 Client has watched the required videos|Launch|First lead', 'the step sits just before Launch, once: ' + order.join('|'));
const after = await q(`select check_key from onboarding_auto_checks(null) order by 1`);
ok(after.length === before.length + 1 && before.every(b => after.some(a => a.check_key === b.check_key)), 'every earlier auto-check is still there, plus one');

const t = async (c) => (await q(`select * from training_for_client($1)`, [c]))[0];
ok((await t('Ads Base'))?.required === true && (await t('Ads Base')).launched === false, 'ads client with our GHL: required');
ok(!(await t('Ads NoBase')), 'No Base client does not get the GHL video');
ok((await t('Seo Base'))?.required === false, 'a client without ads gets it, optional');
ok((await t('Launched'))?.required === true && (await t('Launched')).launched === true, 'a launched client is marked launched');
ok((await q(`select * from training_for_clients(array['Ads Base','Ads Base','Seo Base'])`)).length === 2, 'list version, a repeated name counted once');

const check = async (c) => (await q(`select passed from onboarding_auto_checks($1) where check_key = 'training_watched'`, [c]))[0]?.passed;
ok(await check('Ads Base') === false, 'check fails while unwatched');
ok(await check('Seo Base') === true && await check('Ads NoBase') === true, 'check passes when nothing is owed');
await db.exec(`insert into tasks (client, title, status, stage, type) select 'Ads Base', task_title, 'Not Started', stage, 'Setup step' from stage_templates where auto_check = 'training_watched'`);
await q(`select * from reconcile_auto_checks()`);
ok((await q(`select status from tasks`))[0].status === 'Not Started', 'our step stays open while unwatched');

// As a signed-in client
const as = async (who, admin, f) => {
    await db.exec(`set test.role = 'authenticated'; set test.visible = '${who}'; set test.admin = '${admin}'; set role authenticated;`);
    try { return await f(); } catch (e) { return 'ERR ' + e.message; } finally { await db.exec(`reset role; set test.role = ''; set test.visible = ''; set test.admin = '';`); }
};
const vid = (await q(`select id from training_videos`))[0].id;
const put = (c, pct, done) => q(`insert into client_training_progress (client_name, video_id, watch_percent, completed_at) values ($1, $2, $3, $4)
    on conflict (client_name, video_id) do update set watch_percent = excluded.watch_percent, completed_at = excluded.completed_at`, [c, vid, pct, done]);
ok(String(await as('Ads Base', false, () => put('Launched', 100, '2026-12-15'))).includes('row-level security'), "a client can't write another client's progress");
ok(Array.isArray(await as('Ads Base', false, () => put('Ads Base', 40, null))), 'a client saves their own place');
ok(await check('Ads Base') === false, 'part-way is not watched');
ok((await as('Launched', false, () => q(`select * from client_training_progress`))).length === 0, "a client can't read another client's progress");
ok((await as('Launched', false, () => q(`select * from training_for_client('Ads Base')`))).length === 0, "or ask the function for another client");
ok(String(await as('Ads Base', false, () => q(`insert into training_videos (title, video_url) values ('x', 'https://x/x.mp4')`))).includes('row-level security'), 'a client cannot add videos');
ok((await as('Ads Base', false, () => q(`update training_videos set required = false returning id`))).length === 0, 'or change them');
ok(Array.isArray(await as('', true, () => q(`insert into training_videos (title, video_url, active) values ('Off', 'https://x/x.mp4', false)`))), 'an admin can add one');
ok((await q(`select * from training_for_client('Ads Base')`)).length === 1, 'a switched-off video reaches nobody');
ok(Array.isArray(await as('Ads Base', false, () => put('Ads Base', 100, '2026-12-15'))), 'finishing saves');
ok(await check('Ads Base') === true, 'check passes once watched');
await q(`select * from reconcile_auto_checks()`);
ok((await q(`select status from tasks`))[0].status === 'Complete', 'our step ticks itself');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
