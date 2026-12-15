-- Training videos (2026-12-15): how-to videos in the client portal's Knowledge Base, separate from onboarding.
--
-- They are never onboarding steps, so they can't hold up "onboarding complete", its text, the GHL account or the stage.
-- A required one is asked for once the client has finished their own onboarding steps, before their ads launch. It
-- never blocks a launch: Golden Eye warns us and we can go ahead.
--
--   training_videos            the list, edited in Templates -> Training Videos. Admins write, signed-in people read.
--   client_training_progress   one row per client per video. One person watching counts for the client.
--   training_for_client(s)()   THE rule for which videos a client gets, through onboarding_condition_matches() like
--                              every step. "required" is only ever true for a client with Ads management; "launched"
--                              says they are past Campaign Building, where app.js treats everything as optional.
--   onboarding_auto_checks()   gains 'training_watched'. Restated in full from service_onboarding.sql: re-running that
--                              file drops this check, so run this one again after it.
--
-- Upload the video to Storage -> Training Videos as ghl-mobile-app-essentials.mp4 BEFORE running this: the first video
-- is added switched on. Then re-run rename_client.sql. Re-runnable. The long dash is chr(8212) so a copy can't mangle it.

begin;

create table if not exists public.training_videos (
    id               bigint generated always as identity primary key,
    title            text not null check (btrim(title) <> ''),
    description      text,
    video_url        text not null check (video_url ~* '^https://'),
    required         boolean not null default false,
    active           boolean not null default true,
    service_keys     text[] not null default '{}',
    website_statuses text[] not null default '{}',
    fact_conditions  jsonb  not null default '{}'::jsonb,
    sort_order       integer not null default 0,
    created_at       timestamptz not null default now()
);

create table if not exists public.client_training_progress (
    client_name   text not null,
    video_id      bigint not null references public.training_videos(id) on delete cascade,
    watch_percent integer not null default 0 check (watch_percent between 0 and 100),
    completed_at  timestamptz,
    completed_by  text,
    primary key (client_name, video_id)
);

alter table public.training_videos enable row level security;
alter table public.client_training_progress enable row level security;
revoke all on public.training_videos, public.client_training_progress from anon;
grant select, insert, update, delete on public.training_videos, public.client_training_progress to authenticated;

drop policy if exists "Admins manage training videos" on public.training_videos;
create policy "Admins manage training videos" on public.training_videos for all to authenticated
using (current_user_is_admin()) with check (current_user_is_admin());
drop policy if exists "Signed-in users read training videos" on public.training_videos;
create policy "Signed-in users read training videos" on public.training_videos for select to authenticated
using (active);

drop policy if exists "Admins manage training progress" on public.client_training_progress;
create policy "Admins manage training progress" on public.client_training_progress for all to authenticated
using (current_user_is_admin()) with check (current_user_is_admin());
drop policy if exists "Clients read their own training progress" on public.client_training_progress;
create policy "Clients read their own training progress" on public.client_training_progress for select to authenticated
using (client_row_visible(client_name));
drop policy if exists "Clients add their own training progress" on public.client_training_progress;
create policy "Clients add their own training progress" on public.client_training_progress for insert to authenticated
with check (client_row_visible(client_name));
drop policy if exists "Clients update their own training progress" on public.client_training_progress;
create policy "Clients update their own training progress" on public.client_training_progress for update to authenticated
using (client_row_visible(client_name)) with check (client_row_visible(client_name));

create or replace function public.training_for_client(p_client text)
returns table (video_id bigint, title text, description text, video_url text, required boolean, launched boolean,
               watch_percent integer, completed_at timestamptz, completed_by text, sort_order integer)
language sql stable security definer
set search_path = public
as $$
    with c as (
        select cl.name, cl.website_status, coalesce(cl.current_stage, 'Onboarding') as stage
        from clients cl
        where cl.name = p_client
          and (coalesce(auth.role(), '') in ('', 'service_role') or client_row_visible(p_client))
        order by cl.created_at desc nulls last
        limit 1
    ),
    mine as (
        select array_agg(cs.service_key) as keys
        from client_services cs
        where cs.client_name = (select name from c) and cs.status in ('onboarding', 'active')
    )
    select v.id, v.title, v.description, v.video_url,
           v.required and 'ads' = any (coalesce(mine.keys, '{}')),
           c.stage not in ('Onboarding', 'Campaign Building'),
           coalesce(p.watch_percent, 0), p.completed_at, p.completed_by, v.sort_order
    from c
    cross join mine
    join training_videos v on v.active
     and onboarding_condition_matches(v.service_keys, v.website_statuses, v.fact_conditions, mine.keys, c.website_status,
                                      onboarding_client_facts(c.name))
    left join client_training_progress p on p.client_name = c.name and p.video_id = v.id
    order by v.sort_order, v.id;
$$;

create or replace function public.training_for_clients(p_clients text[])
returns table (client_name text, video_id bigint, title text, description text, video_url text, required boolean, launched boolean,
               watch_percent integer, completed_at timestamptz, completed_by text, sort_order integer)
language sql stable
set search_path = public
as $$
    select n, t.* from (select distinct unnest(p_clients) as n) names cross join lateral training_for_client(n) t;
$$;

revoke execute on function public.training_for_client(text), public.training_for_clients(text[]) from public, anon;
grant execute on function public.training_for_client(text), public.training_for_clients(text[]) to authenticated, service_role;

create or replace function onboarding_auto_checks(p_client text)
returns table (check_key text, label text, passed boolean)
language sql stable
set search_path = public
as $$
    with c as (select * from clients where name = p_client limit 1)
    select v.check_key, v.label, coalesce(v.passed, false)
    from (select 1) one
    left join c on true
    cross join lateral (values
        ('ad_account_set',      'Meta ad account ID saved',
            nullif(regexp_replace(coalesce(c.ad_account_id, ''), '\D', '', 'g'), '') is not null),
        -- daily_reports came from a Google Sheet via Make, so spend is read as text and converted,
        -- whatever its column type. Account ids compare as bare digits, like reportsForClient().
        ('ads_data_flowing',    'Ad spend showing up in Golden Eye',
            exists (select 1 from daily_reports d
                    where nullif(regexp_replace(coalesce(c.ad_account_id, ''), '\D', '', 'g'), '') is not null
                      and regexp_replace(coalesce(d.ad_account_id::text, ''), '\D', '', 'g') = regexp_replace(c.ad_account_id, '\D', '', 'g')
                      and coalesce(nullif(regexp_replace(coalesce(d.spend::text, ''), '[^0-9.]', '', 'g'), '')::numeric, 0) > 0)),
        ('ghl_location_set',    'GHL sub-account linked',
            nullif(trim(coalesce(c.ghl_location_id, '')), '') is not null),
        ('gsc_connected',       'Search Console connected and syncing',
            c.gsc_property is not null and exists (select 1 from seo_daily d where d.client_name = c.name)),
        ('seranking_connected', 'SE Ranking project syncing',
            c.seranking_site_id is not null and exists (select 1 from seo_rank_checks r where r.client_name = c.name)),
        ('seo_settings_set',    'SEO start date and fee saved',
            c.seo_start_date is not null and c.seo_monthly_fee is not null),
        ('autolog_configured',  'Article auto-logging set up',
            exists (select 1 from seo_webhook_configs w where w.client_name = c.name)),
        -- Cuppa has no API to ask, but its end result is visible: an article published to the
        -- client's site and logged automatically proves Cuppa, the site connection and auto-logging
        -- all work together. Manual changelog entries (created_by an email) don't count.
        ('first_article_logged', 'First article published and auto-logged (Cuppa pipeline working)',
            exists (select 1 from seo_changelog l where l.client_name = c.name and l.created_by in ('webflow', 'wix', 'sanity', 'git'))),
        ('lead_tracking_live',  'Website lead tracking receiving leads',
            exists (select 1 from lead_sources l where l.client_name = c.name)),
        ('first_organic_lead',  'First lead from Google received',
            exists (select 1 from lead_sources l where l.client_name = c.name and l.source = 'organic')),
        ('website_status_set',  'Website situation recorded',
            c.website_status is not null),
        -- Added by training_videos.sql. Passes when nothing required is left, so a client who owes none isn't held up.
        ('training_watched',    'No required training videos left to watch',
            not exists (select 1 from training_for_client(c.name) t where t.required and t.completed_at is null))
    ) as v (check_key, label, passed)
    where p_client is null or exists (select 1 from c);
$$;

-- Our checklist: a step in "Launch ads", just before launching, that ticks itself. New checklists only.
update stage_templates set sort_order = sort_order + 1
where stage = 'Campaign Building' and sort_order >= 6
  and not exists (select 1 from stage_templates where auto_check = 'training_watched');

insert into stage_templates (stage, task_title, task_type, checklist_group, service_keys, sort_order, due_days, auto_check, default_notes)
select 'Campaign Building', 'Training ' || chr(8212) || ' Client has watched the required videos', 'Setup step', 'Launch ads', '{ads}', 6, 6,
       'training_watched',
       'Ticks itself once they have watched everything required in their portal (More, Knowledge Base). Still waiting? Remind them. You can launch without it.'
where not exists (select 1 from stage_templates where auto_check = 'training_watched');

-- The first video: clients with our GHL only (not No Base)
insert into training_videos (title, description, video_url, required, fact_conditions, sort_order)
select 'GHL Mobile App Essentials',
       'How to use the app on your phone: conversations, contacts, opportunities and your calendar.',
       'https://hugnttsqucetldllfgoi.supabase.co/storage/v1/object/public/Training%20Videos/ghl-mobile-app-essentials.mp4',
       true, '{"base_package": ["yes"]}', 1
where not exists (select 1 from training_videos where video_url like '%/ghl-mobile-app-essentials.mp4');

commit;

notify pgrst, 'reload schema';

-- Check afterwards: who gets what, and who still owes it
-- select t.* from clients c cross join lateral training_for_client(c.name) t where c.status = 'active';
