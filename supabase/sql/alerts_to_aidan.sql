-- alerts_to_aidan: moves Tenny's alert texts to Aidan when Tenny leaves (drafted 2026-12-30, NOT run; needs Aidan's OK).
--
-- Aidan decided (Dec 29, 2026) that once Tenny leaves, around Jan 1, 2027, the "ad pull missing" and "Meta sync behind" texts go
-- to him, and that Tenny comes off the admin alert list only with his approval. This file does both, in one transaction.
--
-- WHAT IT CHANGES:
--   notification_routes   daily_pull_check and meta_sync_check: {Tenny} -> {Aidan}
--   admin_alert_recipients Tenny's row switched off (not deleted, so it can be switched back). This list texts the morning
--                         audit's red alerts and client requests (Make scenario #6).
-- Aidan's own row in admin_alert_recipients is already active, so notification_recipients('daily_pull_check') resolves to his
-- number. Nothing is texted by running this; the next scheduled check texts the new person.
--
-- NOT HERE, on purpose (each is its own decision):
--   * Tenny's Golden Eye admin login (video@midasmediafirm.com): user_profiles.role, and the "Admin and Investor Task Access"
--     policy, which names video@ by address. Commented lines at the bottom.
--   * Tenny's access in GHL, Make, Meta, Supabase and GitHub: see the "Tenny handoff inventory" doc.
--
-- Run in the SQL Editor. Re-runnable. Plain ASCII on purpose.

begin;

update public.notification_routes
   set recipients = array['Aidan'], updated_at = now()
 where alert_key in ('daily_pull_check', 'meta_sync_check');

update public.admin_alert_recipients
   set active = false
 where lower(name) = 'tenny';

commit;

-- Check (shows who each alert would go to, without texting):
--   select alert_key, recipients, notification_recipients(alert_key) ->> 'to' as to_numbers from notification_routes;
--   select daily_pull_check(false) ->> 'to', meta_sync_check(false) ->> 'to';
--   select name, active from admin_alert_recipients;
--
-- Undo:
--   update notification_routes set recipients = array['Tenny'] where alert_key in ('daily_pull_check', 'meta_sync_check');
--   update admin_alert_recipients set active = true where lower(name) = 'tenny';
--
-- Later, separately, when Aidan says so: Tenny's Golden Eye admin login.
--   update user_profiles set role = 'client' where lower(email) = 'video@midasmediafirm.com';
--   (and re-create "Admin and Investor Task Access" without video@, keeping the task_key rule from delegation_projects.sql)
