-- touchpoint_contact_feed: logs texts and calls with clients into client_touchpoints (drafted 2026-12-30, NOT run).
--
-- WHY: the contact cadence counts emails, texts and calls. touchpoint_email_feed.sql covers info@'s sent mail. This covers
-- the rest: texts Aidan sends from his cell (iMessage and SMS, read through BlueBubbles on his Mac), texts KJ sends from GHL,
-- and calls logged in GHL. Two n8n workflows on the Mac post here: "Client Contact Log: texts from my cell" and
-- "Client Contact Log: GHL texts and calls". As with email, the matching happens in this function against Golden Eye's own
-- client list, so n8n carries no copy of who the clients are.
--
-- RUN AFTER touchpoint_email_feed.sql: it reuses that file's secret (touchpoint_ingest_secret) and excluded list.
--
-- WHAT IT ADDS:
--   log_contact_events(events, secret)  events = [{ id, at, channel 'text'|'call', source 'imessage'|'ghl'|'phone', handles: [...] }]
--                                       A handle is a phone number in any format or an email address (an iMessage Apple ID).
--                                       One event that reaches two clients (a group text) logs one row for each.
--                                       Re-sending the same event logs nothing new (source_ref = event id : client id).
--   Seeds the excluded list with Dan's cell (Midas partner), the same number the message digest treats as internal.
--
-- HOW A HANDLE MATCHES A CLIENT (active clients only, Midas Media and Midas Listings left out):
--   a phone matches when its last 10 digits equal a client_contacts.phone or the client's client_profiles.business_phone;
--   an email matches only exactly (clients.client_email or client_contacts.email). No company-domain matching here: a text
--   to an Apple ID at a company domain is rare, and a wrong match would hide a missed client.
--   Numbers shorter than 10 digits (short codes) never match. The excluded list never matches.
--
-- SENDS NOTHING. Changes no existing table. The workflows stay off until Aidan turns them on.
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

insert into public.touchpoint_excluded_addresses (address, reason)
values ('8017552527', 'Dan Paniagua cell, Midas partner (the message digest treats him as internal too)')
on conflict (address) do nothing;

create or replace function public.log_contact_events(p_events jsonb, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_given  text;
  v_secret text;
  v_logged int := 0;
  v_events int;
begin
  begin
    v_given := coalesce(p_secret, current_setting('request.headers', true)::json ->> 'x-touchpoint-secret');
  exception when others then
    v_given := p_secret;
  end;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'touchpoint_ingest_secret' limit 1;
  if coalesce(v_secret, '') = '' or coalesce(v_given, '') <> v_secret then
    raise exception 'touchpoint feed refused: wrong or missing secret' using errcode = '42501';
  end if;
  if p_events is null or jsonb_typeof(p_events) <> 'array' then
    raise exception 'events must be a list';
  end if;
  v_events := jsonb_array_length(p_events);
  if v_events > 500 then
    raise exception 'at most 500 events at a time';
  end if;

  with ev as (
    select e ->> 'id' as id,
           (e ->> 'at')::timestamptz as at,
           e ->> 'channel' as channel,
           e ->> 'source' as source,
           lower(btrim(h.handle)) as handle
    from jsonb_array_elements(p_events) e
    cross join lateral jsonb_array_elements_text(coalesce(e -> 'handles', '[]'::jsonb)) as h(handle)
    where coalesce(e ->> 'id', '') <> ''
      and (e ->> 'at') is not null
      and e ->> 'channel' in ('text', 'call')
      and e ->> 'source' in ('imessage', 'ghl', 'phone')
  ),
  clean as (
    select id, at, channel, source,
           case when handle like '%@%' then handle
                else right(regexp_replace(handle, '\D', '', 'g'), 10) end as key,
           handle like '%@%' as is_email
    from ev
    where at <= now() + interval '5 minutes'
  ),
  usable as (
    select * from clean
    where (is_email and key like '%_@_%.__%' and split_part(key, '@', 2) <> 'midasmediafirm.com')
       or (not is_email and length(key) = 10)
  ),
  kept as (
    select * from usable where key not in (select address from touchpoint_excluded_addresses)
  ),
  active as (
    select c.id, c.name from clients c
    where c.status = 'active' and c.name not in ('Midas Media', 'Midas Listings')
  ),
  directory as (
    select a.id as client_id, right(regexp_replace(cc.phone, '\D', '', 'g'), 10) as key
    from active a join client_contacts cc on cc.client_name = a.name
    where length(regexp_replace(coalesce(cc.phone, ''), '\D', '', 'g')) >= 10
    union
    select a.id, right(regexp_replace(p.business_phone, '\D', '', 'g'), 10)
    from active a join client_profiles p on p.client_name = a.name
    where length(regexp_replace(coalesce(p.business_phone, ''), '\D', '', 'g')) >= 10
    union
    select a.id, lower(btrim(e))
    from active a join clients c on c.id = a.id
    cross join lateral unnest(string_to_array(regexp_replace(coalesce(c.client_email, ''), '\s', '', 'g'), ',')) as e
    where e like '%@%'
    union
    select a.id, lower(btrim(cc.email))
    from active a join client_contacts cc on cc.client_name = a.name
    where cc.email like '%@%'
  ),
  hits as (
    select distinct k.id, k.at, k.channel, k.source, d.client_id
    from kept k join directory d on d.key = k.key
  ),
  ins as (
    insert into client_touchpoints (client_id, channel, occurred_at, source, source_ref, written_by)
    select client_id, min(channel), min(at), source, id || ':' || client_id::text, 'n8n'
    from hits
    group by client_id, source, id
    on conflict (source, source_ref) where source_ref is not null do nothing
    returning 1
  )
  select count(*) into v_logged from ins;

  return jsonb_build_object('ok', true, 'events', v_events, 'logged', v_logged);
end
$fn$;

revoke all on function public.log_contact_events(jsonb, text) from public;
grant execute on function public.log_contact_events(jsonb, text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Check after running (shows nothing secret):
--   select source, channel, count(*) from client_touchpoints group by 1, 2 order by 1, 2;
