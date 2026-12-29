-- notification_routes: who gets each Golden Eye alert, in one table instead of a phone number in the code (drafted 2026-12-29).
--
-- WHY: daily_pull_check() and meta_sync_check() texted Tenny's number, written into each function as a constant. Tenny is
-- leaving Midas around 2027-01-01, so those two alerts would keep going to him, or nowhere. Now each function asks
-- notification_recipients('<alert>') who to text, and changing who gets an alert is one UPDATE, not a new function.
--
-- WHAT RUNNING THIS CHANGES: nothing anyone notices. The routes start exactly as today (both checks go to Tenny), and the two
-- functions are copied from supabase/sql/daily_pull_check.sql and meta_sync_check.sql, which matched the live database on
-- 2026-12-29, with only who-gets-it changed. The schedules are not touched.
--
-- TO MOVE AN ALERT (example, once Aidan decides):
--   update notification_routes set recipients = array['Aidan'] where alert_key in ('daily_pull_check', 'meta_sync_check');
--
-- HOW NAMES BECOME PHONES: the same rule as notify_task_assignee(): team_contacts first, then active admin_alert_recipients,
-- by full or first name. A number typed with a leading + keeps its country code (KJ), anything else is US.
-- A route with nobody reachable sends nothing and returns reason 'no recipients'; it never falls back to someone else.
--
-- Test without texting:  select daily_pull_check(false); select meta_sync_check(false);   (each now shows who it would text)
-- Run once in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create table if not exists public.notification_routes (
    alert_key   text primary key,
    description text not null,
    recipients  text[] not null default '{}',
    active      boolean not null default true,
    updated_at  timestamptz not null default now()
);

insert into public.notification_routes (alert_key, description, recipients) values
    ('daily_pull_check', 'A steady spender has no daily_reports row for yesterday (10:05am Mountain)', array['Tenny']),
    ('meta_sync_check',  'Meta ad sync did not reach yesterday for a client (18:00 UTC)',               array['Tenny'])
on conflict (alert_key) do nothing;

alter table public.notification_routes enable row level security;
drop policy if exists "Admins manage notification routes" on public.notification_routes;
create policy "Admins manage notification routes" on public.notification_routes
    for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin());
revoke all on public.notification_routes from anon;

create or replace function public.notification_recipients(p_alert text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $fn$
declare
    v_out jsonb := '[]'::jsonb;
    v_name text;
    v_phone text;
    v_intl boolean;
begin
    for v_name in
        select btrim(n) from notification_routes r, unnest(r.recipients) n
        where r.alert_key = p_alert and r.active and btrim(n) <> ''
    loop
        v_phone := null;
        select c.phone into v_phone from team_contacts c
        where lower(c.name) = lower(v_name) or lower(split_part(c.name, ' ', 1)) = lower(v_name)
        order by (lower(c.name) = lower(v_name)) desc limit 1;
        if v_phone is null then
            select a.phone into v_phone from admin_alert_recipients a
            where coalesce(a.active, true)
              and (lower(a.name) = lower(v_name) or lower(split_part(a.name, ' ', 1)) = lower(v_name))
            order by (lower(a.name) = lower(v_name)) desc limit 1;
        end if;
        v_intl := left(btrim(coalesce(v_phone, '')), 1) = '+';
        v_phone := regexp_replace(coalesce(v_phone, ''), '\D', '', 'g');
        if length(v_phone) >= 10
           and not exists (select 1 from jsonb_array_elements(v_out) e where e->>'name' = v_name) then
            v_out := v_out || jsonb_build_array(jsonb_build_object(
                'name', v_name, 'phone', case when v_intl then '+' || v_phone else '+1' || right(v_phone, 10) end));
        end if;
    end loop;
    return v_out;
end $fn$;

revoke execute on function public.notification_recipients(text) from public, anon, authenticated;

create or replace function public.daily_pull_check(p_send boolean default true, p_day date default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_hook constant text := 'https://hook.us2.make.com/c8l92w09rw5jrncifjxif0b8r1yf89ha';
    v_recipients jsonb := public.notification_recipients('daily_pull_check');
    v_day date := coalesce(p_day, current_date - 1);
    v_missing text[];
    v_steady int;
    v_secret text;
    v_msg text;
begin
    create temporary table if not exists _pull_steady (name text, acct text) on commit drop;
    truncate _pull_steady;

    insert into _pull_steady (name, acct)
    select c.name, regexp_replace(c.ad_account_id, '\D', '', 'g')
    from clients c
    where coalesce(c.status, 'active') not in ('paused', 'archived')
      and nullif(btrim(c.ad_account_id), '') is not null
      and nullif(btrim(c.business_id), '') is not null
      and (select count(distinct r.date) from daily_reports r
           where regexp_replace(coalesce(r.ad_account_id, ''), '\D', '', 'g') = regexp_replace(c.ad_account_id, '\D', '', 'g')
             and r.date between v_day - 7 and v_day - 1) >= 5;

    select count(*) into v_steady from _pull_steady;

    select array_agg(s.name order by s.name) into v_missing
    from _pull_steady s
    where not exists (
        select 1 from daily_reports r
        where regexp_replace(coalesce(r.ad_account_id, ''), '\D', '', 'g') = s.acct and r.date = v_day);

    if v_missing is null then
        return jsonb_build_object('ok', true, 'day', v_day, 'steady_clients', v_steady, 'missing', '[]'::jsonb, 'texted', false);
    end if;

    -- One line, no double quotes or backslashes: Make drops this into raw-text JSON.
    v_msg := 'Golden Eye: the ad pull for ' || to_char(v_day, 'Mon FMDD') || ' is missing '
        || case when array_length(v_missing, 1) = v_steady and v_steady > 1 then 'every client (did it run?)'
                else array_length(v_missing, 1) || ' client' || case when array_length(v_missing, 1) = 1 then '' else 's' end
                     || ': ' || regexp_replace(array_to_string(v_missing, ', '), '[\r\n"\\]+', ' ', 'g') end
        || '. Replay it in Make (Midas Dashboard).';

    if not p_send then
        return jsonb_build_object('ok', true, 'day', v_day, 'steady_clients', v_steady, 'missing', to_jsonb(v_missing), 'texted', false, 'message', v_msg, 'to', v_recipients);
    end if;

    if jsonb_array_length(v_recipients) = 0 then
        raise warning 'daily_pull_check: nobody is set to get this alert in notification_routes, nothing was sent';
        return jsonb_build_object('ok', false, 'missing', to_jsonb(v_missing), 'texted', false, 'reason', 'no recipients');
    end if;

    select s.decrypted_secret into v_secret
    from vault.decrypted_secrets s where s.name = 'make_onboarding_hook_secret' limit 1;
    if coalesce(v_secret, '') = '' then
        raise warning 'daily_pull_check: the Make secret is missing from Vault, nothing was sent';
        return jsonb_build_object('ok', false, 'day', v_day, 'missing', to_jsonb(v_missing), 'texted', false, 'reason', 'secret missing');
    end if;

    begin
        perform net.http_post(
            url := v_hook,
            headers := '{"Content-Type": "application/json"}'::jsonb,
            body := jsonb_build_object(
                'event', 'client_request',
                'kind', 'pull_check',
                'request_type', 'Data pull',
                'client', 'Golden Eye',
                'title', 'Ad pull incomplete',
                'subject', 'Ad pull incomplete',
                'notes', '',
                'message', v_msg,
                'recipients', v_recipients,
                'secret', v_secret));
    exception when others then
        raise warning 'daily_pull_check: could not reach Make: %', sqlerrm;
        return jsonb_build_object('ok', false, 'day', v_day, 'missing', to_jsonb(v_missing), 'texted', false, 'reason', sqlerrm);
    end;

    return jsonb_build_object('ok', true, 'day', v_day, 'steady_clients', v_steady, 'missing', to_jsonb(v_missing), 'texted', true);
end;
$$;

revoke execute on function public.daily_pull_check(boolean, date) from public, anon, authenticated;

create or replace function public.meta_sync_check(p_send boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_hook constant text := 'https://hook.us2.make.com/c8l92w09rw5jrncifjxif0b8r1yf89ha';
    v_recipients jsonb := public.notification_recipients('meta_sync_check');
    v_yesterday date := (now() at time zone 'America/Denver')::date - 1;
    v_behind text[];
    v_secret text;
    v_msg text;
begin
    select array_agg(line order by line) into v_behind
    from (
        select s.client_name || ' ('
               || case
                    when nullif(split_part(s.last_window, '..', 2), '')::date < v_yesterday
                        then 'last synced to ' || to_char(nullif(split_part(s.last_window, '..', 2), '')::date, 'Mon FMDD')
                             || coalesce(', ' || left(regexp_replace(nullif(s.last_error, ''), '[\r\n"\\]+', ' ', 'g'), 60), '')
                    else 'some days missing'
                  end || ')' as line
        from meta_sync_state s
        join clients c on c.name = s.client_name
        where coalesce(c.status, 'active') not in ('paused', 'archived')
          and nullif(s.last_window, '') is not null
          and (nullif(split_part(s.last_window, '..', 2), '')::date < v_yesterday
               or coalesce(s.last_error, '') like 'partial%')
    ) x;

    if v_behind is null then
        return jsonb_build_object('ok', true, 'yesterday', v_yesterday, 'behind', '[]'::jsonb, 'texted', false);
    end if;

    -- One line, no double quotes or backslashes: Make drops this into raw-text JSON.
    v_msg := 'Golden Eye: Meta ad sync is behind for ' || array_length(v_behind, 1)
        || case when array_length(v_behind, 1) = 1 then ' client: ' else ' clients: ' end
        || array_to_string(v_behind, '; ') || '. Check meta-sync.';

    if not p_send then
        return jsonb_build_object('ok', true, 'yesterday', v_yesterday, 'behind', to_jsonb(v_behind), 'texted', false, 'message', v_msg, 'to', v_recipients);
    end if;

    if jsonb_array_length(v_recipients) = 0 then
        raise warning 'meta_sync_check: nobody is set to get this alert in notification_routes, nothing was sent';
        return jsonb_build_object('ok', false, 'behind', to_jsonb(v_behind), 'texted', false, 'reason', 'no recipients');
    end if;

    select s.decrypted_secret into v_secret
    from vault.decrypted_secrets s where s.name = 'make_onboarding_hook_secret' limit 1;
    if coalesce(v_secret, '') = '' then
        raise warning 'meta_sync_check: the Make secret is missing from Vault, nothing was sent';
        return jsonb_build_object('ok', false, 'behind', to_jsonb(v_behind), 'texted', false, 'reason', 'secret missing');
    end if;

    begin
        perform net.http_post(
            url := v_hook,
            headers := '{"Content-Type": "application/json"}'::jsonb,
            body := jsonb_build_object(
                'event', 'client_request',
                'kind', 'meta_sync_check',
                'request_type', 'Data pull',
                'client', 'Golden Eye',
                'title', 'Meta sync behind',
                'subject', 'Meta sync behind',
                'notes', '',
                'message', v_msg,
                'recipients', v_recipients,
                'secret', v_secret));
    exception when others then
        raise warning 'meta_sync_check: could not reach Make: %', sqlerrm;
        return jsonb_build_object('ok', false, 'behind', to_jsonb(v_behind), 'texted', false, 'reason', sqlerrm);
    end;

    return jsonb_build_object('ok', true, 'yesterday', v_yesterday, 'behind', to_jsonb(v_behind), 'texted', true);
end;
$$;

revoke execute on function public.meta_sync_check(boolean) from public, anon, authenticated;

commit;

-- Who each alert reaches right now, and what each check would say without texting:
select alert_key, recipients, public.notification_recipients(alert_key) from notification_routes;
select public.daily_pull_check(false);
select public.meta_sync_check(false);
