-- client_log: an append-only activity log for every client (built 2026-12-28).
--
-- What it's for: Claude, the Grokbots (Phylax collects, Omnia briefs) and the team record what happened with a client,
-- what was promised and what we're waiting on, so unfinished items get followed up and new work has context.
-- Nothing is ever edited or deleted: a wrong entry gets a "correction" entry, a finished one gets a "closed" entry,
-- and both point back to the original. client_log_open lists everything still open.
--
-- Who sees it: any signed-in @midasmediafirm.com account (KJ, Khaila, bots@ later) and Golden Eye admins can read
-- and add. Client portal accounts and the PANDEN investor account see nothing.
--
-- Renames: client_name is the client's current name. rename_client() (supabase/sql/rename_client.sql) moves it to
-- a new name and adds a "Renamed from" entry. The lock below allows exactly that change and nothing else: an update
-- may change client_name only, and only to the name the client row already has.
--
-- Run in the SQL Editor, then re-run supabase/sql/rename_client.sql. Re-runnable. Plain ASCII on purpose (see the
-- A2P task note in CLAUDE.md about clipboard copies). Changes no existing table.
-- Side effect: a client with log entries can't be hard-deleted (the foreign key). Archive them instead.

begin;

-- 1. The table
create table if not exists public.client_log (
  id               bigint generated always as identity primary key,
  created_at       timestamptz not null default now(),
  client_id        uuid not null references public.clients(id),
  client_name      text not null,
  entry_type       text not null check (entry_type in
                   ('promise','request','waiting_on_client','decision',
                    'update','fyi','closed','correction')),
  summary          text not null check (length(summary) between 3 and 300),
  details          text check (details is null or length(details) <= 2000),
  source           text not null check (source in
                   ('pocket','email','text','zoom','loom','ghl','meta','manual','goldeneye')),
  source_ref       text,                      -- recording id, thread link, etc.
  task_id          bigint,                    -- plain reference to tasks.id, so deleting a task never fails
  owner            text,                      -- Aidan, KJ, Khaila, or a bot
  follow_up_date   date,
  closes_entry_id  bigint references public.client_log(id),
  written_by       text not null,             -- 'claude', 'grokbot:<name>', 'aidan', 'kj', 'khaila', or an email
  constraint closes_only_on_close_or_correction
    check (closes_entry_id is null or entry_type in ('closed','correction')),
  constraint close_and_correction_need_target
    check (entry_type not in ('closed','correction') or closes_entry_id is not null)
);

create index if not exists client_log_client_created_idx on public.client_log (client_id, created_at desc);
create index if not exists client_log_closes_idx on public.client_log (closes_entry_id) where closes_entry_id is not null;
create index if not exists client_log_follow_up_idx on public.client_log (follow_up_date) where follow_up_date is not null;

comment on table public.client_log is
  'Append-only client activity log. Never edit or delete: add a correction or closed entry that points to the original. '
  'client_name follows renames (rename_client); nothing else about an entry can change.';

-- 2. The lock: no edits, deletes or wipes, for anyone (admins and the database owner included).
--    The one exception is a rename: an update that changes client_name alone, to the name its client row already has.
create or replace function public.client_log_block_changes() returns trigger
language plpgsql
set search_path = public
as $fn$
begin
  if tg_op = 'UPDATE' then
    if new.client_name is distinct from old.client_name
       and (to_jsonb(new) - 'client_name') = (to_jsonb(old) - 'client_name') then
      if exists (select 1 from public.clients c where c.id = new.client_id and c.name = new.client_name) then
        return new;
      end if;
    end if;
  end if;
  raise exception 'client_log is append-only. Add a new entry instead (type correction or closed).';
end $fn$;

drop trigger if exists client_log_no_update_delete on public.client_log;
create trigger client_log_no_update_delete
before update or delete on public.client_log
for each row execute function public.client_log_block_changes();

drop trigger if exists client_log_no_truncate on public.client_log;
create trigger client_log_no_truncate
before truncate on public.client_log
for each statement execute function public.client_log_block_changes();

-- 3. Access: any signed-in @midasmediafirm.com account (or a Golden Eye admin) can read and add.
alter table public.client_log enable row level security;

drop policy if exists "Midas team reads client log" on public.client_log;
create policy "Midas team reads client log" on public.client_log
  for select to authenticated
  using (public.current_user_is_admin() or lower(coalesce(auth.email(), '')) like '%@midasmediafirm.com');

drop policy if exists "Midas team adds log entries" on public.client_log;
create policy "Midas team adds log entries" on public.client_log
  for insert to authenticated
  with check (public.current_user_is_admin() or lower(coalesce(auth.email(), '')) like '%@midasmediafirm.com');

-- No update or delete policies on purpose. Row security doesn't cover wiping the table, and Supabase grants every
-- right on a new table by default, so take those away directly too.
revoke all on public.client_log from anon;
revoke update, delete, truncate on public.client_log from authenticated;
grant select, insert on public.client_log to authenticated;

-- 4. Open items: promises, requests and waiting-on-client entries with no closing entry.
--    security_invoker makes the view obey the access rules above (by default a view shows every row to anyone).
create or replace view public.client_log_open with (security_invoker = true) as
select l.*
from public.client_log l
where l.entry_type in ('promise','request','waiting_on_client')
  and not exists (select 1 from public.client_log c where c.closes_entry_id = l.id);

revoke all on public.client_log_open from anon;
grant select on public.client_log_open to authenticated;

commit;

notify pgrst, 'reload schema';
