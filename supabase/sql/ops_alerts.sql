-- ops_alerts: one list of what's wrong right now and what to do about it (drafted 2026-12-30, NOT run).
--
-- WHY: Aidan wants system problems visible to Claude and the Grokbots (Phylax collects, Omnia briefs), not only as texts to
-- whoever is on the alert route. Today each check lives in its own place: the pull and sync checks text one person, the
-- cadence status is a function nobody reads yet, meta-sync and SEO errors sit in state tables, failed cron jobs sit in
-- cron.job_run_details. This gathers them into one read-only list with a plain-English fix for each line.
--
-- WHAT IT ADDS (sends nothing, changes no existing table):
--   ops_alerts(now)              one row per problem: severity (red, flag, system), area, client, what, what to do, since.
--                                Admins only when called from the app; the SQL Editor and Claude's read-only connection can
--                                call it too.
--   ops_alerts_for_bots(secret)  the same list as JSON for n8n (the daily email to info@, which Phylax reads). Uses the
--                                touchpoint_ingest_secret from touchpoint_email_feed.sql, so the Mac needs one credential.
--
-- WHAT IT LOOKS AT, each in its own block so one broken check never hides the others:
--   1. Client contact cadence (client_cadence_status): red alerts and flags, one line per reason. Until a feed has logged
--      anything in the last 14 days, its lines are marked provisional, because every client looks overdue without it.
--   2. The daily ad pull (daily_pull_check, dry run) after 10:00 Mountain, and meta-sync (meta_sync_check, dry run) after 9:00.
--   3. meta-sync and SEO sync errors for active clients.
--   4. Onboarding clients not found exactly once in our Midas GHL (their onboarding-complete text would not go out).
--   5. GHL account creation errors (ghl-account).
--   6. Scheduled jobs that failed in the last 24 hours.
--   7. No morning audit card by 10:30 Mountain on a weekday.
--   8. A contact feed that worked before and has gone quiet (the Mac asleep or n8n off).
--
-- RUN AFTER client_cadence.sql, notification_routes.sql and touchpoint_email_feed.sql.
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create or replace function public.ops_alerts(p_now timestamptz default now())
returns table (severity text, area text, client_name text, what text, what_to_do text, since timestamptz)
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_local      timestamp := p_now at time zone 'America/Denver';
  v_today      date := (p_now at time zone 'America/Denver')::date;
  v_dow        int := extract(dow from (p_now at time zone 'America/Denver'))::int;
  v_mins       int := extract(hour from (p_now at time zone 'America/Denver'))::int * 60
                      + extract(minute from (p_now at time zone 'America/Denver'))::int;
  v_text_live  boolean;
  v_email_live boolean;
  v_j          jsonb;
  r            record;
  v_reason     text;
begin
  -- Admins in the app; the SQL Editor, the service role and Claude's read-only role have no JWT role of 'authenticated'.
  if coalesce(current_setting('request.jwt.claims', true), '') <> ''
     and coalesce((current_setting('request.jwt.claims', true)::jsonb ->> 'role'), '') = 'authenticated'
     and not public.current_user_is_admin() then
    raise exception 'ops alerts are for admins' using errcode = '42501';
  end if;

  -- 1. Contact cadence
  begin
    v_text_live  := exists (select 1 from client_touchpoints t where t.channel in ('text', 'call') and t.created_at > p_now - interval '14 days');
    v_email_live := exists (select 1 from client_touchpoints t where t.channel = 'email' and t.created_at > p_now - interval '14 days');
    for r in select * from client_cadence_status(p_now) s where s.red_alert or s.flagged loop
      foreach v_reason in array r.reasons loop
        severity := case when v_reason like 'New client%' or v_reason like 'High-volume%' then 'red' else 'flag' end;
        area := 'Client contact';
        client_name := r.client_name;
        what := v_reason
          || case when v_reason ~* 'text' and not v_text_live then ' (provisional: the text feed is not logging yet)'
                  when v_reason ~* 'email' and not v_email_live then ' (provisional: the email feed is not logging yet)'
                  else '' end;
        what_to_do := case
          when v_reason like 'High-volume%' then 'Check their ads, form and lead delivery now, then tell them what you found'
          when v_reason like 'New client%' and v_reason ~* 'email' then 'Send them an update email today'
          when v_reason like 'New client%' and v_reason ~* 'text' then 'Text them today'
          when v_reason like 'Monday%' then 'Send the Monday update email'
          when v_reason like 'Thursday%' then 'Send the Thursday update email'
          else 'Text them this week' end;
        since := null;
        return next;
      end loop;
    end loop;
  exception when others then
    severity := 'system'; area := 'Client contact'; client_name := null;
    what := 'Could not check the contact cadence: ' || sqlerrm; what_to_do := 'Run select * from client_cadence_status() in the SQL Editor'; since := null;
    return next;
  end;

  -- 2a. Daily ad pull (Make), once the morning pulls have had their chance
  if v_mins >= 10 * 60 then
    begin
      v_j := daily_pull_check(false, null);
      for r in select jsonb_array_elements_text(coalesce(v_j -> 'missing', '[]'::jsonb)) as name loop
        severity := 'system'; area := 'Daily ad pull'; client_name := r.name;
        what := format('No ad data for %s in Golden Eye yet', to_char(v_today - 1, 'Dy Mon DD'));
        what_to_do := 'Check the Make "Midas Dashboard" runs, then replay the run or check the client''s ad account';
        since := null;
        return next;
      end loop;
    exception when others then
      severity := 'system'; area := 'Daily ad pull'; client_name := null;
      what := 'Could not run the pull check: ' || sqlerrm; what_to_do := 'Run select daily_pull_check(false) in the SQL Editor'; since := null;
      return next;
    end;
  end if;

  -- 2b. meta-sync behind
  if v_mins >= 9 * 60 then
    begin
      v_j := meta_sync_check(false);
      for r in select jsonb_array_elements_text(coalesce(v_j -> 'behind', '[]'::jsonb)) as name loop
        severity := 'system'; area := 'Meta sync'; client_name := r.name;
        what := 'Per-ad data from Meta is behind (the morning audit can''t name ads to turn off)';
        what_to_do := 'Read meta_sync_state.last_error for the client; a backfill call is in supabase/functions/meta-sync/schedule.sql';
        since := null;
        return next;
      end loop;
    exception when others then
      severity := 'system'; area := 'Meta sync'; client_name := null;
      what := 'Could not run the meta-sync check: ' || sqlerrm; what_to_do := 'Run select meta_sync_check(false) in the SQL Editor'; since := null;
      return next;
    end;
  end if;

  -- 3. Sync errors for active clients
  begin
    for r in select m.client_name as name, m.last_error as err, m.last_run_at as at
             from meta_sync_state m join clients c on c.name = m.client_name
             where c.status = 'active' and m.last_error is not null and m.last_error not like 'partial:%' loop
      severity := 'system'; area := 'Meta sync'; client_name := r.name;
      what := 'meta-sync can''t read the ad account: ' || left(r.err, 140);
      what_to_do := case when r.err ~* 'NOT grant' then 'Have the client share the ad account with Midas Media LLC, then assign it to Golden Eye Sync'
                         else 'Read meta_sync_state.last_error and rerun meta-sync for this client' end;
      since := r.at;
      return next;
    end loop;
    for r in select s.client_name as name, s.source as src, s.last_error as err, s.last_run_at as at
             from seo_sync_state s join clients c on c.name = s.client_name
             where c.status = 'active' and s.last_error is not null loop
      severity := 'system'; area := 'SEO sync (' || r.src || ')'; client_name := r.name;
      what := left(r.err, 160);
      what_to_do := case when r.err ~* '403' then 'Add the Golden Eye service account to this property, then press Test in Edit Client'
                         else 'Read seo_sync_state.last_error; the fix is usually in the sync function' end;
      since := r.at;
      return next;
    end loop;
  exception when undefined_table then null;
  end;

  -- 4. Onboarding clients not found exactly once in our Midas GHL
  begin
    for r in select g.client_name as name, g.status as st, g.checked_at as at
             from client_ghl_contacts g join clients c on c.name = g.client_name
             where c.status = 'active' and c.current_stage = 'Onboarding' and g.status <> 'found' loop
      severity := 'system'; area := 'GHL contact'; client_name := r.name;
      what := format('Not found exactly once in our Midas GHL (%s), so their onboarding-complete text would not go out', r.st);
      what_to_do := 'Add or merge their contact in the Midas GHL with the email on their client record, then press Check now on the Roster';
      since := r.at;
      return next;
    end loop;
  exception when undefined_table or undefined_column then null;
  end;

  -- 5. GHL account creation errors
  begin
    for r in select a.client_name as name, a.status as st, a.last_error as err, a.updated_at as at
             from ghl_accounts a join clients c on c.name = a.client_name
             where c.status = 'active' and a.last_error is not null and a.status <> 'filled' loop
      severity := 'system'; area := 'GHL account'; client_name := r.name;
      what := format('Their GHL account is stuck at %s: %s', r.st, left(r.err, 120));
      what_to_do := 'Read ghl_accounts for the client; an admin can retry with ghl-account mode retry';
      since := r.at;
      return next;
    end loop;
  exception when undefined_table then null;
  end;

  -- 6. Failed scheduled jobs in the last 24 hours
  begin
    for r in select j.jobname as name, count(*) as n, max(d.start_time) as at, max(d.return_message) as msg
             from cron.job_run_details d join cron.job j on j.jobid = d.jobid
             where d.status = 'failed' and d.start_time > p_now - interval '24 hours'
             group by j.jobname loop
      severity := 'system'; area := 'Scheduled job'; client_name := null;
      what := format('%s failed %s time%s in the last day: %s', r.name, r.n, case when r.n = 1 then '' else 's' end, left(coalesce(r.msg, ''), 120));
      what_to_do := 'Read cron.job_run_details for the full error';
      since := r.at;
      return next;
    end loop;
  exception when others then null;   -- no cron schema (tests) or no access
  end;

  -- 7. No morning audit card by 10:30 on a weekday
  begin
    if v_dow between 1 and 5 and v_mins >= 10 * 60 + 30
       and not exists (select 1 from morning_audits a where (a.created_at at time zone 'America/Denver')::date = v_today) then
      severity := 'system'; area := 'Morning audit'; client_name := null;
      what := 'No morning audit card today';
      what_to_do := 'Press Run Morning Audit on the dashboard, then check the morning-audit function logs';
      since := null;
      return next;
    end if;
  exception when undefined_table then null;
  end;

  -- 8. A contact feed that worked before and went quiet
  begin
    for r in select t.source as src, max(t.created_at) as last_at from client_touchpoints t
             where t.written_by = 'n8n' group by t.source
             having max(t.created_at) < p_now - case when t.source = 'gmail' then interval '3 days' else interval '2 days' end loop
      severity := 'system'; area := 'Contact feed'; client_name := null;
      what := format('The %s contact feed has logged nothing since %s', r.src, to_char(r.last_at at time zone 'America/Denver', 'Dy Mon DD HH12:MI am'));
      what_to_do := 'Check that the Mac is awake and the n8n "Client Contact Log" workflow is on and not failing';
      since := r.last_at;
      return next;
    end loop;
  exception when undefined_table then null;
  end;

  return;
end
$fn$;

create or replace function public.ops_alerts_for_bots(p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_given  text;
  v_secret text;
begin
  begin
    v_given := coalesce(p_secret, current_setting('request.headers', true)::json ->> 'x-touchpoint-secret');
  exception when others then
    v_given := p_secret;
  end;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'touchpoint_ingest_secret' limit 1;
  if coalesce(v_secret, '') = '' or coalesce(v_given, '') <> v_secret then
    raise exception 'ops alerts refused: wrong or missing secret' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'generated_at', now(),
    'alerts', coalesce((select jsonb_agg(to_jsonb(a) order by case a.severity when 'red' then 0 when 'system' then 1 else 2 end, a.area, a.client_name)
                        from ops_alerts(now()) a), '[]'::jsonb));
end
$fn$;

revoke all on function public.ops_alerts(timestamptz) from public, anon;
grant execute on function public.ops_alerts(timestamptz) to authenticated;
revoke all on function public.ops_alerts_for_bots(text) from public;
grant execute on function public.ops_alerts_for_bots(text) to anon, authenticated;

-- Claude's read-only connection (supabase_read_only_user) may read the list too.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant execute on function public.ops_alerts(timestamptz) to supabase_read_only_user';
  end if;
end $$;

commit;

notify pgrst, 'reload schema';

-- Read it:
--   select * from ops_alerts();
