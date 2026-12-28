-- The daily meta-creatives job. Run once the first load is finished (load.sql); it replaces that job.
-- 13:00-13:50 UTC, before meta-sync. A run with nothing new only lists each account's ads.
-- The anon key is copied from the meta-sync job, so none is written here.
select cron.schedule('meta-creatives', '0,10,20,30,40,50 13 * * *', $job$
    select net.http_post(
        url := 'https://hugnttsqucetldllfgoi.supabase.co/functions/v1/meta-creatives',
        headers := (select jsonb_build_object('Content-Type', 'application/json',
                     'Authorization', 'Bearer ' || substring(command from 'Bearer ([^'']+)'''),
                     'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'make_onboarding_hook_secret'))
                    from cron.job where jobname = 'meta-sync-daily'),
        body := '{}'::jsonb, timeout_milliseconds := 150000);
$job$);

-- The access test (writes nothing): the same call with body '{"mode":"check"}'.
-- Checking on it:
-- select client_name, total_ads, waiting, complete, last_run_at, last_error from meta_creative_state order by client_name;
-- select origin, count(*) from meta_ad_creatives group by 1 order by 2 desc;
