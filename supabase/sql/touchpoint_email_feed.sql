-- touchpoint_email_feed: logs every email info@ sends a client into client_touchpoints (drafted 2026-12-30, NOT run).
--
-- WHY: client_cadence_status() reads client_touchpoints, and nothing fills it yet, so every new client reads as a red alert.
-- This is the first feed: an n8n workflow on Aidan's Mac ("Client Contact Log: sent email") reads info@'s sent mail and posts
-- each message's id, time and recipients here. The matching to a client happens in this function, against Golden Eye's own
-- client list, so n8n carries no copy of who the clients are.
--
-- WHAT IT ADDS:
--   touchpoint_excluded_addresses   addresses that never count as client contact (seeded: Dan's alpha@, a Midas partner).
--   log_sent_emails(messages, secret)  matches recipients to active clients and inserts one email touchpoint per client per
--                                      message. Re-sending the same message logs nothing new (source_ref = message id : client id).
--   Vault secret touchpoint_ingest_secret, created here if missing. n8n sends it as the x-touchpoint-secret header.
--
-- HOW A RECIPIENT MATCHES A CLIENT (active clients only, Midas Media and Midas Listings left out):
--   1. the exact address is in clients.client_email or that client's client_contacts.email, or
--   2. the address is at a company domain one of those addresses uses (pandenconstruction.com), never a free one (gmail.com).
--   Our own @midasmediafirm.com addresses and the excluded list never match. One message to two clients logs one row for each.
--
-- SENDS NOTHING. Running it changes no existing table and no screen. The workflow stays off until Aidan turns it on.
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create table if not exists public.touchpoint_excluded_addresses (
  address    text primary key check (address = lower(btrim(address))),
  reason     text,
  created_at timestamptz not null default now()
);
alter table public.touchpoint_excluded_addresses enable row level security;
drop policy if exists "Admins manage excluded addresses" on public.touchpoint_excluded_addresses;
create policy "Admins manage excluded addresses" on public.touchpoint_excluded_addresses
  for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin());
revoke all on public.touchpoint_excluded_addresses from anon;

insert into public.touchpoint_excluded_addresses (address, reason)
values ('alpha@pandenconstruction.com', 'Dan Paniagua, Midas partner (the message digest treats him as internal too)')
on conflict (address) do nothing;

-- The shared secret n8n sends. Generated in the database, never in the repo.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'touchpoint_ingest_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
                                'touchpoint_ingest_secret', 'n8n client contact feeds send this as x-touchpoint-secret');
  end if;
end $$;

create or replace function public.log_sent_emails(p_messages jsonb, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_given    text;
  v_secret   text;
  v_logged   int := 0;
  v_messages int;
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
  if p_messages is null or jsonb_typeof(p_messages) <> 'array' then
    raise exception 'messages must be a list';
  end if;
  v_messages := jsonb_array_length(p_messages);
  if v_messages > 500 then
    raise exception 'at most 500 messages at a time';
  end if;

  with msgs as (
    select m ->> 'id' as id,
           (m ->> 'sent_at')::timestamptz as sent_at,
           lower(btrim(r.addr)) as addr
    from jsonb_array_elements(p_messages) m
    cross join lateral jsonb_array_elements_text(coalesce(m -> 'to', '[]'::jsonb) || coalesce(m -> 'cc', '[]'::jsonb)) as r(addr)
    where coalesce(m ->> 'id', '') <> ''
      and (m ->> 'sent_at') is not null
  ),
  clean as (
    select id, sent_at, addr, split_part(addr, '@', 2) as dom
    from msgs
    where sent_at <= now() + interval '5 minutes'
      and addr like '%_@_%.__%'
      and split_part(addr, '@', 2) <> 'midasmediafirm.com'
      and addr not in (select address from touchpoint_excluded_addresses)
  ),
  active as (
    select c.id, c.name from clients c
    where c.status = 'active' and c.name not in ('Midas Media', 'Midas Listings')
  ),
  directory as (
    select a.id as client_id, lower(btrim(e)) as addr
    from active a join clients c on c.id = a.id
    cross join lateral unnest(string_to_array(regexp_replace(coalesce(c.client_email, ''), '\s', '', 'g'), ',')) as e
    where e like '%@%'
    union
    select a.id, lower(btrim(cc.email))
    from active a join client_contacts cc on cc.client_name = a.name
    where cc.email like '%@%'
  ),
  domains as (
    select distinct client_id, split_part(addr, '@', 2) as dom
    from directory
    where split_part(addr, '@', 2) not in ('gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
                                           'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'comcast.net', 'proton.me',
                                           'protonmail.com', 'midasmediafirm.com')
  ),
  hits as (
    select distinct k.id, k.sent_at, d.client_id
    from clean k join directory d on d.addr = k.addr
    union
    select distinct k.id, k.sent_at, o.client_id
    from clean k join domains o on o.dom = k.dom
  ),
  ins as (
    insert into client_touchpoints (client_id, channel, occurred_at, source, source_ref, written_by)
    select client_id, 'email', min(sent_at), 'gmail', id || ':' || client_id::text, 'n8n'
    from hits
    group by client_id, id
    on conflict (source, source_ref) where source_ref is not null do nothing
    returning 1
  )
  select count(*) into v_logged from ins;

  return jsonb_build_object('ok', true, 'messages', v_messages, 'logged', v_logged);
end
$fn$;

revoke all on function public.log_sent_emails(jsonb, text) from public;
grant execute on function public.log_sent_emails(jsonb, text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Check after running (shows nothing secret):
--   select count(*) from client_touchpoints where source = 'gmail';
-- The secret, to paste into the n8n credential once (admins only, in the SQL Editor):
--   select decrypted_secret from vault.decrypted_secrets where name = 'touchpoint_ingest_secret';
