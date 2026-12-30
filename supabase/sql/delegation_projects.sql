-- delegation_projects: projects (Option C) and the task fields the approval system needs, migration M2 (drafted 2026-12-30, NOT run).
--
-- Aidan's decisions this follows (Dec 29, 2026):
--   * Option C: one project per campaign, funnel, video or website, plus an Onboarding project and an evergreen Account project
--     per client. Phases: Build, Live, Optimizing, Paused, Done.
--   * The PANDEN investor login (alpha@pandenconstruction.com) gets no access to any of the new delegation tasks.
--   * KJ and Khaila stay Golden Eye admins for now, so no limited staff role is added here.
--
-- WHAT IT CHANGES:
--   projects            new, admins only. Keyed on client_id, so a rename needs no line in rename_client.sql. Seeded with an
--                       Account project (Live) for every active client and an Onboarding project (Build) for clients still in
--                       Onboarding. Campaign, funnel, video and website projects are added as the finder proposes them.
--   tasks               new columns only, all empty for every existing row: task_key (unique, the T- key from the holding pen),
--                       project_id, owner, executor, client_title, client_reportable, approved_at, approved_via,
--                       ready_for_review_at, review_required, score_factors. No column is renamed, dropped or redefined.
--                       A check keeps every system-written task (one with a task_key) out of the client portal: client_visible
--                       must be false. What a client may hear about goes through client_title and the twice-weekly update.
--   task_internal       new, admins only: notes, source links and excerpts, model output and the score breakdown for a
--                       system-written task. Row-level security hides rows, not columns, so these can't live on tasks.
--   task_sources        new, admins only: one row per message or recording that fed a task, unique on (task_key, source_key).
--   "Admin and Investor Task Access" on tasks: the investor login keeps exactly what it has today, except tasks with a task_key.
--                       info@ and video@ are unchanged (video@ is Tenny's; removing it waits for Aidan's OK).
--
-- RUN AFTER delegation_holding_pen.sql. Status values on tasks are not changed: approved tasks start as Not Started, and
-- "Ready for Review" is tracked in ready_for_review_at until the board gets its own column (plan section 4).
-- Does not touch clients.target_cpl, morning_audits or the morning audit's job.
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create table if not exists public.projects (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid not null references public.clients(id),
  name          text not null,
  kind          text not null check (kind in ('onboarding','campaign','funnel','video','website','account')),
  phase         text not null default 'Build' check (phase in ('Build','Live','Optimizing','Paused','Done')),
  owner         text check (owner in ('aidan','kj','khaila','tenny','claude','grokbot')),
  target_date   date,
  client_visible boolean not null default false,
  client_title  text,
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index if not exists projects_client_name_uniq on public.projects (client_id, lower(name));

alter table public.projects enable row level security;
drop policy if exists "Admins manage projects" on public.projects;
create policy "Admins manage projects" on public.projects
  for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin());
revoke all on public.projects from anon;

-- Seed: every active client gets its evergreen Account project; clients still onboarding get an Onboarding project.
insert into public.projects (client_id, name, kind, phase)
select c.id, 'Account', 'account', 'Live' from public.clients c where c.status = 'active'
on conflict (client_id, lower(name)) do nothing;
insert into public.projects (client_id, name, kind, phase)
select c.id, 'Onboarding', 'onboarding', 'Build' from public.clients c where c.status = 'active' and c.current_stage = 'Onboarding'
on conflict (client_id, lower(name)) do nothing;

alter table public.task_inbox drop constraint if exists task_inbox_project_fk;
alter table public.task_inbox add constraint task_inbox_project_fk foreign key (project_id) references public.projects(id);
alter table public.task_inbox drop constraint if exists task_inbox_target_project_fk;
alter table public.task_inbox add constraint task_inbox_target_project_fk foreign key (target_project_id) references public.projects(id);

-- New task columns. All nullable or defaulted, so every existing row and every existing screen is unchanged.
alter table public.tasks add column if not exists task_key            text;
alter table public.tasks add column if not exists project_id          uuid references public.projects(id);
alter table public.tasks add column if not exists owner               text;
alter table public.tasks add column if not exists executor            text;
alter table public.tasks add column if not exists client_title        text;
alter table public.tasks add column if not exists client_reportable   boolean not null default false;
alter table public.tasks add column if not exists approved_at         timestamptz;
alter table public.tasks add column if not exists approved_via        text;
alter table public.tasks add column if not exists ready_for_review_at timestamptz;
alter table public.tasks add column if not exists review_required     boolean not null default false;
alter table public.tasks add column if not exists score_factors       jsonb;

create unique index if not exists tasks_task_key_uniq on public.tasks (task_key) where task_key is not null;

alter table public.tasks drop constraint if exists tasks_owner_check;
alter table public.tasks add constraint tasks_owner_check
  check (owner is null or owner in ('aidan','kj','khaila','tenny','claude','grokbot'));
alter table public.tasks drop constraint if exists tasks_approved_via_check;
alter table public.tasks add constraint tasks_approved_via_check
  check (approved_via is null or approved_via in ('sms','screen','voice','sheet'));
alter table public.tasks drop constraint if exists tasks_system_rows_private;
alter table public.tasks add constraint tasks_system_rows_private
  check (task_key is null or client_visible = false);

create table if not exists public.task_internal (
  task_key        text primary key,
  internal_notes  text,
  source_links    jsonb not null default '[]'::jsonb,
  source_excerpts jsonb not null default '[]'::jsonb,
  model_output    jsonb,
  score_breakdown jsonb,
  sensitive_tags  text[] not null default '{}',
  updated_at      timestamptz not null default now()
);

create table if not exists public.task_sources (
  id          bigint generated always as identity primary key,
  task_key    text not null,
  source_key  text not null,                -- 'imessage:<guid>', 'gmail:<id>', 'pocket:<id>@<start>'
  excerpt     text,
  link        text,
  created_at  timestamptz not null default now(),
  unique (task_key, source_key)
);

do $$
declare t text;
begin
  foreach t in array array['task_internal','task_sources'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Admins manage %s" on public.%I', t, t);
    execute format('create policy "Admins manage %s" on public.%I for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin())', t, t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- The investor login keeps its access to every existing kind of task, but never sees or writes a delegation task.
drop policy if exists "Admin and Investor Task Access" on public.tasks;
create policy "Admin and Investor Task Access" on public.tasks
  for all
  using (auth.email() = any (array['video@midasmediafirm.com', 'info@midasmediafirm.com'])
         or (auth.email() = 'alpha@pandenconstruction.com' and tasks.task_key is null))
  with check (auth.email() = any (array['video@midasmediafirm.com', 'info@midasmediafirm.com'])
         or (auth.email() = 'alpha@pandenconstruction.com' and tasks.task_key is null));

commit;

notify pgrst, 'reload schema';

-- Rollback (restores the investor policy exactly as it was on 2026-12-30):
--   begin;
--   drop policy if exists "Admin and Investor Task Access" on public.tasks;
--   create policy "Admin and Investor Task Access" on public.tasks for all
--     using (auth.email() = any (array['video@midasmediafirm.com','info@midasmediafirm.com','alpha@pandenconstruction.com']));
--   alter table public.tasks drop constraint if exists tasks_system_rows_private, drop constraint if exists tasks_owner_check,
--     drop constraint if exists tasks_approved_via_check;
--   drop index if exists tasks_task_key_uniq;
--   alter table public.tasks drop column if exists task_key, drop column if exists project_id, drop column if exists owner,
--     drop column if exists executor, drop column if exists client_title, drop column if exists client_reportable,
--     drop column if exists approved_at, drop column if exists approved_via, drop column if exists ready_for_review_at,
--     drop column if exists review_required, drop column if exists score_factors;
--   alter table public.task_inbox drop constraint if exists task_inbox_project_fk, drop constraint if exists task_inbox_target_project_fk;
--   drop table if exists task_sources, task_internal, projects;
--   commit;
