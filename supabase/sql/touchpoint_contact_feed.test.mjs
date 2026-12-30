// Runs the real client_cadence.sql, touchpoint_email_feed.sql, then touchpoint_contact_feed.sql (twice), in PGlite:
// texts and calls match clients by the last 10 digits of a contact or business phone, or an exact email; short codes,
// excluded numbers, archived clients, Midas and unknown numbers never match; a group text logs one row per client;
// re-sending logs nothing new; the secret is required; and the cadence status sees the logged text and call.
//   PGLITE_DIR=/path/to/dir node supabase/sql/touchpoint_contact_feed.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const CADENCE = read('client_cadence.sql'), EMAIL = read('touchpoint_email_feed.sql'), FEED = read('touchpoint_contact_feed.sql');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

async function fresh(feed = FEED) {
    const db = new PGlite();
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
        create function auth.email() returns text language sql stable as $$ select null::text $$;
        create function current_user_is_admin() returns boolean language sql stable as $$ select false $$;
        create schema vault;
        create table vault.secrets (name text primary key, secret text, description text);
        create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets;
        create function vault.create_secret(p_secret text, p_name text, p_description text default null) returns void language sql as
            $$ insert into vault.secrets values (p_name, p_secret, p_description) $$;
        create table clients (id uuid primary key default gen_random_uuid(), name text, status text, client_email text,
                              ad_account_id text, contract_start_date text, created_at timestamptz default now());
        create table client_contacts (client_name text, contact_name text, email text, phone text);
        create table client_profiles (client_name text primary key, business_phone text);
        create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
        insert into clients (name, status, client_email) values
            ('PANDEN Construction', 'active', 'alpha@pandenconstruction.com'),
            ('Caliber Cabinets', 'active', 'calibercabinets.utah@gmail.com'),
            ('Old Client', 'archived', 'old@oldclient.com'),
            ('Midas Media', 'active', 'video@midasmediafirm.com');
        insert into client_contacts values
            ('Caliber Cabinets', 'Alex', 'alex@caliber.example', '(801) 709-4995'),
            ('PANDEN Construction', 'Ryan', null, '801-400-1081'),
            ('PANDEN Construction', 'Dan', null, '8017552527'),
            ('Old Client', 'Ghost', null, '8015550100'),
            ('Midas Media', 'Us', null, '3854622777');
        insert into client_profiles values ('Caliber Cabinets', '+1 801 555 0199');
    `);
    await db.exec(CADENCE);
    await db.exec(EMAIL);
    await db.exec(feed); await db.exec(feed);
    return db;
}
const secretOf = async (db) => (await db.query(`select decrypted_secret s from vault.decrypted_secrets where name = 'touchpoint_ingest_secret'`)).rows[0]?.s;
const log = async (db, ev, secret) => (await db.query(`select log_contact_events($1::jsonb, $2) r`, [JSON.stringify(ev), secret])).rows[0].r;
const rows = async (db) => (await db.query(`select c.name, t.channel, t.source, t.source_ref from client_touchpoints t join clients c on c.id = t.client_id order by c.name, t.source_ref`)).rows;
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

async function run(feed = FEED) {
    const r = {};
    const db = await fresh(feed);
    const secret = await secretOf(db);

    let refused = false;
    try { await log(db, [{ id: 'x', at: ago(1), channel: 'text', source: 'imessage', handles: ['8014001081'] }], 'nope'); } catch (e) { refused = /refused/.test(e.message); }
    r.wrongSecretRefused = refused;
    r.nothingLoggedWhenRefused = (await rows(db)).length === 0;

    const ev = [
        { id: 't1', at: ago(5), channel: 'text', source: 'imessage', handles: ['+18014001081'] },          // PANDEN contact, +1 format
        { id: 't2', at: ago(4), channel: 'text', source: 'imessage', handles: ['8017094995'] },            // Caliber contact, formatted in table
        { id: 't3', at: ago(4), channel: 'text', source: 'imessage', handles: ['Alex@Caliber.example'] },  // exact email, case
        { id: 't4', at: ago(3), channel: 'text', source: 'ghl', handles: ['(801) 555-0199'] },             // business phone
        { id: 't5', at: ago(3), channel: 'text', source: 'imessage', handles: ['8017552527'] },            // excluded (Dan)
        { id: 't6', at: ago(3), channel: 'text', source: 'imessage', handles: ['8015550100'] },            // archived client
        { id: 't7', at: ago(3), channel: 'text', source: 'imessage', handles: ['3854622777'] },            // Midas itself
        { id: 't8', at: ago(3), channel: 'text', source: 'imessage', handles: ['22395'] },                 // short code
        { id: 't9', at: ago(2), channel: 'text', source: 'imessage', handles: ['8014001081', '8017094995', '9999999999'] }, // group text, two clients
        { id: 'c1', at: ago(1), channel: 'call', source: 'ghl', handles: ['+1 801 400 1081'] },            // call, PANDEN
        { id: 't10', at: ago(1), channel: 'text', source: 'imessage', handles: ['someone@caliber.example'] }, // no domain matching
        { id: 'bad', at: ago(1), channel: 'fax', source: 'imessage', handles: ['8014001081'] },             // unknown channel ignored
    ];
    const res = await log(db, ev, secret);
    const got = await rows(db);
    const refs = got.map((x) => x.name + ':' + x.source_ref.split(':')[0]);
    r.counts = res.ok === true && res.events === 12 && res.logged === 7;
    r.plusOneFormat = refs.includes('PANDEN Construction:t1');
    r.formattedContact = refs.includes('Caliber Cabinets:t2');
    r.exactEmail = refs.includes('Caliber Cabinets:t3');
    r.businessPhone = refs.includes('Caliber Cabinets:t4');
    r.groupTwoRows = refs.includes('PANDEN Construction:t9') && refs.includes('Caliber Cabinets:t9');
    r.callLogged = got.some((x) => x.source_ref.startsWith('c1:') && x.channel === 'call' && x.source === 'ghl');
    r.noExcluded = !refs.some((x) => x.endsWith(':t5'));
    r.noArchived = !refs.some((x) => x.startsWith('Old Client'));
    r.noMidas = !refs.some((x) => x.startsWith('Midas Media'));
    r.noShortCode = !refs.some((x) => x.endsWith(':t8'));
    r.noDomainMatch = !refs.some((x) => x.endsWith(':t10'));
    r.noBadChannel = !refs.some((x) => x.endsWith(':bad'));

    const again = await log(db, ev, secret);
    r.resendLogsNothing = again.logged === 0 && (await rows(db)).length === 7;

    const st = (await db.query(`select last_text_at, last_call_at from client_cadence_status() where client_name = 'PANDEN Construction'`)).rows[0];
    r.cadenceSeesTextAndCall = st && st.last_text_at !== null && st.last_call_at !== null;
    r.anonCanCall = (await db.query(`select has_function_privilege('anon', 'public.log_contact_events(jsonb, text)', 'execute') a`)).rows[0].a === true;
    await db.close();
    return r;
}

const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);

const breaks = {
    'secret not checked': FEED.replace("coalesce(v_given, '') <> v_secret", 'false'),
    'excluded list ignored': FEED.replace("select * from usable where key not in (select address from touchpoint_excluded_addresses)", 'select * from usable'),
    'archived clients count': FEED.replace("where c.status = 'active' and", 'where'),
    'no dedupe': FEED.replace("id || ':' || client_id::text", "id || ':' || client_id::text || ':' || clock_timestamp()::text"),
    'country code kept': FEED.replace("else right(regexp_replace(handle, '\\D', '', 'g'), 10) end as key", "else regexp_replace(handle, '\\D', '', 'g') end as key"),
    'business phone ignored': FEED.replace("from active a join client_profiles p on p.client_name = a.name", "from active a join client_profiles p on false"),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === FEED) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = await run(src); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
