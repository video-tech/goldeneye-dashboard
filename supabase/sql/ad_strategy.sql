-- What we know about a client's Meta ads, worked out in the database so everyone gets the same answer:
-- the ad-strategist skill (Claude) and the morning audit. Run once in the SQL Editor. Safe to re-run.
-- It only reads. Nothing here changes an ad or stores anything.
--
-- When Meta doesn't say what format an ad is, the model's picture line is left out: those came back plainly wrong.
--
-- The rules (tested on Aug to Dec 2026, see .claude/skills/ad-strategist/SKILL.md):
--   Judged on 14 days against the client's target CPL, or their own 30-day cost when none is set.
--   TURN OFF   an ad that really ran at target would get this few leads less than 1 time in 20
--              (with no leads, that is about 3x target spent)
--   SCALE      10+ leads at or under target, and the last 7 days not more than 25% over it
--   KEEP       at or under target, under 10 leads      WATCH      at least 1x target spent, over target, not proven
--   TOO EARLY  under 1x target spent, no leads         LEARNING   under 4 days old
-- p_end is the last whole day to read (yesterday). An older date replays what it would have said then.

begin;

-- Every ad that spent in the 14 days ending p_end, with a verdict worked out here, not by the reader.
-- target, or their own cost per lead over 30 days when no target is set
-- Meta's leads scaled to the daily pull (the audit's rule: 0 to 1.5, only when the pull covers the window)
drop function if exists public.ad_verdicts(text, date);
create function public.ad_verdicts(p_client text, p_end date)
returns setof jsonb language sql stable set search_path = public as $fn$
select to_jsonb(q) from (
with recursive c as (select name, target_cpl::numeric target, regexp_replace(coalesce(ad_account_id::text,''),'\D','','g') acct from clients where name = p_client order by created_at desc limit 1),
pull as (select d.date::date d, sum(d.spend::numeric) spend, sum(d."Leads"::numeric) leads from daily_reports d, c where c.acct <> ''
  and regexp_replace(coalesce(d.ad_account_id::text,''),'\D','','g') = c.acct and d.date::date > p_end - 31 and d.date::date <= p_end group by 1),
rows as (select m.* from meta_ad_daily m, c where m.client_name = c.name and m.date <= p_end),
y as (select coalesce(c.target, (select sum(spend)/nullif(sum(leads),0) from pull)) t, case when c.target is null then 'own 30-day cost' else 'target' end kind from c),
sc as (select case when (select count(*) from pull where d > p_end - 14) >= 0.8 * (select count(distinct date) from rows where date > p_end - 14)
   and (select sum(leads) from rows where date > p_end - 14) > 0
   then least(1.5, (select sum(leads) from pull where d > p_end - 14) / (select sum(leads) from rows where date > p_end - 14)) else 1 end k),
ad as (select r.ad_id, (array_agg(r.ad_name order by r.date desc))[1] ad_name, (array_agg(r.adset_name order by r.date desc))[1] adset, min(r.date) first_seen, max(r.date) filter (where r.spend > 0) last_spend,
   sum(r.spend) filter (where r.date > p_end - 14) s, coalesce(sum(r.leads) filter (where r.date > p_end - 14),0) ml,
   sum(r.spend) filter (where r.date > p_end - 7) s7, coalesce(sum(r.leads) filter (where r.date > p_end - 7),0) ml7,
   sum(r.impressions) filter (where r.date > p_end - 14) imp, sum(r.link_clicks) filter (where r.date > p_end - 14) clicks,
   sum(r.spend) life_s, sum(r.leads) life_l from rows r group by r.ad_id),
a as (select ad.*, y.t, y.kind, ml*sc.k l, ml7*sc.k l7, s/nullif(y.t,0) e from ad, y, sc where s > 0),
j as (select a.*, case when e < 100 then exp(-e::float8) * (select sum(power(e::float8,k)/factorial(k)::float8) from generate_series(0,least(round(l),150)::int) k) end p from a)
select case when t is null then 'NO TARGET' when last_spend < p_end - 1 then 'ALREADY OFF' when p_end - first_seen < 4 then 'LEARNING'
    when p < 0.05 or (e >= 100 and l < e - 1.645*sqrt(e)) then 'TURN OFF' when round(l,1) >= 10 and s/l <= t and (s7 is null or s7 < t or s7/nullif(l7,0) <= 1.25*t) then 'SCALE'
    when l > 0 and s/l <= t then 'KEEP' when s >= t then 'WATCH' else 'TOO EARLY' end verdict,
  j.ad_name, adset, round(s) spend14, ml meta_leads14, round(l,1) leads14, round(s/nullif(l,0)) cpl14, round(s7) spend7, round(l7,1) leads7, round(t) yardstick, j.kind yardstick_kind,
  round(p::numeric,3) chance_if_really_at_target, round(100*s/sum(s) over ()) pct_of_spend, round(1000*s/nullif(imp,0),1) cpm, round(100.0*clicks/nullif(imp,0),2) ctr_pct,
  first_seen, last_spend, round(life_s) spend_all, life_l leads_all, m.kind format, m.origin, left(coalesce(m.headline,''),90) headline, left(regexp_replace(coalesce(m.body,''),'\s+',' ','g'),160) wording,
  (select string_agg(distinct case when m.kind = 'unknown' then v.edited_description else coalesce(v.edited_description, v.description) end, ' / ') from meta_visuals v where v.ad_account_id = m.ad_account_id and v.visual_key = any(m.visual_keys)) picture, j.ad_id
from j left join meta_ad_creatives m on m.ad_id = j.ad_id order by s desc limit 40
) q
$fn$;

-- Copies count as one idea: ads that share a picture or a video are judged together.
-- Carousels and mixed ads are grouped only with exact copies, or one shared picture would chain everything together.
-- target, or their own cost per lead over 30 days when no target is set
-- Meta's leads scaled to the daily pull (the audit's rule: 0 to 1.5, only when the pull covers the window)
drop function if exists public.ad_idea_verdicts(text, date);
create function public.ad_idea_verdicts(p_client text, p_end date)
returns setof jsonb language sql stable set search_path = public as $fn$
select to_jsonb(q) from (
with recursive c as (select name, target_cpl::numeric target, regexp_replace(coalesce(ad_account_id::text,''),'\D','','g') acct from clients where name = p_client order by created_at desc limit 1),
pull as (select d.date::date d, sum(d.spend::numeric) spend, sum(d."Leads"::numeric) leads from daily_reports d, c where c.acct <> ''
  and regexp_replace(coalesce(d.ad_account_id::text,''),'\D','','g') = c.acct and d.date::date > p_end - 31 and d.date::date <= p_end group by 1),
rows as (select m.* from meta_ad_daily m, c where m.client_name = c.name and m.date <= p_end),
y as (select coalesce(c.target, (select sum(spend)/nullif(sum(leads),0) from pull)) t, case when c.target is null then 'own 30-day cost' else 'target' end kind from c),
sc as (select case when (select count(*) from pull where d > p_end - 14) >= 0.8 * (select count(distinct date) from rows where date > p_end - 14)
   and (select sum(leads) from rows where date > p_end - 14) > 0
   then least(1.5, (select sum(leads) from pull where d > p_end - 14) / (select sum(leads) from rows where date > p_end - 14)) else 1 end k),
used as (select ad_id, max(ad_name) ad_name, min(date) first_seen, max(date) filter (where spend > 0) last_spend from rows where date > p_end - 160 group by 1 having sum(spend) > 0),
k as (select u.ad_id, x.key from used u join meta_ad_creatives m using (ad_id) cross join lateral (
   select unnest(m.visual_keys) key where m.kind in ('image','video') union all
   select 'set:'||array_to_string(array(select z from unnest(m.visual_keys) z order by z), '+') where m.kind not in ('image','video') and cardinality(m.visual_keys) > 0) x),
link(ad_id, key) as (select ad_id, key from k union select link.ad_id, k2.key from link join k k1 on k1.key = link.key join k k2 on k2.ad_id = k1.ad_id),
idea as (select u.ad_id, coalesce((select min(key) from link where link.ad_id = u.ad_id), 'ad:'||u.ad_id) idea from used u),
g as (select i.idea, count(distinct r.ad_id) copies, count(distinct r.ad_id) filter (where r.date > p_end - 14 and r.spend > 0) copies14, min(r.date) first_seen, max(r.date) filter (where r.spend > 0) last_spend,
   coalesce(sum(r.spend) filter (where r.date > p_end - 14),0) s, coalesce(sum(r.leads) filter (where r.date > p_end - 14),0) ml,
   sum(r.spend) life_s, sum(r.leads) life_l, sum(r.impressions) imp, sum(r.link_clicks) clicks,
   (array_agg(r.ad_id order by r.spend desc nulls last))[1] top_ad, array_agg(distinct r.ad_id) ads from rows r join idea i using (ad_id) where r.date > p_end - 160 group by 1),
j as (select g.*, y.t, ml*sc.k l, s/nullif(y.t,0) e from g, y, sc),
p as (select j.*, case when e < 100 then exp(-e::float8) * (select sum(power(e::float8,n)/factorial(n)::float8) from generate_series(0,least(round(l),150)::int) n) end p from j)
select case when t is null then 'NO TARGET' when last_spend < p_end - 1 then 'NOT RUNNING' when p_end - first_seen < 4 then 'LEARNING' when p < 0.05 or (e >= 100 and l < e - 1.645*sqrt(e)) then 'TURN OFF'
    when round(l,1) >= 10 and s/l <= t then 'SCALE' when l > 0 and s/l <= t then 'KEEP' when s >= t then 'WATCH' else 'TOO EARLY' end verdict,
  m.kind format, (select string_agg(distinct case when m.kind = 'unknown' then v.edited_description else coalesce(v.edited_description, v.description) end, ' / ') from meta_visuals v where v.ad_account_id = m.ad_account_id and v.visual_key = any(m.visual_keys)) picture,
  m.ad_name example_ad, copies, copies14, round(s) spend14, round(l,1) leads14, round(s/nullif(l,0)) cpl14, round(p.p::numeric,3) chance_if_really_at_target,
  round(life_s) spend_160d, life_l meta_leads_160d, round(life_s/nullif(life_l,0)) cpl_160d, round(t) yardstick, round(1000*life_s/nullif(p.imp,0),1) cpm, round(100.0*p.clicks/nullif(p.imp,0),2) ctr_pct,
  p.first_seen, p.last_spend, left(coalesce(m.headline,''),90) headline
from p left join meta_ad_creatives m on m.ad_id = p.top_ad order by (p.last_spend >= p_end - 1) desc, greatest(s*10, life_s) desc limit 40
) q
$fn$;

-- Everything else the strategist reads, in one answer.
create or replace function public.ad_strategy_facts(p_client text, p_end date)
returns jsonb language sql stable set search_path = public as $fn$
select jsonb_build_object('end', p_end,
-- Who the client is and whether the data is good enough to judge. 
'client', (select jsonb_agg(to_jsonb(q)) from (
with c as (select * from clients where name = p_client order by created_at desc limit 1),
acct as (select regexp_replace(coalesce(ad_account_id::text,''),'\D','','g') id from c)
select c.name, c.status, c.current_stage, c.industry, c.contractor, c.target_cpl, c.gsc_property is not null as has_seo,
  (select string_agg(service_key||':'||status, ', ') from client_services s where s.client_name = c.name) services,
  (select min(date)||' to '||max(date) from meta_ad_daily m where m.client_name = c.name) ad_level_data,
  (select min(d.date::date)||' to '||max(d.date::date) from daily_reports d, acct where acct.id <> ''
     and regexp_replace(coalesce(d.ad_account_id::text,''),'\D','','g') = acct.id) daily_pull,
  (select jsonb_build_object('ran',last_run_at,'window',last_window,'error',last_error) from meta_sync_state s where s.client_name = c.name limit 1) ad_sync,
  (select jsonb_build_object('complete',complete,'ads',total_ads,'error',last_error) from meta_creative_state s, acct where s.ad_account_id = acct.id) creatives,
  (select count(*)||' check-ins, latest '||coalesce(max(week_start)::text,'none') from weekly_checkins w where w.client_name = c.name) checkins,
  c.ad_account_id
from c
) q),

-- The whole account, week by week for 16 weeks ending p_end, plus the last 14 days judged as one.
-- cpm x ctr x click-to-lead explains cost per lead: find which of the three moved.
'account', (select jsonb_agg(to_jsonb(q)) from (
with c as (select name, target_cpl::numeric target, regexp_replace(coalesce(ad_account_id::text,''),'\D','','g') acct from clients where name = p_client order by created_at desc limit 1),
pull as (select d.date::date d, sum(d.spend::numeric) spend, sum(d."Leads"::numeric) leads from daily_reports d, c where c.acct <> ''
  and regexp_replace(coalesce(d.ad_account_id::text,''),'\D','','g') = c.acct and d.date::date > p_end - 112 and d.date::date <= p_end group by 1),
meta as (select m.date d, sum(m.spend) spend, sum(m.impressions) imp, sum(m.link_clicks) clicks, sum(m.leads) leads, count(distinct m.ad_id) filter (where m.spend > 0) ads
  from meta_ad_daily m, c where m.client_name = c.name and m.date > p_end - 112 and m.date <= p_end group by 1),
wk as (select (p_end - ((p_end - m.d) / 7) * 7) week_ending, sum(m.spend) spend, sum(m.imp) imp, sum(m.clicks) clicks, sum(m.leads) meta_leads, sum(p.leads) pull_leads,
  count(*) days, max(m.ads) most_ads_in_a_day from meta m left join pull p on p.d = m.d group by 1),
l14 as (select sum(p.spend) spend, sum(p.leads) leads, count(*) days from pull p where p.d > p_end - 14),
ghl as (select count(*) n from ghl_contacts g, c where g.client_name = c.name and (g.created_at at time zone 'America/Denver')::date > p_end - 14 and (g.created_at at time zone 'America/Denver')::date <= p_end)
select jsonb_build_object(
  'last_14_days', (select jsonb_build_object('spend', round(spend), 'leads', leads, 'cpl', round(spend/nullif(leads,0)), 'target', c.target, 'days_with_data', days,
     'leads_expected_at_target', round(spend/nullif(c.target,0),1),
     'chance_of_this_few_leads_if_really_at_target', case when c.target > 0 and spend/c.target < 100 then
        round((exp(-(spend/c.target)::float8) * (select sum(power((spend/c.target)::float8,k)/factorial(k)::float8) from generate_series(0,least(leads,150)::int) k))::numeric, 4) end,
     'all_contacts_in_ghl', (select n from ghl)) from l14, c),
  'weeks', (select jsonb_agg(jsonb_build_object('week_ending', week_ending, 'days', days, 'spend', round(spend), 'leads', pull_leads, 'meta_leads', meta_leads,
     'cpl', round(spend/nullif(coalesce(pull_leads, meta_leads),0)), 'cpm', round(1000*spend/nullif(imp,0),1), 'ctr_pct', round(100.0*clicks/nullif(imp,0),2),
     'click_to_lead_pct', round(100.0*meta_leads/nullif(clicks,0),1), 'most_ads_in_a_day', most_ads_in_a_day) order by week_ending) from wk)) account
) q),

-- What kinds of ad have worked: image, video, carousel, over 160 days and the last 30.
'formats', (select jsonb_agg(to_jsonb(q)) from (
with r as (select m.*, coalesce(k.kind,'unknown') format from meta_ad_daily m left join meta_ad_creatives k using (ad_id)
  where m.client_name = p_client and m.date <= p_end and m.date > p_end - 160)
select format, count(distinct ad_id) filter (where spend > 0) ads, round(sum(spend)) spend, sum(leads) meta_leads, round(sum(spend)/nullif(sum(leads),0)) cpl,
  round(100*sum(spend)/sum(sum(spend)) over ()) pct_of_spend, round(1000*sum(spend)/nullif(sum(impressions),0),1) cpm, round(100.0*sum(link_clicks)/nullif(sum(impressions),0),2) ctr_pct,
  round(100.0*sum(leads)/nullif(sum(link_clicks),0),1) click_to_lead_pct, round(sum(spend) filter (where date > p_end - 30)) spend30, sum(leads) filter (where date > p_end - 30) meta_leads30, max(date) filter (where spend > 0) last_ran
from r group by 1 order by spend desc
) q),

-- What was changed in the account in the 45 days ending p_end, one line per day, kind and object.
'changes', (select jsonb_agg(to_jsonb(q)) from (
select (event_time at time zone 'America/Denver')::date d, category, object_type, left(object_name,80) what, count(*) times, bool_or(actor_is_meta) by_meta,
  (array_agg(extra order by event_time desc))[1] latest_detail
from meta_activity where client_name = p_client and significant and event_time > p_end - 45 and event_time < p_end + 2
group by 1,2,3,4 order by 1 desc, 2 limit 80
) q),

-- Their own words: services, offers, what makes people call. Also job value, results and our report notes.
-- PRIVATE. Job value and close rate are for the team: never put them in a client-facing page or this repo.
-- Contact details, legal and tax answers are left out on purpose.
'client_words', (select jsonb_agg(to_jsonb(q)) from (
select jsonb_build_object(
 'answers', (select jsonb_agg(x.v) from (select e.value v from onboarding_answers a, jsonb_each(a.answers) e where a.client_name = p_client
    and e.key ~ '^(a_services|a_pain|c_area|c_radius|c_exclude|c_visit|d_|n_|q_|w_)') x),
 'private_answers', (select jsonb_agg(x.v) from (select e.value v from onboarding_private_answers a, jsonb_each(a.answers) e where a.client_name = p_client and e.key ~ '^(d_|n_)') x),
 'checkins', (select jsonb_agg(to_jsonb(x)) from (select week_start, estimates_count, closes_count, revenue_total, closes_by_source from weekly_checkins where client_name = p_client order by week_start desc limit 12) x),
 'our_notes', (select notes from client_profiles where client_name = p_client limit 1),
 'report_notes', (select jsonb_agg(to_jsonb(x)) from (select i.created_at::date d, left(i.notes,1500) notes from weekly_report_inputs i join weekly_reports r on r.id::text = i.report_id::text where r.client_name = p_client order by i.created_at desc limit 6) x)) words
) q),

-- What people near them type into Google: wording for hooks and headlines, not proof an ad will work.
-- Skip when the client has no Search Console property.
'searches', (select jsonb_agg(to_jsonb(q)) from (
select query, sum(impressions) shown, sum(clicks) clicks, round((sum(position*impressions)/nullif(sum(impressions),0))::numeric,1) avg_position
from seo_queries_daily where client_name = p_client and date > p_end - 90 and date <= p_end
group by 1 having sum(impressions) >= 10 order by 2 desc limit 50
) q),

-- What the morning audit has said about this client on its last 10 cards (text only, tags stripped).
'audit', (select jsonb_agg(to_jsonb(q)) from (
select (created_at at time zone 'America/Denver')::date d,
  array(select substr(t.txt, greatest(1, p - 60), 420) from (select strpos(t.txt, p_client) p union select nullif(strpos(substr(t.txt, strpos(t.txt,'Ads to turn off')), p_client),0) + strpos(t.txt,'Ads to turn off') - 1) q where p > 0) said
from (select created_at, regexp_replace(regexp_replace(replace(html_body,'&amp;','&'),'<[^>]+>',' ','g'),'\s+',' ','g') txt from morning_audits where created_at < p_end + 2 order by created_at desc limit 10) t
where strpos(t.txt,p_client) > 0 order by 1 desc
) q)
)
$fn$;

-- Only the server and Claude's read-only connection. The private answers and our notes are in here.
do $$ declare f text; begin
  foreach f in array array['ad_verdicts(text, date)','ad_idea_verdicts(text, date)','ad_strategy_facts(text, date)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
    if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
      execute format('grant execute on function public.%s to supabase_read_only_user', f);
    end if;
  end loop;
end $$;

commit;
