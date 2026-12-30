-- delegation_holding_pen: the back end of the task capture and approval system, migration M1 (drafted 2026-12-30, NOT run).
--
-- From the plan doc "Midas Media task capture, approval and delegation system: plan" (sections 3, 5 and 10). Draft tasks never
-- enter the tasks table: they wait here, admins only, until Aidan approves them on the morning list. Nothing in this file is
-- readable by a client, a VA on a limited role, or the PANDEN investor login, and nothing here sends anything.
--
-- WHAT IT ADDS (all new, admins and the service role only; changes no existing table):
--   intake_messages     one row per message or recording chunk the listeners read. Unique on (source, native_id), so a
--                       re-read never makes a second draft. Message text is kept 30 days, then cut to a fingerprint
--                       (purge_old_intake_text()).
--   task_inbox          the holding pen. Each draft gets its task key (T-1001, T-1002...) when it's made. Kinds: task, close
--                       (a "looks great" that might close a task), phase (a project moving Build to Live), escalation.
--                       Statuses: Proposed, Held, Rejected, Merged, Approved. Unique on (bundle_hash, finder_version).
--   task_decisions      every decision, with the raw reply, what the parser understood, and the channel (sms, screen, voice).
--   notifications_log   every team message, unique on (task_key, recipient, kind, due day): a retry can't send twice.
--   model_runs          each model call: job, model, prompt version, output, cost.
--   corrections         Aidan's edits (before, after, why), for the Friday rule proposals.
--   task_types          the delegation buckets (a: VA does it and it counts, b: VA does it and it waits for review,
--                       c: stays with Aidan or Claude), seeded from the plan.
--   task_trust          per person and task type: approvals in a row without changes, for the b-to-a proposal.
--   kb_pages            the second brain index (page id, Drive file, task types, short summary).
--   sheet_mirror        a copy of the Midas To-Do List's To-Do tab, refreshed twice a day, for duplicate checks.
--   connection_health   each source's last success, so a silent source puts one line on the morning list.
--   next_task_key()     hands out T- keys.
--
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create sequence if not exists public.task_key_seq start 1001;

create or replace function public.next_task_key()
returns text
language sql
volatile
set search_path = public
as $$ select 'T-' || nextval('public.task_key_seq')::text $$;

-- Listeners write here.
create table if not exists public.intake_messages (
  id           bigint generated always as identity primary key,
  source       text not null check (source in ('imessage','whatsapp','groupme','gmail','ghl','zoom','pocket','loom','manual')),
  native_id    text not null,
  thread_key   text,                       -- chat, thread or recording id
  client_id    uuid references public.clients(id),
  sender       text,                       -- 'aidan', a name, or a handle
  occurred_at  timestamptz not null,
  body         text,                       -- cleared after 30 days
  body_hash    text,                       -- md5 of the body, kept
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  skipped      boolean not null default false,
  unique (source, native_id)
);
create index if not exists intake_messages_unprocessed_idx on public.intake_messages (occurred_at) where processed_at is null;

create table if not exists public.task_inbox (
  task_key         text primary key default public.next_task_key(),
  kind             text not null default 'task' check (kind in ('task','close','phase','escalation')),
  status           text not null default 'Proposed' check (status in ('Proposed','Held','Rejected','Merged','Approved')),
  client_id        uuid references public.clients(id),
  client_label     text,                   -- shown when there's no client row (a prospect, "Midas internal")
  project_id       uuid,                   -- set once projects exist (delegation_projects.sql)
  title            text not null,
  client_title     text,                   -- wording a client may see, only if Aidan marks it reportable
  owner            text check (owner in ('aidan','kj','khaila','tenny','claude','grokbot')),
  executor         text,
  due_on           date,
  score            smallint check (score between 0 and 100),
  score_factors    jsonb not null default '{}'::jsonb,
  sensitive_tags   text[] not null default '{}',
  source_quote     text,                   -- must appear word for word in a source, or the draft is dropped
  source_keys      text[] not null default '{}',   -- intake_messages ids as 'source:native_id'
  merge_into       text,                   -- a task key this looks like
  target_task_key  text,                   -- kind close or escalation: the task it's about
  target_project_id uuid,                  -- kind phase
  proposed_phase   text,
  bundle_hash      text,
  finder_version   text,
  held_until       date,
  skip_count       int not null default 0,
  late             boolean not null default false, -- built from a message over 12 hours old
  created_at       timestamptz not null default now(),
  decided_at       timestamptz,
  decided_via      text check (decided_via in ('sms','screen','voice','sheet')),
  sheet_written_at timestamptz,            -- when the approved row reached the To-Do List
  goldeneye_task_id bigint,                -- the shadow copy in tasks
  unique (bundle_hash, finder_version)
);
create index if not exists task_inbox_open_idx on public.task_inbox (status, score desc) where status in ('Proposed','Held');

-- A sensitive tag (pricing, refunds, results, Meta, Stripe) always means Aidan owns it.
alter table public.task_inbox drop constraint if exists task_inbox_sensitive_owner;
alter table public.task_inbox add constraint task_inbox_sensitive_owner
  check (cardinality(sensitive_tags) = 0 or owner is null or owner = 'aidan');

create table if not exists public.task_decisions (
  id          bigint generated always as identity primary key,
  task_key    text references public.task_inbox(task_key),
  list_date   date,
  item_label  text,                        -- '3', 'C1', 'E2', 'U'
  raw_reply   text,
  parsed      jsonb not null default '{}'::jsonb,
  action      text not null check (action in ('approve','reject','hold','edit','assign','due','bump','lower','merge','keep','close','phase','nudge','reassign','undo','missed','why','send_updates')),
  channel     text not null check (channel in ('sms','screen','voice','sheet')),
  decided_by  text not null default 'aidan',
  created_at  timestamptz not null default now()
);

create table if not exists public.notifications_log (
  id          bigint generated always as identity primary key,
  unique_key  text not null unique,        -- task_key : recipient : kind : due day
  task_key    text,
  recipient   text not null,
  kind        text not null check (kind in ('task_assigned','reminder','nudge','received','review_result','morning_list','client_update','alert')),
  channel     text not null check (channel in ('whatsapp','sms','email','copy')),
  body        text,
  status      text not null default 'queued' check (status in ('queued','sent','failed','blocked')),
  blocked_reason text,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);

create table if not exists public.model_runs (
  id             bigint generated always as identity primary key,
  job            text not null,
  model          text not null,
  prompt_version text,
  input_ref      text,
  output         jsonb,
  cost_usd       numeric(10,5),
  created_at     timestamptz not null default now()
);

create table if not exists public.corrections (
  id         bigint generated always as identity primary key,
  kind       text not null check (kind in ('task','team_message','client_update','score')),
  task_key   text,
  before     text,
  after      text,
  why        text,
  created_at timestamptz not null default now()
);

create table if not exists public.task_types (
  key       text primary key,
  label     text not null,
  bucket    char(1) not null check (bucket in ('a','b','c')),
  lean_to   text,
  card_id   text,                          -- second brain how-to card, such as HT-005
  why       text
);

insert into public.task_types (key, label, bucket, lean_to, card_id, why) values
  ('scheduling',        'Scheduling (BNI 1-on-1s, shoots, client calls)', 'a', 'kj', 'HT-008', 'Low risk, well defined'),
  ('client_chase',      'Chasing a client for files, footage, ZIPs, logins', 'a', 'kj', 'HT-007', 'Low risk, uses a template'),
  ('client_logins',     'Sending a client their logins or Golden Eye invite', 'a', 'kj', 'HT-006', 'The card covers the one trap'),
  ('weekly_numbers',    'Monday estimate and close numbers check-in', 'a', 'kj', null, 'Already her duty'),
  ('test_lead',         'Monthly test lead on a funnel', 'b', 'kj', 'HT-010', 'Easy to skip the cleanup step'),
  ('automation_check',  'Automation and alert check', 'b', 'kj', 'HT-002', 'A wrong recipient is not obvious'),
  ('ghl_calendar',      'GHL calendar setup', 'b', 'khaila', 'HT-001', 'Editing the wrong calendar breaks live bookings'),
  ('ghl_funnel',        'GHL funnel or landing page build', 'b', 'khaila', null, 'Khaila starts, Claude reviews, Aidan fine-tunes'),
  ('ghl_workflow',      'GHL workflow build or edit', 'b', 'khaila', 'HT-003', 'The standard structure is easy to get wrong'),
  ('survey_new_q',      'Adding new survey questions', 'b', 'khaila', 'HT-005', 'New questions only, with a new field'),
  ('canva_edit',        'Canva ad edits (headline overlays, picking clips)', 'b', 'khaila', 'HT-009', 'Quality call'),
  ('design',            'Logo or design concepts', 'b', 'khaila', null, 'Taste call'),
  ('pipeline',          'Pipeline merges and stage changes', 'b', 'khaila', null, 'Can strand leads'),
  ('a2p',               'A2P registration', 'b', 'khaila', null, 'Rejections cost weeks; Aidan does the key steps'),
  ('survey_change',     'Changing existing survey questions or answer choices', 'c', 'claude', null, 'Shared custom fields'),
  ('meta_ads',          'Meta ad checks, pauses, budgets, new ads', 'c', 'claude', null, 'Claude, then Aidan'),
  ('money',             'Pricing, proposals, refunds, contracts, Stripe', 'c', 'aidan', null, 'Hard limit'),
  ('promises',          'Anything that promises results', 'c', 'aidan', null, 'Hard limit'),
  ('strategy',          'Client strategy, campaign planning, copy angles', 'c', 'aidan', null, 'Judgment work'),
  ('client_updates',    'Client updates', 'c', 'claude', null, 'Claude drafts, Aidan sends')
on conflict (key) do nothing;

create table if not exists public.task_trust (
  person      text not null check (person in ('kj','khaila','tenny')),
  task_type   text not null references public.task_types(key),
  streak      int not null default 0,      -- approved without changes, in a row
  clients     text[] not null default '{}',-- distinct clients in the streak
  first_at    timestamptz,
  updated_at  timestamptz not null default now(),
  primary key (person, task_type)
);

create table if not exists public.kb_pages (
  id            text primary key,          -- R-001, HT-005, SR-002
  drive_file_id text,
  title         text not null,
  task_types    text[] not null default '{}',
  summary       text,
  tokens        int,
  modified_at   timestamptz,
  refreshed_at  timestamptz
);

create table if not exists public.sheet_mirror (
  row_number  int primary key,
  client      text,
  task        text,
  owner       text,
  priority    text,
  status      text,
  notes       text,
  task_key    text,                        -- the [T-1234] tag in Notes, when there is one
  mirrored_at timestamptz not null default now()
);

create table if not exists public.connection_health (
  source          text primary key,
  expected_every  interval not null,
  last_success_at timestamptz,
  last_error      text,
  updated_at      timestamptz not null default now()
);
insert into public.connection_health (source, expected_every) values
  ('imessage', '2 hours'), ('whatsapp', '2 hours'), ('gmail', '1 hour'), ('ghl', '2 hours'),
  ('pocket', '1 day'), ('zoom', '1 day'), ('sheet_mirror', '14 hours')
on conflict (source) do nothing;

-- Message text is kept 30 days, then cut to its fingerprint.
create or replace function public.purge_old_intake_text()
returns int
language sql
volatile
security definer
set search_path = public
as $$
  with u as (
    update intake_messages
       set body_hash = coalesce(body_hash, md5(body)), body = null
     where body is not null and received_at < now() - interval '30 days'
    returning 1)
  select count(*)::int from u
$$;

-- Admins and the service role only. RLS on with an admin policy; anon gets nothing.
do $$
declare t text;
begin
  foreach t in array array['intake_messages','task_inbox','task_decisions','notifications_log','model_runs','corrections',
                           'task_types','task_trust','kb_pages','sheet_mirror','connection_health'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Admins manage %s" on public.%I', t, t);
    execute format('create policy "Admins manage %s" on public.%I for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin())', t, t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

revoke all on function public.next_task_key() from public, anon;
grant execute on function public.next_task_key() to authenticated;
revoke all on function public.purge_old_intake_text() from public, anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Rollback (nothing else reads these yet):
--   drop table if exists task_decisions, notifications_log, model_runs, corrections, task_trust, task_types, kb_pages,
--     sheet_mirror, connection_health, task_inbox, intake_messages;
--   drop function if exists next_task_key(), purge_old_intake_text(); drop sequence if exists task_key_seq;
