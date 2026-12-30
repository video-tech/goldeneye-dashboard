// Runs alerts_to_aidan.sql twice in PGlite on stub tables: both routes go to Aidan, Tenny's alert row is switched off (not
// deleted), Aidan's stays on, nothing else changes.   PGLITE_DIR=/path/to/dir node supabase/sql/alerts_to_aidan.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const SQL = fs.readFileSync(path.join(here, 'alerts_to_aidan.sql'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };
const db = new PGlite();
await db.exec(`
  create table notification_routes (alert_key text primary key, recipients text[], active boolean default true, updated_at timestamptz);
  create table admin_alert_recipients (id bigint generated always as identity, name text, phone text, active boolean);
  insert into notification_routes values ('daily_pull_check', '{Tenny}', true, null), ('meta_sync_check', '{Tenny}', true, null), ('other', '{Tenny}', true, null);
  insert into admin_alert_recipients (name, phone, active) values ('Tenny', '1', true), ('Aidan', '2', true);`);
await db.exec(SQL); await db.exec(SQL);
const routes = Object.fromEntries((await db.query(`select alert_key, recipients from notification_routes`)).rows.map((r) => [r.alert_key, r.recipients.join()]));
ok(routes.daily_pull_check === 'Aidan' && routes.meta_sync_check === 'Aidan', 'both routes to Aidan');
ok(routes.other === 'Tenny', 'other routes untouched');
const rec = Object.fromEntries((await db.query(`select name, active from admin_alert_recipients`)).rows.map((r) => [r.name, r.active]));
ok(rec.Tenny === false && rec.Aidan === true, 'Tenny off, Aidan on');
ok((await db.query(`select count(*)::int n from admin_alert_recipients`)).rows[0].n === 2, 'nothing deleted');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
