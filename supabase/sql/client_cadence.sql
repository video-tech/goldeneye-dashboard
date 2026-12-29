-- client_cadence: how often each client hears from us, and when a client is a red alert (drafted 2026-12-29).
--
-- The rules are Aidan's, agreed 2026-12-28 and written up in the Second Brain page "Client Contact Cadence":
--   * New clients, first 12 weeks from their start date (contract_start_date, else created_at):
--       weeks 1-4  an email at least every 24 hours, a text at least every 48 hours
--       weeks 5-8  email every 48 hours, text every 48 hours
--       weeks 9-12 email every 48 hours, text every 72 hours
--     A window that runs out is a RED ALERT.
--   * Every client after week 12: the Monday email, the Thursday email, and two texts a week (aimed Tue and Fri).
--     Missing any of them is a flag (client health), not a red alert.
--   * High-volume clients (one lead a day or more over the last 30 days): two whole days in a row with spend and no
--     leads is a RED ALERT (changed from one day on 2026-12-29, to cut false alarms). Checked on yesterday's and the
--     day before's daily_reports rows. A day with no row (no spend) breaks the run.
--   * Monday to Saturday count; Sunday pauses the email and text clocks. The lead rule runs all seven days.
--   * A logged call or Zoom resets both the email and the text clock, and counts as one of the two weekly texts.
--     It does not replace the Monday or Thursday email.
--   * Midas Media and Midas Listings are our own campaigns and are left out. High-intent GHL leads are not here at all:
--     their follow-up stays in GHL.
--
-- What it adds:
--   client_touchpoints     one row per email, text or call with a client. Keyed on client_id only, so a rename needs
--                          no change in rename_client.sql. Filled by the bots and the team (not built yet: the n8n
--                          message digest for iMessage, Gmail sent mail, Pocket, GHL).
--   cadence_add_hours()    adds hours to a time, skipping Sundays in Mountain time.
--   client_cadence_status() one row per active client: where they are in the schedule, what's due, and why they're
--                          a red alert or flagged. Read only; sends nothing.
--
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose. Changes no existing table.

begin;

-- 1. Touchpoints
create table if not exists public.client_touchpoints (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  client_id    uuid not null references public.clients(id),
  channel      text not null check (channel in ('email','text','call')),
  occurred_at  timestamptz not null,
  source       text not null check (source in ('imessage','ghl','gmail','pocket','zoom','phone','manual')),
  source_ref   text,                -- message or recording id, so the same touch is never counted twice
  written_by   text not null        -- 'claude', 'grokbot:<name>', 'n8n', 'aidan', 'kj', or an email
);

create unique index if not exists client_touchpoints_source_ref_uniq
  on public.client_touchpoints (source, source_ref) where source_ref is not null;
create index if not exists client_touchpoints_client_time_idx
  on public.client_touchpoints (client_id, occurred_at desc);

comment on table public.client_touchpoints is
  'One row per email, text or call with a client, for the contact cadence. Keyed on client_id, so renames need nothing.';

alter table public.client_touchpoints enable row level security;

drop policy if exists "Midas team reads touchpoints" on public.client_touchpoints;
create policy "Midas team reads touchpoints" on public.client_touchpoints
  for select to authenticated
  using (public.current_user_is_admin() or lower(coalesce(auth.email(), '')) like '%@midasmediafirm.com');

drop policy if exists "Midas team adds touchpoints" on public.client_touchpoints;
create policy "Midas team adds touchpoints" on public.client_touchpoints
  for insert to authenticated
  with check (public.current_user_is_admin() or lower(coalesce(auth.email(), '')) like '%@midasmediafirm.com');

drop policy if exists "Admins remove touchpoints" on public.client_touchpoints;
create policy "Admins remove touchpoints" on public.client_touchpoints
  for delete to authenticated
  using (public.current_user_is_admin());

revoke all on public.client_touchpoints from anon;
revoke update, truncate on public.client_touchpoints from authenticated;
grant select, insert, delete on public.client_touchpoints to authenticated;

-- 2. Add hours, skipping Sundays (Mountain time). Counts whole hours; an hour that starts on a Sunday doesn't count.
create or replace function public.cadence_add_hours(p_from timestamptz, p_hours int)
returns timestamptz
language plpgsql stable
set search_path = public
as $fn$
declare
  t timestamptz := p_from;
  left_hours int := greatest(coalesce(p_hours, 0), 0);
begin
  while left_hours > 0 loop
    if extract(dow from (t at time zone 'America/Denver')) <> 0 then
      left_hours := left_hours - 1;
    end if;
    t := t + interval '1 hour';
  end loop;
  return t;
end $fn$;

-- 3. The status, one row per active client. Dropped first because its columns have changed since the first draft,
--    and create or replace can't change them.
drop function if exists public.client_cadence_status(timestamptz);
create or replace function public.client_cadence_status(p_now timestamptz default now())
returns table (
  client_id              uuid,
  client_name            text,
  start_date             date,
  week                   int,
  phase                  text,       -- 'new' (weeks 1-12) or 'ongoing'
  last_email_at          timestamptz,
  last_text_at           timestamptz,
  last_call_at           timestamptz,
  email_due_at           timestamptz, -- new clients only
  text_due_at            timestamptz, -- new clients only
  monday_email_missing   boolean,     -- ongoing clients
  thursday_email_missing boolean,     -- ongoing clients
  weekly_texts           int,         -- texts + calls in the week being checked
  weekly_texts_short     boolean,     -- ongoing clients, checked Sunday and Monday for the Mon-Sat just ended
  high_volume            boolean,
  avg_leads_30           numeric,
  yesterday_leads        int,
  yesterday_spend        numeric,
  prior_day_leads        int,         -- the day before yesterday
  prior_day_spend        numeric,
  red_alert              boolean,
  flagged                boolean,
  reasons                text[]
)
language sql stable
security invoker
set search_path = public
as $fn$
with params as (
  select p_now as now_ts,
         (p_now at time zone 'America/Denver') as local_now,
         (p_now at time zone 'America/Denver')::date as today
),
base as (
  select c.id, c.name,
         case when c.contract_start_date ~ '^\d{4}-\d{2}-\d{2}$' then c.contract_start_date::date
              else (c.created_at at time zone 'America/Denver')::date end as start_date,
         regexp_replace(coalesce(c.ad_account_id, ''), '\D', '', 'g') as acct
  from clients c
  where c.status = 'active'
    and c.name not in ('Midas Media', 'Midas Listings')
),
touches as (
  select b.id,
         max(t.occurred_at) filter (where t.channel = 'email') as last_email,
         max(t.occurred_at) filter (where t.channel = 'text')  as last_text,
         max(t.occurred_at) filter (where t.channel = 'call')  as last_call
  from base b left join client_touchpoints t on t.client_id = b.id and t.occurred_at <= (select now_ts from params)
  group by b.id
),
weeks as (
  -- The week being checked for texts: on Sunday and Monday, the Mon-Sat just ended; otherwise the current week.
  select date_trunc('week', p.local_now)::date as this_monday,
         case when extract(dow from p.local_now) in (0, 1)
              then (date_trunc('week', p.local_now - interval '1 day'))::date
              else date_trunc('week', p.local_now)::date end as text_week_monday,
         extract(dow from p.local_now)::int as dow
  from params p
),
leads as (
  select b.id,
         round(coalesce(sum(r."Leads") filter (where r.date between p.today - 30 and p.today - 1), 0) / 30.0, 2) as avg30,
         sum(r."Leads") filter (where r.date = p.today - 1) as y_leads,
         sum(r.spend)   filter (where r.date = p.today - 1) as y_spend,
         sum(r."Leads") filter (where r.date = p.today - 2) as d2_leads,
         sum(r.spend)   filter (where r.date = p.today - 2) as d2_spend
  from base b cross join params p
  left join daily_reports r
    on b.acct <> '' and regexp_replace(coalesce(r.ad_account_id, ''), '\D', '', 'g') = b.acct
   and r.date between p.today - 30 and p.today - 1
  group by b.id
),
s as (
  select b.id, b.name, b.start_date,
         ((p.today - b.start_date) / 7) + 1 as week,
         t.last_email, t.last_text, t.last_call,
         l.avg30, l.y_leads, l.y_spend, l.d2_leads, l.d2_spend,
         p.now_ts, w.this_monday, w.text_week_monday, w.dow,
         -- The start of the client's first day counts as the last contact when nothing is logged yet.
         greatest(coalesce(t.last_email, '-infinity'), coalesce(t.last_call, '-infinity'),
                  (b.start_date::timestamp at time zone 'America/Denver')) as email_ref,
         greatest(coalesce(t.last_text, '-infinity'), coalesce(t.last_call, '-infinity'),
                  (b.start_date::timestamp at time zone 'America/Denver')) as text_ref,
         (select count(*) from client_touchpoints x
           where x.client_id = b.id and x.channel in ('text','call')
             and x.occurred_at >= (w.text_week_monday::timestamp at time zone 'America/Denver')
             and x.occurred_at <  ((w.text_week_monday + 6)::timestamp at time zone 'America/Denver')
             and x.occurred_at <= p.now_ts)::int as wk_texts,
         exists (select 1 from client_touchpoints x where x.client_id = b.id and x.channel = 'email'
                  and x.occurred_at >= (w.this_monday::timestamp at time zone 'America/Denver')
                  and x.occurred_at <= p.now_ts) as email_since_monday,
         exists (select 1 from client_touchpoints x where x.client_id = b.id and x.channel = 'email'
                  and x.occurred_at >= ((w.this_monday + 3)::timestamp at time zone 'America/Denver')
                  and x.occurred_at <= p.now_ts) as email_since_thursday
  from base b
  cross join params p cross join weeks w
  join touches t on t.id = b.id
  join leads l on l.id = b.id
),
r as (
  select s.*,
         s.week <= 12 as is_new,
         case when s.week <= 4 then 24 else 48 end as email_hours,
         case when s.week <= 8 then 48 else 72 end as text_hours,
         coalesce(s.avg30, 0) >= 1 as hv
  from s
),
f as (
  select r.*,
         case when r.is_new then cadence_add_hours(r.email_ref, r.email_hours) end as email_due,
         case when r.is_new then cadence_add_hours(r.text_ref,  r.text_hours)  end as text_due,
         -- Monday email: missing once Monday is over (Tuesday 00:00) with no email since Monday 00:00.
         (not r.is_new and r.dow not in (0, 1) and not r.email_since_monday) as mon_missing,
         -- Thursday email: missing once Thursday is over (Friday or Saturday) with no email since Thursday 00:00.
         (not r.is_new and r.dow in (5, 6) and not r.email_since_thursday) as thu_missing,
         (not r.is_new and r.dow in (0, 1) and r.wk_texts < 2) as texts_short,
         -- Two days in a row with spend and no leads.
         (r.hv and coalesce(r.y_spend, 0) > 0 and coalesce(r.y_leads, 0) = 0
               and coalesce(r.d2_spend, 0) > 0 and coalesce(r.d2_leads, 0) = 0) as no_lead_days
  from r
)
select f.id, f.name, f.start_date, f.week::int,
       case when f.is_new then 'new' else 'ongoing' end,
       f.last_email, f.last_text, f.last_call,
       f.email_due, f.text_due,
       coalesce(f.mon_missing, false), coalesce(f.thu_missing, false),
       f.wk_texts, coalesce(f.texts_short, false),
       f.hv, coalesce(f.avg30, 0), coalesce(f.y_leads, 0)::int, coalesce(f.y_spend, 0),
       coalesce(f.d2_leads, 0)::int, coalesce(f.d2_spend, 0),
       (coalesce(f.email_due < f.now_ts, false) or coalesce(f.text_due < f.now_ts, false) or f.no_lead_days),
       (coalesce(f.mon_missing, false) or coalesce(f.thu_missing, false) or coalesce(f.texts_short, false)),
       array_remove(array[
         case when f.email_due < f.now_ts then format('New client (week %s): no email since %s', f.week,
              to_char(f.email_ref at time zone 'America/Denver', 'Dy Mon DD HH12:MI am')) end,
         case when f.text_due < f.now_ts then format('New client (week %s): no text since %s', f.week,
              to_char(f.text_ref at time zone 'America/Denver', 'Dy Mon DD HH12:MI am')) end,
         case when f.no_lead_days then format('High-volume client: $%s spent over the last 2 days and no leads',
              round(f.y_spend + f.d2_spend)) end,
         case when f.mon_missing then 'Monday update email not sent' end,
         case when f.thu_missing then 'Thursday update email not sent' end,
         case when f.texts_short then format('Only %s of 2 texts last week', f.wk_texts) end
       ], null)
from f
order by 21 desc, 22 desc, f.name
$fn$;

revoke all on function public.client_cadence_status(timestamptz) from public, anon;
grant execute on function public.client_cadence_status(timestamptz) to authenticated;
revoke all on function public.cadence_add_hours(timestamptz, int) from public, anon;
grant execute on function public.cadence_add_hours(timestamptz, int) to authenticated;

commit;

notify pgrst, 'reload schema';
