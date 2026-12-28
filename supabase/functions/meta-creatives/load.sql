-- The first load. Run after schema.sql. It runs meta-creatives every 10 minutes until every ad is in and described.
-- Then run schedule.sql, which replaces this job (same name) with the daily one.
select cron.schedule('meta-creatives', '*/10 * * * *', $job$
    select net.http_post(
        url := 'https://hugnttsqucetldllfgoi.supabase.co/functions/v1/meta-creatives',
        headers := (select jsonb_build_object('Content-Type', 'application/json',
                     'Authorization', 'Bearer ' || substring(command from 'Bearer ([^'']+)'''),
                     'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'make_onboarding_hook_secret'))
                    from cron.job where jobname = 'meta-sync-daily'),
        body := '{}'::jsonb, timeout_milliseconds := 150000);
$job$);
