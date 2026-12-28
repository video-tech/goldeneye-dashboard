-- meta-creatives: what each ad is, and whether it repeats an older one.
-- Run once in the SQL Editor, then deploy meta-creatives. Safe to re-run.
--
-- Keyed on the Meta ad account and ad id, not on a client name, so a client rename or a campaign split
-- needs nothing here: the app joins these to meta_ad_daily by ad_id.
-- Admin-only by RLS. Written only by the function (service_role); admins may correct a description.

begin;

create table if not exists public.meta_ad_creatives (
  ad_id          text primary key,
  ad_account_id  text not null,
  ad_name        text,
  created_time   timestamptz,
  creative_id    text,
  kind           text,                 -- image, video, carousel, mixed, unknown
  visual_keys    text[] not null default '{}',
  texts          text[] not null default '{}',
  headline       text,
  body           text,
  signature      text,
  thumbnail_url  text,                 -- expires; only used to describe
  origin         text,                 -- brand_new, new_wording, new_visual, partly_new, recombined, duplicate, unknown
  origin_ad_id   text,
  possible_match boolean not null default false,
  fetched_at     timestamptz not null default now()
);
create index if not exists meta_ad_creatives_account on public.meta_ad_creatives (ad_account_id);

-- Every version an ad has had, from the day this starts
create table if not exists public.meta_ad_creative_history (
  ad_id          text not null,
  signature      text not null,
  ad_account_id  text not null,
  visual_keys    text[] not null default '{}',
  texts          text[] not null default '{}',
  headline       text,
  body           text,
  first_seen     timestamptz not null default now(),
  primary key (ad_id, signature)
);
create index if not exists meta_ad_creative_history_account on public.meta_ad_creative_history (ad_account_id);

create table if not exists public.meta_visuals (
  ad_account_id      text not null,
  visual_key         text not null,
  description        text,             -- written by the model, once
  edited_description text,             -- ours; wins over the model's and is never overwritten
  described_at       timestamptz,
  attempts           integer not null default 0,
  last_error         text,
  primary key (ad_account_id, visual_key)
);

create table if not exists public.meta_creative_state (
  ad_account_id text primary key,
  client_name   text,
  total_ads     integer,
  waiting       integer,
  complete      boolean not null default false,
  last_run_at   timestamptz,
  last_error    text
);

alter table public.meta_ad_creatives        enable row level security;
alter table public.meta_ad_creative_history enable row level security;
alter table public.meta_visuals             enable row level security;
alter table public.meta_creative_state      enable row level security;

drop policy if exists "Admins read ad creatives" on public.meta_ad_creatives;
drop policy if exists "Admins read ad creative history" on public.meta_ad_creative_history;
drop policy if exists "Admins read visuals" on public.meta_visuals;
drop policy if exists "Admins correct visuals" on public.meta_visuals;
drop policy if exists "Admins read creative state" on public.meta_creative_state;
create policy "Admins read ad creatives"        on public.meta_ad_creatives        for select using (current_user_is_admin());
create policy "Admins read ad creative history" on public.meta_ad_creative_history for select using (current_user_is_admin());
create policy "Admins read visuals"             on public.meta_visuals             for select using (current_user_is_admin());
create policy "Admins correct visuals"          on public.meta_visuals             for update
  using (current_user_is_admin()) with check (current_user_is_admin());
create policy "Admins read creative state"      on public.meta_creative_state      for select using (current_user_is_admin());

commit;

notify pgrst, 'reload schema';
