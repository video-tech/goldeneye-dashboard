-- rename_client(): the ONE place every table keyed on clients.name is listed.
--
-- Add a line here for every new table that stores clients.name, then re-run this whole file in
-- the SQL Editor. A table left out is silently orphaned by the next rename, with nothing to say
-- what happened. Moved out of seo-sync/schema.sql on 2026-09-11, when lead_sources became the
-- second feature to need it. A copy per feature would drift.
--
-- Run it AFTER every table it names exists (seo-sync/schema.sql, ghl-lead-webhook/schema.sql,
-- and everything older): plpgsql resolves table names when the function is called, not when
-- it is created, so running it early succeeds and then makes every rename fail.
--
-- ---------------------------------------------------------------------------
-- History. The version that lived only in the database (dumped 2026-09-11) had two problems:
--
-- 1. It skipped tables. A rename that misses one orphans that client's rows, with nothing to
--    say what happened. It was missing the four seo_* tables, client_contacts (check-in texts
--    silently stop for a renamed client), client_work_summaries and client_onboarding_progress.
--    All of those are in the list below now, along with lead_sources.
--
-- 2. It never checked who was calling. It is SECURITY DEFINER, so it runs with the owner's
--    rights and bypasses RLS. Postgres grants EXECUTE on a new function to PUBLIC by default,
--    and Supabase exposes every public-schema function over the API. has_function_privilege
--    confirmed anon could call it, so anyone holding the public anon key could rename ANY
--    client. Renaming a victim's client to your own client's name would merge their tasks,
--    reports and check-ins into yours, where your own RLS then lets you read them. The only
--    guard was app.js hiding the button.
create or replace function rename_client(old_name text, new_name text)
returns void
language plpgsql
security definer
-- Pinned so a caller cannot put a schema of their own first on the search path and have
-- this owner-rights code resolve "clients" or "tasks" to a table they control.
set search_path = public
as $fn$
begin
    -- None of these messages may contain the word "function": saveClientEdits() in
    -- app.js treats any error mentioning it as "rename_client isn't installed yet" and
    -- would show the admin the wrong explanation for a perfectly clear refusal.
    if not current_user_is_admin() then
        raise exception 'Only an admin can rename a client.';
    end if;

    -- Checked, never rewritten. app.js writes clients.name again straight after this
    -- call using its own trimmed value; trimming here too could leave clients.name and
    -- every other table holding two slightly different strings.
    if coalesce(btrim(new_name), '') = '' then
        raise exception 'The new name cannot be empty.';
    end if;
    if new_name = old_name then
        return;
    end if;

    if not exists (select 1 from clients where name = old_name) then
        raise exception 'No client is named "%".', old_name;
    end if;

    -- Compared the way app.js compares names almost everywhere — lower-cased with
    -- punctuation stripped — because two clients that normalize to the same string are
    -- already the same client as far as the dashboard is concerned. Without this, a
    -- rename onto an existing client silently merges both histories with no way to
    -- separate them again. It is also what keeps the primary keys on the seo_* tables
    -- and the unique key on client_work_summaries from colliding mid-rename. The client
    -- being renamed is excluded, so a case-only rename of itself still works.
    if exists (
        select 1 from clients
        where name <> old_name
          and lower(regexp_replace(name, '[^a-zA-Z0-9]', '', 'g'))
            = lower(regexp_replace(new_name, '[^a-zA-Z0-9]', '', 'g'))
    ) then
        raise exception 'A client named "%" (or one that matches it) already exists.', new_name;
    end if;

    -- One transaction: either the whole rename lands or none of it does.
    update clients               set name        = new_name where name        = old_name;
    update tasks                 set client      = new_name where client      = old_name;
    update client_health         set client_name = new_name where client_name = old_name;
    update health_logs           set client_name = new_name where client_name = old_name;
    update client_leads          set client_name = new_name where client_name = old_name;
    update client_milestones     set client_name = new_name where client_name = old_name;
    update ad_approvals          set client_name = new_name where client_name = old_name;
    update seo_metrics           set client_name = new_name where client_name = old_name;
    update weekly_reports        set client_name = new_name where client_name = old_name;
    update weekly_checkins       set client_name = new_name where client_name = old_name;
    update user_client_access    set client_name = new_name where client_name = old_name;
    -- Added 2026-09-11:
    update client_contacts       set client_name = new_name where client_name = old_name;
    update client_work_summaries set client_name = new_name where client_name = old_name;
    update seo_daily             set client_name = new_name where client_name = old_name;
    update seo_pages_daily       set client_name = new_name where client_name = old_name;
    update seo_queries_daily     set client_name = new_name where client_name = old_name;
    update seo_sync_state        set client_name = new_name where client_name = old_name;

    -- Safe only because trg_onboarding_handoff (supabase/triggers/onboarding_handoff.sql)
    -- fires on INSERT or UPDATE OF completed_at, and this sets client_name alone — so
    -- moving these rows never re-sends the "onboarding complete" text. Tested 2026-09-11
    -- with a rename in a rolled-back transaction. Any other trigger ever added to this
    -- table needs the same property, or every rename re-texts every finished client.
    update client_onboarding_progress set client_name = new_name where client_name = old_name;
    -- Added 2026-09-11 with the lead classifier (ghl-lead-webhook/schema.sql):
    update lead_sources               set client_name = new_name where client_name = old_name;
    -- Added 2026-09-11 with SE Ranking + the SEO changelog (seranking-sync/schema.sql):
    update seo_rank_locations         set client_name = new_name where client_name = old_name;
    update seo_keywords               set client_name = new_name where client_name = old_name;
    update seo_rank_checks            set client_name = new_name where client_name = old_name;
    update seo_changelog              set client_name = new_name where client_name = old_name;
    -- Added 2026-09-14 with article auto-logging (seo-changelog-webhook/schema.sql). Run that
    -- schema first: this table must exist before a rename runs.
    update seo_webhook_configs        set client_name = new_name where client_name = old_name;
    -- Added 2026-09-14 with the client SEO tab data (supabase/sql/seo_client_tab.sql):
    update seo_project_daily          set client_name = new_name where client_name = old_name;
    -- Added 2026-09-15 with competitor tracking (supabase/sql/seo_competitors.sql):
    update seo_competitors            set client_name = new_name where client_name = old_name;
    update seo_competitor_ranks       set client_name = new_name where client_name = old_name;
    update seo_serp_top10_daily       set client_name = new_name where client_name = old_name;
    -- Added 2026-09-16 with site audits (supabase/sql/seo_site_audits.sql):
    update seo_site_audits            set client_name = new_name where client_name = old_name;
    -- Added 2026-09-16 with GA4 site analytics (supabase/sql/ga4_analytics.sql):
    update ga4_daily                  set client_name = new_name where client_name = old_name;
    update ga4_sources_daily          set client_name = new_name where client_name = old_name;
    update ga4_pages_daily            set client_name = new_name where client_name = old_name;
    update ga4_page_flows_daily       set client_name = new_name where client_name = old_name;
    update ga4_events_daily           set client_name = new_name where client_name = old_name;
    update ga4_ai_daily               set client_name = new_name where client_name = old_name;
    -- Added 2026-09-16 with Business Profile (supabase/sql/gbp.sql):
    update gbp_daily                  set client_name = new_name where client_name = old_name;
    update gbp_searches_monthly       set client_name = new_name where client_name = old_name;
    update gbp_keywords_monthly       set client_name = new_name where client_name = old_name;
    update gbp_reviews_daily          set client_name = new_name where client_name = old_name;
    update gbp_reviews                set client_name = new_name where client_name = old_name;
    -- Added 2026-09-16 with case studies (supabase/sql/seo_case_study.sql):
    update seo_baselines              set client_name = new_name where client_name = old_name;
    -- Added 2026-09-16 with content ideas (supabase/sql/seo_content_ideas.sql):
    update seo_content_ideas          set client_name = new_name where client_name = old_name;
    -- Added 2026-09-14 with service-based onboarding (supabase/sql/service_onboarding.sql):
    update client_services            set client_name = new_name where client_name = old_name;
    -- Added 2026-09-15 with built-in onboarding questions (supabase/sql/onboarding_questions.sql):
    update onboarding_answers         set client_name = new_name where client_name = old_name;
    -- Added 2026-10-01 with QuickBooks estimates (supabase/sql/deck_estimates.sql). Also update
    -- the client's key in the deck-estimate function's DECK_ESTIMATE_HOOKS secret, or the
    -- renamed client's Create button reports "not set up" until it is.
    -- Skipped while deck_estimates.sql hasn't been run (it wasn't live on 2026-11-10), so a rename doesn't fail on it.
    if to_regclass('public.deck_estimates') is not null then
        update deck_estimates         set client_name = new_name where client_name = old_name;
    end if;
    -- Added 2026-10-27 with homeowner estimate links (supabase/sql/shared_estimates.sql). Run that first.
    update shared_estimates           set client_name = new_name where client_name = old_name;
    -- Added 2026-10-28 with PDFs saved to GHL contacts (supabase/sql/contact_estimate_files.sql). Run that first.
    update contact_estimate_files     set client_name = new_name where client_name = old_name;
    -- Added 2026-10-02 with the Roster page (supabase/sql/client_directory.sql). Run that first.
    update client_profiles            set client_name = new_name where client_name = old_name;
    -- Added 2026-10-05 with meta-sync (supabase/functions/meta-sync/schema.sql). Run that first.
    -- Added 2026-11-30 with campaign splits (supabase/sql/campaign_split.sql). Before meta_ad_daily and meta_activity: their
    -- triggers label each row from these rules, so the rules need the new name first.
    if to_regclass('public.campaign_splits') is not null then
        update campaign_splits        set client_name = new_name where client_name = old_name;
        update campaign_splits        set source_client = new_name where source_client = old_name;
    end if;
    update meta_ad_daily              set client_name = new_name where client_name = old_name;
    update meta_activity              set client_name = new_name where client_name = old_name;
    update meta_sync_state            set client_name = new_name where client_name = old_name;
    -- Added 2026-10-15 with the onboarding questionnaire (supabase/sql/onboarding_questionnaire.sql). Run that first.
    update onboarding_private_answers set client_name = new_name where client_name = old_name;
    update onboarding_secrets         set client_name = new_name where client_name = old_name;
    update onboarding_secret_reveals  set client_name = new_name where client_name = old_name;
    -- Added 2026-10-16 with automatic GHL accounts (supabase/sql/ghl_accounts.sql). Run that first.
    update ghl_accounts               set client_name = new_name where client_name = old_name;
    update ghl_write_log              set client_name = new_name where client_name = old_name;
    -- Added 2026-10-16 with the GHL contact check (supabase/sql/ghl_contact_check.sql). Run that first.
    update client_ghl_contacts        set client_name = new_name where client_name = old_name;
    update ghl_contacts               set client_name = new_name where client_name = old_name;
    -- Added 2026-12-15 with training videos (supabase/sql/training_videos.sql)
    if to_regclass('public.client_training_progress') is not null then
        update client_training_progress set client_name = new_name where client_name = old_name;
    end if;
    -- Added 2026-12-28 with the client log (supabase/sql/client_log.sql). The log is append-only, but its lock lets
    -- client_name move to the name the client row now has (nothing else), so this goes after the clients update above.
    -- Matched by client id, so it also brings any entry that had drifted back in step. Then one "Renamed from" entry per
    -- renamed client, so anyone reading the log (people or bots) can tie old notes and outside sheets to the new name.
    if to_regclass('public.client_log') is not null then
        update client_log l set client_name = c.name
        from clients c
        where c.id = l.client_id and c.name = new_name and l.client_name is distinct from c.name;
        insert into client_log (client_id, client_name, entry_type, summary, details, source, written_by)
        select c.id, c.name, 'fyi', left(format('Renamed from %s to %s', old_name, new_name), 300),
               'Recorded automatically when the client was renamed in Golden Eye.', 'goldeneye',
               coalesce(nullif(lower(auth.email()), ''), 'goldeneye')
        from clients c
        where c.name = new_name;
    end if;

    -- client_access is a jsonb array of names, so it needs rewriting element-wise.
    update pre_approved_users
    set client_access = (
        select jsonb_agg(case when value::text = to_jsonb(old_name)::text
                              then to_jsonb(new_name) else value end)
        from jsonb_array_elements(client_access)
    )
    where client_access @> to_jsonb(array[old_name]);
end;
$fn$;

-- create or replace KEEPS whatever privileges the old function had, so if PUBLIC could
-- execute it before, it still can. Revoke explicitly. Signed-in users keep EXECUTE —
-- they need it to call the function at all — and the admin check inside decides.
revoke execute on function rename_client(text, text) from public, anon;
grant  execute on function rename_client(text, text) to authenticated;

notify pgrst, 'reload schema';
