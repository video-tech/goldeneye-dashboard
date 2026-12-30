-- delegation_intake: the task finder's way in and way out (drafted 2026-12-30, NOT run).
--
-- Plan doc section 5, jobs 1 and 2. Two n8n workflows on Aidan's Mac use these:
--   "Task Feed"   posts new messages (iMessage, WhatsApp VA team, info@ inbox) with log_intake_messages(). Same exclusions as
--                 the message digest are applied on the Mac first (his wife, PANDEN - Pack, muted senders).
--   "Task Finder" every 30 minutes takes intake_bundles(), asks Haiku whether each bundle holds a to-do or a "done" signal,
--                 has Opus write drafts for the ones that do, and files them with file_task_drafts(). Drafts land in task_inbox
--                 as Proposed and wait for the morning list. Nothing is ever assigned or sent from here.
--
-- Safeguards in code, not prompts:
--   * every draft must quote its source word for word, or it is dropped (counted in model_runs);
--   * a sensitive tag (money, refunds, results, Meta, Stripe, contracts) forces Aidan as owner;
--   * the score is computed here from the model's yes/no factors (plan section 6), so it can be tuned without new model runs;
--   * a bundle is filed once per finder version (unique bundle_hash), so a retry makes no second draft;
--   * messages over 12 hours old when filed make "late" drafts that never count as urgent by themselves.
--
-- RUN AFTER touchpoint_email_feed.sql (reuses touchpoint_ingest_secret and the excluded list) and delegation_holding_pen.sql.
-- Re-runnable. Plain ASCII on purpose.

begin;

create or replace function public.delegation_check_ingest_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare v_given text; v_secret text;
begin
  begin
    v_given := coalesce(p_secret, current_setting('request.headers', true)::json ->> 'x-touchpoint-secret');
  exception when others then v_given := p_secret;
  end;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'touchpoint_ingest_secret' limit 1;
  if coalesce(v_secret, '') = '' or coalesce(v_given, '') <> v_secret then
    raise exception 'intake refused: wrong or missing secret' using errcode = '42501';
  end if;
end
$fn$;

-- messages: [{ source, native_id, thread_key, sender, handles: [...], occurred_at, body }]
create or replace function public.log_intake_messages(p_messages jsonb, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare v_n int; v_total int;
begin
  perform delegation_check_ingest_secret(p_secret);
  if p_messages is null or jsonb_typeof(p_messages) <> 'array' then raise exception 'messages must be a list'; end if;
  v_total := jsonb_array_length(p_messages);
  if v_total > 500 then raise exception 'at most 500 messages at a time'; end if;

  with m as (
    select x ->> 'source' as source, x ->> 'native_id' as native_id, x ->> 'thread_key' as thread_key,
           left(x ->> 'sender', 120) as sender, (x ->> 'occurred_at')::timestamptz as occurred_at,
           left(x ->> 'body', 4000) as body, coalesce(x -> 'handles', '[]'::jsonb) as handles
    from jsonb_array_elements(p_messages) x
    where x ->> 'source' in ('imessage','whatsapp','groupme','gmail','ghl','zoom','pocket','loom','manual')
      and coalesce(x ->> 'native_id', '') <> '' and (x ->> 'occurred_at') is not null
  ),
  keys as (
    select m.native_id, m.source,
           case when h like '%@%' then lower(btrim(h)) else right(regexp_replace(h, '\D', '', 'g'), 10) end as key
    from m cross join lateral jsonb_array_elements_text(m.handles) as hh(h)
  ),
  active as (select c.id, c.name from clients c where c.status = 'active' and c.name not in ('Midas Media', 'Midas Listings')),
  directory as (
    select a.id as client_id, right(regexp_replace(cc.phone, '\D', '', 'g'), 10) as key
    from active a join client_contacts cc on cc.client_name = a.name where length(regexp_replace(coalesce(cc.phone, ''), '\D', '', 'g')) >= 10
    union
    select a.id, lower(btrim(cc.email)) from active a join client_contacts cc on cc.client_name = a.name where cc.email like '%@%'
    union
    select a.id, lower(btrim(e)) from active a join clients c on c.id = a.id
    cross join lateral unnest(string_to_array(regexp_replace(coalesce(c.client_email, ''), '\s', '', 'g'), ',')) as e where e like '%@%'
  ),
  matched as (
    select k.source, k.native_id, min(d.client_id::text)::uuid as client_id, count(distinct d.client_id) as n
    from keys k join directory d on d.key = k.key
    where k.key not in (select address from touchpoint_excluded_addresses)
    group by k.source, k.native_id
  ),
  ins as (
    insert into intake_messages (source, native_id, thread_key, client_id, sender, occurred_at, body, body_hash)
    select m.source, m.native_id, m.thread_key, case when mt.n = 1 then mt.client_id end, m.sender, m.occurred_at, m.body, md5(coalesce(m.body, ''))
    from m left join matched mt on mt.source = m.source and mt.native_id = m.native_id
    on conflict (source, native_id) do nothing
    returning source
  )
  select count(*) into v_n from ins;

  update connection_health h set last_success_at = now(), last_error = null, updated_at = now()
   where h.source in (select distinct x ->> 'source' from jsonb_array_elements(p_messages) x);

  return jsonb_build_object('ok', true, 'messages', v_total, 'logged', v_n);
end
$fn$;

-- Unprocessed messages grouped by thread (up to 40 messages each, oldest first), with what the writer needs to dedupe:
-- that client's open drafts and tasks (keys and titles only) and its projects.
create or replace function public.intake_bundles(p_limit int default 20, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare v jsonb;
begin
  perform delegation_check_ingest_secret(p_secret);
  with threads as (
    select source, coalesce(thread_key, native_id) as thread, min(occurred_at) as first_at
    from intake_messages where processed_at is null and not skipped
    group by 1, 2 order by 3 limit greatest(1, least(p_limit, 50))
  ),
  b as (
    select t.source, t.thread,
           (select jsonb_agg(jsonb_build_object('id', i.id, 'at', i.occurred_at, 'sender', i.sender, 'body', i.body) order by i.occurred_at)
              from (select * from intake_messages i where i.processed_at is null and not i.skipped and i.source = t.source
                      and coalesce(i.thread_key, i.native_id) = t.thread order by i.occurred_at limit 40) i) as messages,
           (select (array_agg(i.client_id) filter (where i.client_id is not null))[1] from intake_messages i
             where i.processed_at is null and i.source = t.source and coalesce(i.thread_key, i.native_id) = t.thread) as client_id
    from threads t
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'bundle_key', md5(b.source || ':' || b.thread || ':' || (b.messages -> 0 ->> 'id') || ':' || (b.messages -> -1 ->> 'id')),
           'source', b.source, 'thread', b.thread, 'client_id', b.client_id,
           'client', (select name from clients where id = b.client_id),
           'messages', b.messages,
           'open_items', (select coalesce(jsonb_agg(jsonb_build_object('key', x.k, 'title', x.t)), '[]'::jsonb) from (
                 select ti.task_key k, ti.title t from task_inbox ti
                  where ti.client_id = b.client_id and ti.status in ('Proposed', 'Held', 'Approved') and ti.created_at > now() - interval '30 days'
                 union all
                 select coalesce(tk.task_key, 'G-' || tk.id) k, tk.title t from tasks tk join clients c on c.id = b.client_id
                  where lower(regexp_replace(coalesce(tk.client, ''), '[^a-zA-Z0-9]', '', 'g')) = lower(regexp_replace(c.name, '[^a-zA-Z0-9]', '', 'g'))
                    and tk.archived_at is null and tk.status <> 'Complete' and coalesce(tk.type, '') <> 'Setup step'
                  limit 40) x),
           'projects', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'kind', p.kind, 'phase', p.phase)), '[]'::jsonb)
                        from projects p where p.client_id = b.client_id and p.phase <> 'Done')
         )), '[]'::jsonb)
  into v from b where b.messages is not null;
  return v;
exception when undefined_table then
  raise exception 'run delegation_projects.sql first';
end
$fn$;

-- Score from the writer's yes/no factors (plan section 6). Capped at 100.
create or replace function public.delegation_score(p_factors jsonb, p_due date, p_today date)
returns smallint
language sql
immutable
as $$
  select least(100,
      case when coalesce((p_factors ->> 'money_at_risk')::boolean, false) then 25 else 0 end
    + case when coalesce((p_factors ->> 'client_facing')::boolean, false) then 20 else 0 end
    + case when coalesce((p_factors ->> 'new_revenue')::boolean, false) then 15 else 0 end
    + case when coalesce((p_factors ->> 'blocks_someone')::boolean, false) then 15 else 0 end
    + case when coalesce((p_factors ->> 'promised')::boolean, false) then 10 else 0 end
    + case when p_due is null then 0
           when p_due <= p_today then 20 when p_due = p_today + 1 then 15
           when p_due <= p_today + 3 then 10 when p_due <= p_today + 7 then 5 else 0 end
    + case when coalesce((p_factors ->> 'client_health')::boolean, false) then 10 else 0 end
    + case when coalesce((p_factors ->> 'quick_win')::boolean, false) then 5 else 0 end
  )::smallint
$$;

-- drafts: [{ kind, title, owner, due_on, factors, sensitive_tags, source_quote, merge_into, target_task_key, project_id,
--            proposed_phase, personal }]. Marks the bundle's messages processed whatever happens to the drafts.
create or replace function public.file_task_drafts(p_bundle_key text, p_message_ids bigint[], p_drafts jsonb, p_finder_version text,
                                                   p_model text default null, p_cost numeric default null, p_secret text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_text    text;
  v_client  uuid;
  v_oldest  timestamptz;
  v_today   date := (now() at time zone 'America/Denver')::date;
  d         jsonb;
  v_n       int := 0;
  v_filed   int := 0;
  v_dropped jsonb := '[]'::jsonb;
  v_owner   text;
  v_tags    text[];
  v_due     date;
  v_norm    text;
begin
  perform delegation_check_ingest_secret(p_secret);
  select string_agg(coalesce(body, ''), ' ' order by occurred_at), (array_agg(client_id) filter (where client_id is not null))[1], min(occurred_at)
    into v_text, v_client, v_oldest
  from intake_messages where id = any(p_message_ids);
  v_norm := lower(regexp_replace(coalesce(v_text, ''), '\s+', ' ', 'g'));

  for d in select * from jsonb_array_elements(coalesce(p_drafts, '[]'::jsonb)) loop
    v_n := v_n + 1;
    if coalesce((d ->> 'personal')::boolean, false) then v_dropped := v_dropped || jsonb_build_array('personal'); continue; end if;
    if coalesce(d ->> 'source_quote', '') = ''
       or position(lower(regexp_replace(d ->> 'source_quote', '\s+', ' ', 'g')) in v_norm) = 0 then
      v_dropped := v_dropped || jsonb_build_array('quote not found: ' || left(coalesce(d ->> 'title', ''), 60)); continue;
    end if;
    v_tags := coalesce(array(select jsonb_array_elements_text(coalesce(d -> 'sensitive_tags', '[]'::jsonb))), '{}');
    v_owner := case when cardinality(v_tags) > 0 then 'aidan'
                    when d ->> 'owner' in ('aidan','kj','khaila','tenny','claude','grokbot') then d ->> 'owner' end;
    v_due := case when (d ->> 'due_on') ~ '^\d{4}-\d{2}-\d{2}$' then (d ->> 'due_on')::date end;
    insert into task_inbox (kind, client_id, project_id, title, owner, due_on, score, score_factors, sensitive_tags, source_quote,
                            source_keys, merge_into, target_task_key, proposed_phase, bundle_hash, finder_version, late)
    values (case when d ->> 'kind' in ('task','close','phase') then d ->> 'kind' else 'task' end,
            v_client, nullif(d ->> 'project_id', '')::uuid, left(d ->> 'title', 300), v_owner, v_due,
            case when v_oldest < now() - interval '12 hours' then least(delegation_score(coalesce(d -> 'factors', '{}'::jsonb), v_due, v_today), 74)
                 else delegation_score(coalesce(d -> 'factors', '{}'::jsonb), v_due, v_today) end,
            coalesce(d -> 'factors', '{}'::jsonb), v_tags, left(d ->> 'source_quote', 500),
            array(select 'intake:' || x from unnest(p_message_ids) x), nullif(d ->> 'merge_into', ''), nullif(d ->> 'target_task_key', ''),
            nullif(d ->> 'proposed_phase', ''), p_bundle_key || ':' || v_n, p_finder_version, v_oldest < now() - interval '12 hours')
    on conflict (bundle_hash, finder_version) do nothing;
    if found then v_filed := v_filed + 1; end if;
  end loop;

  update intake_messages set processed_at = now() where id = any(p_message_ids);
  insert into model_runs (job, model, prompt_version, input_ref, output, cost_usd)
  values ('task_finder', coalesce(p_model, 'unknown'), p_finder_version, p_bundle_key,
          jsonb_build_object('drafts', jsonb_array_length(coalesce(p_drafts, '[]'::jsonb)), 'filed', v_filed, 'dropped', v_dropped), p_cost);
  return jsonb_build_object('filed', v_filed, 'dropped', v_dropped);
end
$fn$;

create or replace function public.skip_intake_bundle(p_message_ids bigint[], p_secret text default null)
returns int
language plpgsql
security definer
set search_path = public
as $fn$
declare v int;
begin
  perform delegation_check_ingest_secret(p_secret);
  update intake_messages set processed_at = now(), skipped = true where id = any(p_message_ids) and processed_at is null;
  get diagnostics v = row_count;
  return v;
end
$fn$;

revoke all on function public.delegation_check_ingest_secret(text) from public, anon, authenticated;
revoke all on function public.log_intake_messages(jsonb, text) from public;
revoke all on function public.intake_bundles(int, text) from public;
revoke all on function public.file_task_drafts(text, bigint[], jsonb, text, text, numeric, text) from public;
revoke all on function public.skip_intake_bundle(bigint[], text) from public;
grant execute on function public.log_intake_messages(jsonb, text) to anon, authenticated;
grant execute on function public.intake_bundles(int, text) to anon, authenticated;
grant execute on function public.file_task_drafts(text, bigint[], jsonb, text, text, numeric, text) to anon, authenticated;
grant execute on function public.skip_intake_bundle(bigint[], text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';
