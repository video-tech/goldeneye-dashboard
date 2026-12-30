-- delegation_morning_list: the 6:45 morning list, reply handling and the shadow copy (drafted 2026-12-30, NOT run).
--
-- Plan doc sections 5 (jobs 3 and 4), 6 and 7. The Task Desk number (385) 521-8015 texts Aidan this list each morning; his
-- one-line reply is parsed in n8n (delegation/reply_parser.js) and applied here. Nothing in this file texts anyone: n8n sends
-- the list and the confirmation, through GHL, to Aidan only, and only once Aidan switches the workflow on (after the Task Desk
-- number's A2P registration is approved).
--
-- WHAT IT ADDS:
--   morning_lists               one row per day: the numbered items exactly as texted, so "3 yes" always means the task that
--                               was item 3 on that day's list.
--   build_morning_list(date)    makes (or returns) that day's list. The first build of a day also: holds drafts under 30 that
--                               aren't client-facing (they show on Fridays), adds a skip to anything left unanswered on the last
--                               list and holds it after 3 skips. Order: red client-contact alerts (A), then drafts by score
--                               (numbered, at most 12, the rest counted on one line), then closes (C), phase changes (P),
--                               escalations (E) and the client updates line (U).
--   apply_morning_reply(date, actions, raw, channel)
--                               applies parsed actions to that day's items and logs each one in task_decisions with the row as it
--                               was, so "undo" can put it back within 30 minutes. Returns what changed.
--   task_desk_list(secret) / task_desk_reply(secret, raw, parsed)
--                               the two calls n8n makes. Their own secret, task_desk_secret, made here in Vault.
--   copy_approved_to_goldeneye()  shadow mode: copies approved tasks into tasks (client_visible false, status Not Started, the
--                               T- key in task_key and notes). Not scheduled; turned on later with a pg_cron job.
--
-- RUN AFTER delegation_holding_pen.sql, delegation_projects.sql and ops_alerts.sql.
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

create table if not exists public.morning_lists (
  list_date  date primary key,
  items      jsonb not null default '[]'::jsonb,  -- [{label, kind, task_key, client, line, alert}]
  body       text not null default '',
  created_at timestamptz not null default now(),
  sent_at    timestamptz,
  answered   text[] not null default '{}'
);
alter table public.morning_lists enable row level security;
drop policy if exists "Admins manage morning_lists" on public.morning_lists;
create policy "Admins manage morning_lists" on public.morning_lists
  for all to authenticated using (public.current_user_is_admin()) with check (public.current_user_is_admin());
revoke all on public.morning_lists from anon;

alter table public.task_decisions add column if not exists reply_id uuid;
alter table public.task_decisions add column if not exists before_row jsonb;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'task_desk_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
                                'task_desk_secret', 'n8n Task Desk workflows send this as x-task-desk-secret');
  end if;
end $$;

-- Admins in the app; n8n (anon, behind the secret), the SQL Editor and the service role have no 'authenticated' JWT role.
create or replace function public.delegation_require_admin()
returns void
language plpgsql
stable
security definer
set search_path = public
as $fn$
begin
  if coalesce(current_setting('request.jwt.claims', true), '') <> ''
     and coalesce((current_setting('request.jwt.claims', true)::jsonb ->> 'role'), '') = 'authenticated'
     and not public.current_user_is_admin() then
    raise exception 'the morning list is for admins' using errcode = '42501';
  end if;
end
$fn$;

-- The next Friday on or after a day.
create or replace function public.delegation_next_friday(p_day date)
returns date language sql immutable as $$ select p_day + ((5 - extract(dow from p_day)::int + 7) % 7) $$;

create or replace function public.delegation_owner_label(p_owner text)
returns text language sql immutable as $$
  select case p_owner when 'aidan' then 'You' when 'kj' then 'KJ' when 'khaila' then 'Khaila' when 'tenny' then 'Tenny'
                      when 'claude' then 'Claude' when 'grokbot' then 'Grokbot' else 'No owner' end $$;

create or replace function public.build_morning_list(p_date date default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_date   date := coalesce(p_date, (now() at time zone 'America/Denver')::date);
  v_prev   record;
  v_items  jsonb := '[]'::jsonb;
  v_lines  text[] := '{}';
  v_n      int := 0;
  v_more   int := 0;
  v_fri    boolean := extract(dow from coalesce(p_date, (now() at time zone 'America/Denver')::date)) = 5;
  r        record;
  v_kind   text;
  v_k      int;
  v_existing record;
begin
  perform delegation_require_admin();
  select * into v_existing from morning_lists where list_date = v_date;
  if found and v_existing.sent_at is not null then
    return jsonb_build_object('date', v_date, 'items', v_existing.items, 'body', v_existing.body, 'already_sent', true);
  end if;

  if not found then
    -- Skips: anything still Proposed from the last list it appeared on gets a skip; 3 skips holds it for Friday.
    select * into v_prev from morning_lists where list_date < v_date order by list_date desc limit 1;
    if found then
      update task_inbox t
         set skip_count = t.skip_count + 1,
             status = case when t.skip_count + 1 >= 3 then 'Held' else t.status end,
             held_until = case when t.skip_count + 1 >= 3 then delegation_next_friday(v_date) else t.held_until end
       where t.status = 'Proposed'
         and t.task_key in (select i ->> 'task_key' from jsonb_array_elements(v_prev.items) i where i ->> 'task_key' is not null);
    end if;
    -- Auto-hold: under 30 and not client-facing waits for Friday.
    update task_inbox t
       set status = 'Held', held_until = delegation_next_friday(v_date)
     where t.status = 'Proposed' and t.kind = 'task' and coalesce(t.score, 0) < 30
       and coalesce((t.score_factors ->> 'client_facing')::boolean, false) = false;
  end if;

  -- A: red client-contact alerts (a new client's missed email or text window), not tied to a draft.
  v_k := 0;
  begin
    for r in select a.client_name, a.what, a.what_to_do from ops_alerts(now()) a
             where a.severity = 'red' and a.area = 'Client contact' and a.what not like '%provisional%'
             order by a.client_name loop
      v_k := v_k + 1;
      v_items := v_items || jsonb_build_array(jsonb_build_object('label', 'A' || v_k, 'kind', 'alert', 'task_key', null,
                   'client', r.client_name, 'line', format('A%s %s: %s. %s', v_k, r.client_name, r.what, r.what_to_do), 'alert', r.what));
    end loop;
  exception when undefined_function then null;
  end;

  -- Numbered drafts: Proposed, or Held and due back today (on Fridays, every Held item with no date too).
  for r in select t.*, coalesce(c.name, t.client_label, 'Midas') as cname
           from task_inbox t left join clients c on c.id = t.client_id
           where t.kind = 'task'
             and (t.status = 'Proposed'
                  or (t.status = 'Held' and (t.held_until <= v_date or (v_fri and t.held_until is null))))
           order by coalesce(t.score, 0) desc, t.created_at loop
    if v_n >= 12 then v_more := v_more + 1; continue; end if;
    v_n := v_n + 1;
    v_items := v_items || jsonb_build_array(jsonb_build_object('label', v_n::text, 'kind', 'task', 'task_key', r.task_key,
      'client', r.cname,
      'line', format('%s %s%s: %s. %s%s [%s]%s', v_n,
                     case when cardinality(r.sensitive_tags) > 0 then '$ ' else '' end, r.cname, r.title,
                     delegation_owner_label(r.owner),
                     case when r.due_on is not null then ', ' || to_char(r.due_on, 'Dy') else '' end,
                     coalesce(r.score, 0),
                     case when r.merge_into is not null then format(' Looks like %s. Same?', r.merge_into) else '' end)));
  end loop;

  -- C, P, E: closes, phase changes, escalations.
  foreach v_kind in array array['close', 'phase', 'escalation'] loop
    v_k := 0;
    for r in select t.*, coalesce(c.name, t.client_label, 'Midas') as cname
             from task_inbox t left join clients c on c.id = t.client_id
             where t.kind = v_kind and t.status = 'Proposed' order by t.created_at loop
      v_k := v_k + 1;
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'label', (case v_kind when 'close' then 'C' when 'phase' then 'P' else 'E' end) || v_k,
        'kind', v_kind, 'task_key', r.task_key, 'client', r.cname,
        'line', format('%s%s %s: %s', case v_kind when 'close' then 'C' when 'phase' then 'P' else 'E' end, v_k, r.cname, r.title)));
    end loop;
  end loop;

  -- U: client update drafts waiting for a yes (client_update_drafts, from the client update drafter, when it exists).
  begin
    execute 'select count(*) from client_update_drafts where status = ''draft''' into v_k;
    if v_k > 0 then
      v_items := v_items || jsonb_build_array(jsonb_build_object('label', 'U', 'kind', 'updates', 'task_key', null, 'client', null,
                   'line', format('U: %s client update%s ready in Gmail drafts', v_k, case when v_k = 1 then ' is' else 's are' end)));
    end if;
  exception when undefined_table then null;
  end;

  select coalesce(array_agg(i ->> 'line' order by ord), '{}') into v_lines
  from jsonb_array_elements(v_items) with ordinality as x(i, ord);
  if v_more > 0 then v_lines := v_lines || format('+%s more, reply MORE to see', v_more); end if;

  insert into morning_lists (list_date, items, body)
  values (v_date, v_items,
          case when cardinality(v_lines) = 0 then 'Nothing waiting on you this morning.'
               else to_char(v_date, 'Dy Mon DD') || E'\n' || array_to_string(v_lines, E'\n')
                    || E'\nReply like: 1 yes, 2 kj fri, 3 no' end)
  on conflict (list_date) do update set items = excluded.items, body = excluded.body, created_at = now();

  return (select jsonb_build_object('date', list_date, 'items', items, 'body', body, 'already_sent', false)
          from morning_lists where list_date = v_date);
end
$fn$;

create or replace function public.apply_morning_reply(p_date date, p_actions jsonb, p_raw text, p_channel text default 'sms')
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_list   record;
  v_reply  uuid := gen_random_uuid();
  a        jsonb;
  v_item   jsonb;
  v_key    text;
  v_before jsonb;
  v_done   jsonb := '[]'::jsonb;
  v_skip   jsonb := '[]'::jsonb;
  v_action text;
  v_owner  text;
  v_target text;
  v_new    text;
begin
  perform delegation_require_admin();
  select * into v_list from morning_lists where list_date = p_date;
  if not found then raise exception 'no morning list for %', p_date; end if;

  for a in select * from jsonb_array_elements(coalesce(p_actions, '[]'::jsonb)) loop
    v_action := a ->> 'action';
    select i into v_item from jsonb_array_elements(v_list.items) i where i ->> 'label' = upper(a ->> 'label') limit 1;
    if v_item is null then v_skip := v_skip || jsonb_build_array(a ->> 'label'); continue; end if;
    v_key := v_item ->> 'task_key';

    -- A items: "A1 yes" turns the alert into an approved task for Aidan.
    if v_item ->> 'kind' = 'alert' then
      if v_action = 'approve' then
        insert into task_inbox (kind, status, client_id, title, owner, due_on, score, decided_at, decided_via, source_quote)
        select 'task', 'Approved', c.id, v_item ->> 'alert', 'aidan', p_date, 90, now(), p_channel, null
        from clients c where c.name = v_item ->> 'client' limit 1
        returning task_key into v_new;
        insert into task_decisions (task_key, list_date, item_label, raw_reply, parsed, action, channel, reply_id)
        values (v_new, p_date, v_item ->> 'label', p_raw, a, 'approve', p_channel, v_reply);
        v_done := v_done || jsonb_build_array(v_item ->> 'label');
      else
        v_skip := v_skip || jsonb_build_array(v_item ->> 'label');
      end if;
      continue;
    end if;
    if v_item ->> 'kind' = 'updates' then
      if v_action = 'send_updates' then
        begin   -- client_updates.sql adds approve_client_updates(); before it runs, the decision is only logged
          execute 'select approve_client_updates($1)'
            using coalesce(array(select jsonb_array_elements_text(coalesce(a -> 'except', '[]'::jsonb))), '{}'::text[]);
        exception when undefined_function then null;
        end;
      end if;
      insert into task_decisions (task_key, list_date, item_label, raw_reply, parsed, action, channel, reply_id)
      values (null, p_date, 'U', p_raw, a, case when v_action = 'send_updates' then 'send_updates' else 'reject' end, p_channel, v_reply);
      v_done := v_done || jsonb_build_array('U');
      continue;
    end if;
    if v_key is null then v_skip := v_skip || jsonb_build_array(a ->> 'label'); continue; end if;

    select to_jsonb(t) into v_before from task_inbox t where t.task_key = v_key;
    v_owner := a ->> 'owner';
    v_target := null;
    if a ? 'merge_with' then
      select i ->> 'task_key' into v_target from jsonb_array_elements(v_list.items) i where i ->> 'label' = a ->> 'merge_with';
    end if;

    update task_inbox t set
      status = case v_action
                 when 'approve' then 'Approved' when 'edit' then 'Approved' when 'keep' then 'Approved'
                 when 'close' then 'Approved' when 'phase' then 'Approved' when 'nudge' then 'Approved' when 'reassign' then 'Approved'
                 when 'reject' then 'Rejected' when 'hold' then 'Held' when 'merge' then 'Merged' else t.status end,
      owner = case when v_owner is not null and (cardinality(t.sensitive_tags) = 0 or v_owner = 'aidan') then v_owner else t.owner end,
      title = case when v_action = 'edit' then a ->> 'title' else t.title end,
      due_on = coalesce((a ->> 'due')::date, t.due_on),
      held_until = case when v_action = 'hold' then (a ->> 'hold_until')::date else t.held_until end,
      score = case when (a ->> 'bump')::boolean then 100 when (a ->> 'lower')::boolean then least(coalesce(t.score, 0), 20) else t.score end,
      merge_into = case when v_action = 'merge' then coalesce(v_target, t.merge_into) when v_action = 'keep' then null else t.merge_into end,
      decided_at = case when v_action in ('hold') then t.decided_at else now() end,
      decided_via = p_channel
    where t.task_key = v_key;

    insert into task_decisions (task_key, list_date, item_label, raw_reply, parsed, action, channel, reply_id, before_row)
    values (v_key, p_date, v_item ->> 'label', p_raw, a,
            case when v_action in ('approve','reject','hold','edit','merge','keep','close','phase','nudge','reassign') then v_action else 'approve' end,
            p_channel, v_reply, v_before);
    v_done := v_done || jsonb_build_array(v_item ->> 'label');
  end loop;

  update morning_lists set answered = (select array(select distinct x from unnest(answered || array(select jsonb_array_elements_text(v_done))) x))
  where list_date = p_date;

  return jsonb_build_object('reply_id', v_reply, 'applied', v_done, 'not_on_list', v_skip);
end
$fn$;

-- Undo: puts back every row the last reply (or one item of it) changed, within 30 minutes.
create or replace function public.undo_morning_reply(p_date date, p_label text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_reply uuid;
  d       record;
  v_n     int := 0;
begin
  perform delegation_require_admin();
  select reply_id into v_reply from task_decisions
   where list_date = p_date and created_at > now() - interval '30 minutes' and reply_id is not null
     and (p_label is null or item_label = upper(p_label))
   order by created_at desc limit 1;
  if v_reply is null then return jsonb_build_object('undone', 0, 'reason', 'nothing to undo in the last 30 minutes'); end if;
  for d in select * from task_decisions where reply_id = v_reply and (p_label is null or item_label = upper(p_label)) loop
    if d.before_row is not null then
      update task_inbox t set
        status = d.before_row ->> 'status', owner = d.before_row ->> 'owner', title = d.before_row ->> 'title',
        due_on = (d.before_row ->> 'due_on')::date, held_until = (d.before_row ->> 'held_until')::date,
        score = (d.before_row ->> 'score')::smallint, merge_into = d.before_row ->> 'merge_into',
        decided_at = (d.before_row ->> 'decided_at')::timestamptz, decided_via = d.before_row ->> 'decided_via'
      where t.task_key = d.task_key;
    elsif d.item_label like 'A%' and d.task_key is not null then
      update task_inbox set status = 'Rejected' where task_key = d.task_key;
    end if;
    insert into task_decisions (task_key, list_date, item_label, raw_reply, parsed, action, channel, reply_id)
    values (d.task_key, p_date, d.item_label, 'undo', jsonb_build_object('undid', d.id), 'undo', d.channel, null);
    v_n := v_n + 1;
  end loop;
  update morning_lists set answered = array(select x from unnest(answered) x
                                            where x not in (select item_label from task_decisions where reply_id = v_reply
                                                            and (p_label is null or item_label = upper(p_label))))
  where list_date = p_date;
  return jsonb_build_object('undone', v_n);
end
$fn$;

-- n8n's two calls, behind their own secret.
create or replace function public.task_desk_check_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare v_given text; v_secret text;
begin
  begin
    v_given := coalesce(p_secret, current_setting('request.headers', true)::json ->> 'x-task-desk-secret');
  exception when others then v_given := p_secret;
  end;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'task_desk_secret' limit 1;
  if coalesce(v_secret, '') = '' or coalesce(v_given, '') <> v_secret then
    raise exception 'task desk refused: wrong or missing secret' using errcode = '42501';
  end if;
end
$fn$;

create or replace function public.task_desk_list(p_secret text default null, p_mark_sent boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare v jsonb; v_date date := (now() at time zone 'America/Denver')::date;
begin
  perform task_desk_check_secret(p_secret);
  v := build_morning_list(v_date);
  if p_mark_sent and not coalesce((v ->> 'already_sent')::boolean, false) then
    update morning_lists set sent_at = now() where list_date = v_date;
  end if;
  return v;
end
$fn$;

-- The most recent list that was sent, for the reply parser (labels, and which were already answered). Builds nothing.
create or replace function public.task_desk_current(p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
begin
  perform task_desk_check_secret(p_secret);
  return coalesce((select jsonb_build_object('date', list_date, 'labels', (select coalesce(jsonb_agg(i -> 'label'), '[]'::jsonb) from jsonb_array_elements(items) i),
                                             'answered', to_jsonb(answered))
                   from morning_lists where sent_at is not null order by list_date desc limit 1),
                  jsonb_build_object('date', null, 'labels', '[]'::jsonb, 'answered', '[]'::jsonb));
end
$fn$;

-- p_parsed is the parser's output: {actions, unclear, undo, missed, why, source}. The reply is matched to the most recent
-- list that was sent, so a late answer to yesterday's list applies to yesterday's items.
create or replace function public.task_desk_reply(p_raw text, p_parsed jsonb, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_date  date;
  v_res   jsonb := '{}'::jsonb;
  v_m     text;
begin
  perform task_desk_check_secret(p_secret);
  select list_date into v_date from morning_lists where sent_at is not null order by list_date desc limit 1;
  if v_date is null then raise exception 'no morning list has been sent yet'; end if;

  if coalesce(p_parsed ->> 'undo', '') <> '' then
    v_res := v_res || jsonb_build_object('undo', undo_morning_reply(v_date, nullif(p_parsed ->> 'undo', 'last')));
  end if;
  if jsonb_array_length(coalesce(p_parsed -> 'actions', '[]'::jsonb)) > 0 then
    v_res := v_res || jsonb_build_object('applied', apply_morning_reply(v_date, p_parsed -> 'actions', p_raw, 'sms'));
  end if;
  for v_m in select jsonb_array_elements_text(coalesce(p_parsed -> 'missed', '[]'::jsonb)) loop
    insert into task_inbox (kind, status, title, owner, score, source_quote, finder_version)
    values ('task', 'Proposed', v_m, 'aidan', 60, v_m, 'missed-reply');
    insert into task_decisions (list_date, raw_reply, parsed, action, channel) values (v_date, p_raw, jsonb_build_object('missed', v_m), 'missed', 'sms');
  end loop;
  for v_m in select jsonb_array_elements_text(coalesce(p_parsed -> 'why', '[]'::jsonb)) loop
    insert into corrections (kind, why) values ('task', v_m);
  end loop;
  return v_res || jsonb_build_object('list_date', v_date,
    'items', (select items from morning_lists where list_date = v_date),
    'sources', (select coalesce(jsonb_agg(jsonb_build_object('label', l, 'quote', t.source_quote)), '[]'::jsonb)
                from jsonb_array_elements_text(coalesce(p_parsed -> 'source', '[]'::jsonb)) l
                join morning_lists m on m.list_date = v_date
                join jsonb_array_elements(m.items) i on i ->> 'label' = l
                join task_inbox t on t.task_key = i ->> 'task_key'));
end
$fn$;

-- Shadow mode: approved drafts get a copy in Golden Eye's tasks, never visible to clients.
create or replace function public.copy_approved_to_goldeneye()
returns int
language plpgsql
security definer
set search_path = public
as $fn$
declare v_n int;
begin
  with src as (
    select t.*, c.name as cname, c.current_stage as cstage
    from task_inbox t left join clients c on c.id = t.client_id
    where t.status = 'Approved' and t.kind = 'task' and t.goldeneye_task_id is null
  ),
  ins as (
    insert into tasks (title, client, stage, status, assignee, type, due, notes, client_visible, task_key, project_id, owner, executor,
                       approved_at, approved_via, score, score_factors)
    select s.title, coalesce(s.cname, 'Midas Media'), s.cstage, 'Not Started',
           case s.owner when 'aidan' then 'Aidan' when 'kj' then 'KJ' when 'khaila' then 'Khaila' when 'tenny' then 'Tenny'
                        when 'claude' then 'Aidan' when 'grokbot' then 'Aidan' else null end,
           'One-off', s.due_on, '[' || s.task_key || ']', false, s.task_key, s.project_id, s.owner,
           case when s.owner in ('claude', 'grokbot') then s.owner else s.executor end,
           s.decided_at, s.decided_via, coalesce(s.score, 50), s.score_factors
    from src s
    on conflict (task_key) where task_key is not null do nothing
    returning id, task_key
  ),
  upd as (
    update task_inbox t set goldeneye_task_id = ins.id from ins where t.task_key = ins.task_key returning 1
  )
  select count(*) into v_n from upd;
  return v_n;
end
$fn$;

revoke all on function public.build_morning_list(date) from public, anon;
revoke all on function public.apply_morning_reply(date, jsonb, text, text) from public, anon;
revoke all on function public.undo_morning_reply(date, text) from public, anon;
revoke all on function public.copy_approved_to_goldeneye() from public, anon, authenticated;
revoke all on function public.task_desk_check_secret(text) from public, anon, authenticated;
revoke all on function public.delegation_require_admin() from public, anon;
grant execute on function public.delegation_require_admin() to authenticated;
grant execute on function public.build_morning_list(date) to authenticated;
grant execute on function public.apply_morning_reply(date, jsonb, text, text) to authenticated;
grant execute on function public.undo_morning_reply(date, text) to authenticated;
revoke all on function public.task_desk_list(text, boolean) from public;
revoke all on function public.task_desk_reply(text, jsonb, text) from public;
grant execute on function public.task_desk_list(text, boolean) to anon, authenticated;
grant execute on function public.task_desk_reply(text, jsonb, text) to anon, authenticated;
revoke all on function public.task_desk_current(text) from public;
grant execute on function public.task_desk_current(text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Look at today's list without sending anything:
--   select build_morning_list() ->> 'body';
