-- client_updates: the Monday and Thursday client update emails, as drafts for Aidan (drafted 2026-12-30, NOT run).
--
-- Aidan's rule (Dec 2026): every client past week 12 gets a Monday update email and a Thursday update email; he wants Claude to
-- draft them and he approves before anything goes out. Plan doc section 5, job 6 and section 8.
--
-- How it works once switched on:
--   1. Monday and Thursday at 6:15am an n8n workflow asks client_update_facts_for_bots() for every client with updates_enabled.
--   2. It drafts each email with Claude from those facts only, runs the leak guard (delegation/leak_guard.js), and makes a Gmail
--      draft in info@ for each one that passes. Blocked ones are saved here with the reason and never reach Gmail.
--   3. The morning list shows "U: N client updates ready". Aidan edits in Gmail if he wants, then replies "U yes" (or
--      "U yes except Caliber"). approve_client_updates() marks them approved.
--   4. A second workflow sends each approved Gmail draft at 8:30am in the client's time zone (or right away if that's passed)
--      and marks it sent. info@'s sent-mail feed then logs it as an email touchpoint.
-- Nothing is sent without Aidan's yes. A client with nothing to report gets no draft (status skipped, with the reason).
--
-- WHAT IT ADDS:
--   clients.updates_enabled  (default false: nobody gets drafts until Aidan picks the pilot clients)
--   clients.timezone         (null means America/Denver)
--   client_update_drafts     admins only, one row per client per kind per week.
--   client_update_facts(kind, now), client_update_facts_for_bots(secret, kind), save_client_update_draft(...),
--   approve_client_updates(except), client_updates_to_send(secret), mark_client_update_sent(secret, id)
--
-- The facts come only from client-facing tasks (client_visible, or a system task Aidan marked client_reportable, which uses its
-- client_title) and the client's own ad results. Never from notes. The notes are passed to the leak guard only, so it can block
-- a draft that repeats them.
--
-- RUN AFTER delegation_morning_list.sql (it uses task_desk_secret). Re-runnable. Plain ASCII on purpose.

begin;

alter table public.clients add column if not exists updates_enabled boolean not null default false;
alter table public.clients add column if not exists timezone text;

create table if not exists public.client_update_drafts (
  id             bigint generated always as identity primary key,
  client_id      uuid not null references public.clients(id),
  kind           text not null check (kind in ('monday', 'thursday')),
  week_of        date not null,                 -- that week's Monday
  to_emails      text[] not null default '{}',
  subject        text,
  body           text,
  gmail_draft_id text,
  status         text not null default 'draft' check (status in ('draft', 'blocked', 'skipped', 'approved', 'sent', 'failed')),
  reason         text,
  created_at     timestamptz not null default now(),
  approved_at    timestamptz,
  sent_at        timestamptz,
  unique (client_id, kind, week_of)
);
alter table public.client_update_drafts enable row level security;
drop policy if exists "Admins manage client_update_drafts" on public.client_update_drafts;
create policy "Admins manage client_update_drafts" on public.client_update_drafts
  for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin());
revoke all on public.client_update_drafts from anon;

create or replace function public.client_update_facts(p_kind text, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_today  date := (p_now at time zone 'America/Denver')::date;
  v_monday date := date_trunc('week', (p_now at time zone 'America/Denver'))::date;
  v_friday date := date_trunc('week', (p_now at time zone 'America/Denver'))::date + 4;
  v_out    jsonb;
begin
  perform delegation_require_admin();
  if p_kind not in ('monday', 'thursday') then raise exception 'kind must be monday or thursday'; end if;

  with c as (
    select cl.id, cl.name, cl.client_email, coalesce(cl.timezone, 'America/Denver') as tz,
           regexp_replace(coalesce(cl.ad_account_id, ''), '\D', '', 'g') as acct,
           lower(regexp_replace(cl.name, '[^a-zA-Z0-9]', '', 'g')) as norm
    from clients cl
    where cl.status = 'active' and cl.updates_enabled and cl.name not in ('Midas Media', 'Midas Listings')
  ),
  t as (
    select c.id as cid, tk.status, tk.due, tk.updated_at, tk.notes,
           coalesce(case when tk.task_key is not null then tk.client_title end, tk.title) as words
    from c join tasks tk on lower(regexp_replace(coalesce(tk.client, ''), '[^a-zA-Z0-9]', '', 'g')) = c.norm
    where tk.archived_at is null
      and coalesce(tk.type, '') <> 'Setup step'
      and (tk.client_visible or (tk.task_key is not null and tk.client_reportable and tk.client_title is not null))
  ),
  r as (
    select c.id as cid, sum(d."Leads") as leads, sum(d.spend) as spend
    from c join daily_reports d on c.acct <> '' and regexp_replace(coalesce(d.ad_account_id, ''), '\D', '', 'g') = c.acct
    where d.date between v_today - 7 and v_today - 1
    group by c.id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'client_id', c.id, 'client', c.name, 'kind', p_kind, 'week_of', v_monday, 'timezone', c.tz,
           'to_emails', (select coalesce(jsonb_agg(lower(btrim(e))), '[]'::jsonb)
                         from unnest(string_to_array(regexp_replace(coalesce(c.client_email, ''), '\s', '', 'g'), ',')) e where e like '%@%'),
           'first_names', (select coalesce(jsonb_agg(distinct split_part(btrim(cc.contact_name), ' ', 1)), '[]'::jsonb)
                           from client_contacts cc where cc.client_name = c.name and coalesce(cc.active, true)
                             and coalesce(cc.role, 'owner') = 'owner' and coalesce(cc.contact_name, '') <> ''),
           'done_this_week', (select coalesce(jsonb_agg(t.words order by t.updated_at), '[]'::jsonb) from t
                              where t.cid = c.id and t.status = 'Complete' and (t.updated_at at time zone 'America/Denver')::date >= v_monday),
           'open_due_by_friday', (select coalesce(jsonb_agg(t.words order by t.due), '[]'::jsonb) from t
                                  where t.cid = c.id and t.status <> 'Complete' and t.due is not null and t.due <= v_friday),
           'in_progress', (select coalesce(jsonb_agg(t.words), '[]'::jsonb) from t
                           where t.cid = c.id and t.status = 'In Progress' and (t.due is null or t.due > v_friday)),
           'leads_last_7_days', coalesce(r.leads, 0),
           'spend_last_7_days', case when r.spend is not null then '$' || to_char(round(r.spend), 'FM999,999,990') end,
           'internal_snippets', (select coalesce(jsonb_agg(left(t.notes, 200)), '[]'::jsonb) from t where t.cid = c.id and coalesce(t.notes, '') <> '')
         ) order by c.name), '[]'::jsonb)
  into v_out
  from c left join r on r.cid = c.id;

  return jsonb_build_object('kind', p_kind, 'week_of', v_monday, 'today', v_today, 'clients', v_out,
    'all_client_names', (select coalesce(jsonb_agg(name order by name), '[]'::jsonb) from clients where status = 'active'));
end
$fn$;

create or replace function public.client_update_facts_for_bots(p_kind text, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
begin
  perform task_desk_check_secret(p_secret);
  return client_update_facts(p_kind, now());
end
$fn$;

create or replace function public.save_client_update_draft(p_client_id uuid, p_kind text, p_week_of date, p_to text[], p_subject text,
                                                           p_body text, p_gmail_draft_id text, p_status text, p_reason text,
                                                           p_secret text default null)
returns bigint
language plpgsql
security definer
set search_path = public
as $fn$
declare v_id bigint;
begin
  perform task_desk_check_secret(p_secret);
  if p_status not in ('draft', 'blocked', 'skipped') then raise exception 'a new draft is draft, blocked or skipped'; end if;
  insert into client_update_drafts (client_id, kind, week_of, to_emails, subject, body, gmail_draft_id, status, reason)
  values (p_client_id, p_kind, p_week_of, coalesce(p_to, '{}'), p_subject, p_body, p_gmail_draft_id, p_status, p_reason)
  on conflict (client_id, kind, week_of) do update
     set to_emails = excluded.to_emails, subject = excluded.subject, body = excluded.body,
         gmail_draft_id = excluded.gmail_draft_id, status = excluded.status, reason = excluded.reason, created_at = now()
   where client_update_drafts.status in ('draft', 'blocked', 'skipped')      -- never touch one already approved or sent
  returning id into v_id;
  return v_id;
end
$fn$;

-- "U yes" / "U yes except Caliber": approves this week's waiting drafts, leaving out any client whose name contains an except word.
create or replace function public.approve_client_updates(p_except text[] default '{}')
returns int
language plpgsql
security definer
set search_path = public
as $fn$
declare v_n int;
begin
  perform delegation_require_admin();
  with u as (
    update client_update_drafts d set status = 'approved', approved_at = now()
    from clients c
    where c.id = d.client_id and d.status = 'draft' and d.gmail_draft_id is not null
      and d.created_at > now() - interval '4 days'
      and not exists (select 1 from unnest(coalesce(p_except, '{}')) x
                      where length(btrim(x)) >= 3
                        and lower(regexp_replace(c.name, '[^a-zA-Z0-9]', '', 'g')) like '%' || lower(regexp_replace(x, '[^a-zA-Z0-9]', '', 'g')) || '%')
    returning 1)
  select count(*) into v_n from u;
  return v_n;
end
$fn$;

-- Approved drafts whose send time has come: 8:30am in the client's time zone on the day they were approved, or now if later.
create or replace function public.client_updates_to_send(p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
begin
  perform task_desk_check_secret(p_secret);
  return coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'client', c.name, 'gmail_draft_id', d.gmail_draft_id))
                   from client_update_drafts d join clients c on c.id = d.client_id
                   where d.status = 'approved' and d.gmail_draft_id is not null
                     and (now() at time zone coalesce(c.timezone, 'America/Denver'))::time >= time '08:30'
                     and (now() at time zone coalesce(c.timezone, 'America/Denver'))::time <  time '20:00'), '[]'::jsonb);
end
$fn$;

create or replace function public.mark_client_update_sent(p_id bigint, p_ok boolean, p_error text default null, p_secret text default null)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
begin
  perform task_desk_check_secret(p_secret);
  update client_update_drafts
     set status = case when p_ok then 'sent' else 'failed' end,
         sent_at = case when p_ok then now() else sent_at end,
         reason = case when p_ok then reason else left(coalesce(p_error, 'send failed'), 300) end
   where id = p_id and status = 'approved';
end
$fn$;

revoke all on function public.client_update_facts(text, timestamptz) from public, anon;
grant execute on function public.client_update_facts(text, timestamptz) to authenticated;
revoke all on function public.approve_client_updates(text[]) from public, anon;
grant execute on function public.approve_client_updates(text[]) to authenticated;
revoke all on function public.client_update_facts_for_bots(text, text) from public;
revoke all on function public.save_client_update_draft(uuid, text, date, text[], text, text, text, text, text, text) from public;
revoke all on function public.client_updates_to_send(text) from public;
revoke all on function public.mark_client_update_sent(bigint, boolean, text, text) from public;
grant execute on function public.client_update_facts_for_bots(text, text) to anon, authenticated;
grant execute on function public.save_client_update_draft(uuid, text, date, text[], text, text, text, text, text, text) to anon, authenticated;
grant execute on function public.client_updates_to_send(text) to anon, authenticated;
grant execute on function public.mark_client_update_sent(bigint, boolean, text, text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Pick the pilot clients (Aidan's call; the plan suggested PANDEN, Red Valley and Caliber):
--   update clients set updates_enabled = true where name in ('PANDEN Construction', 'Red Valley Construction', 'Caliber Cabinets');
-- See what Monday's drafts would be built from, without drafting anything:
--   select client_update_facts('monday');
