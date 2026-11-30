-- Two Golden Eye clients sharing one Meta ad account, split by campaign (2026-11-30).
--
-- The daily pull (Make) is account level, so Midas Media and Midas Listings, two campaigns in the backup account, both showed
-- the account's total. Everything matches numbers to a client by ad account id, so the split is made here, once, and every
-- screen, report, audit and chat reads it unchanged:
--   * campaign_splits: campaigns in source_account whose name contains name_contains belong to client_name.
--   * client_name's ad account is a made-up id (split_account): Meta and Make never see it. Its business id is empty, so Make
--     and the pull check skip it, and meta-sync skips it (loadAccounts).
--   * meta-sync's rows for source_account are labelled per campaign as they are written (triggers).
--   * apply_campaign_splits() writes daily_reports from them: the split client's rows, and the source client's rows with the
--     split campaigns taken out. Make's insert of a row that already exists is ignored, and a day meta-sync hasn't loaded
--     keeps Make's total until it has.
-- Leads are Meta's own count for these two clients. Reach is summed over ads, so it runs a little high (frequency a little low).
--
-- Safe to re-run. Then re-run supabase/sql/rename_client.sql and deploy meta-sync.

begin;

create table if not exists public.campaign_splits (
    client_name    text primary key,
    split_account  text not null unique check (split_account ~ '^[0-9]+$'),
    source_client  text not null,
    source_account text not null check (source_account ~ '^[0-9]+$'),
    name_contains  text not null check (btrim(name_contains) <> '')
);
alter table public.campaign_splits enable row level security;
drop policy if exists "Admins read campaign splits" on public.campaign_splits;
create policy "Admins read campaign splits" on public.campaign_splits for select using (current_user_is_admin());

-- Which client a campaign in this account belongs to; null when the account isn't split
create or replace function public.campaign_split_owner(p_account text, p_campaign text)
returns text language sql stable security definer set search_path = public as $$
    select coalesce(
        (select s.client_name from campaign_splits s
          where s.source_account = regexp_replace(coalesce(p_account, ''), '\D', '', 'g')
            and position(lower(btrim(s.name_contains)) in lower(coalesce(p_campaign, ''))) > 0
          order by length(s.name_contains) desc, s.client_name limit 1),
        (select s.source_client from campaign_splits s
          where s.source_account = regexp_replace(coalesce(p_account, ''), '\D', '', 'g') limit 1));
$$;

create or replace function public.label_split_ad_row()
returns trigger language plpgsql security definer set search_path = public as $$
begin
    new.client_name := coalesce(campaign_split_owner(new.ad_account_id, new.campaign_name), new.client_name);
    return new;
end;
$$;
drop trigger if exists trg_label_split_ad_row on public.meta_ad_daily;
create trigger trg_label_split_ad_row before insert or update on public.meta_ad_daily
    for each row execute function public.label_split_ad_row();

-- The change log names an object (campaign, ad set or ad), not its campaign: look it up in the ad rows
create or replace function public.label_split_activity()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_campaign text;
begin
    if campaign_split_owner(new.ad_account_id, '') is null then return new; end if;
    select m.campaign_name into v_campaign from meta_ad_daily m
     where m.ad_account_id = new.ad_account_id and new.object_id in (m.campaign_id, m.adset_id, m.ad_id)
     order by m.date desc limit 1;
    new.client_name := campaign_split_owner(new.ad_account_id, coalesce(v_campaign, new.object_name));
    return new;
end;
$$;
drop trigger if exists trg_label_split_activity on public.meta_activity;
create trigger trg_label_split_activity before insert or update on public.meta_activity
    for each row execute function public.label_split_activity();

-- Rewrites the last p_days of daily_reports for every split account. Returns how many rows it wrote.
create or replace function public.apply_campaign_splits(p_days int default 10)
returns int language plpgsql security definer set search_path = public as $$
declare
    v_rows int;
begin
    with accounts as (
        select client_name, split_account as account, source_account from campaign_splits
        union
        select source_client, source_account, source_account from campaign_splits
    ), days as (
        select distinct m.ad_account_id, m.date from meta_ad_daily m
         where m.ad_account_id in (select source_account from campaign_splits) and m.date >= current_date - p_days
    ), figures as (
        select a.client_name, a.account, a.account = a.source_account as is_source, d.date,
               coalesce(sum(m.spend), 0) spend, coalesce(sum(m.impressions), 0)::int impressions,
               coalesce(sum(m.reach), 0)::int reach, coalesce(sum(m.link_clicks), 0)::int clicks, coalesce(sum(m.leads), 0)::int leads
          from accounts a
          join days d on d.ad_account_id = a.source_account
          left join meta_ad_daily m on m.ad_account_id = a.source_account and m.date = d.date and m.client_name = a.client_name
         group by 1, 2, 3, 4
    )
    insert into daily_reports (date, account_name, ad_account_id, spend, impressions, reach, unique_link_clicks, "Leads")
    select f.date, f.client_name, f.account, f.spend, f.impressions, f.reach, f.clicks, f.leads
      from figures f
     -- No row for a day the split client didn't run, the same as the daily pull. The source client needs its zero:
     -- without it Make's whole-account total would stand.
     where f.is_source or f.spend > 0
    on conflict (ad_account_id, date) do update set
        spend = excluded.spend, impressions = excluded.impressions, reach = excluded.reach,
        unique_link_clicks = excluded.unique_link_clicks, "Leads" = excluded."Leads";
    get diagnostics v_rows = row_count;

    -- meta-sync asks Meta about the source account only; the split client is as up to date as it is
    insert into meta_sync_state (client_name, ad_account_id, last_run_at, last_window, last_error)
    select s.client_name, s.split_account, t.last_run_at, t.last_window, t.last_error
      from campaign_splits s join meta_sync_state t on t.client_name = s.source_client
     where t.last_window is not null
    on conflict (client_name) do update set ad_account_id = excluded.ad_account_id,
        last_run_at = excluded.last_run_at, last_window = excluded.last_window, last_error = excluded.last_error;
    return v_rows;
end;
$$;

revoke all on function public.campaign_split_owner(text, text) from public, anon, authenticated;
revoke all on function public.label_split_ad_row() from public, anon, authenticated;
revoke all on function public.label_split_activity() from public, anon, authenticated;
revoke all on function public.apply_campaign_splits(int) from public, anon, authenticated;

-- Midas Listings out of the backup account; everything else there (Custom Home Builders) stays with Midas Media
insert into campaign_splits (client_name, split_account, source_client, source_account, name_contains)
values ('Midas Listings', '88397638129935201', 'Midas Media', '883976381299352', 'midas listings')
on conflict (client_name) do nothing;
update clients set ad_account_id = '88397638129935201', business_id = null where name = 'Midas Listings';

-- Relabel what is already loaded (the triggers pick the client), then write the split days
update meta_ad_daily set client_name = client_name where ad_account_id = '883976381299352';
update meta_activity set client_name = client_name where ad_account_id = '883976381299352';
select public.apply_campaign_splits(60);

select cron.schedule('campaign-splits', '*/10 * * * *', 'select public.apply_campaign_splits()');

commit;

notify pgrst, 'reload schema';

-- Check it: one row per client per day
select account_name, date, spend, "Leads" from daily_reports
 where ad_account_id in ('883976381299352', '88397638129935201') order by ad_account_id, date;
