// Runs the real client_cadence.sql, then touchpoint_email_feed.sql (twice), in PGlite: sent emails match the right clients
// by exact address or company domain, free domains, our own domain, the excluded list, archived clients and Midas never match,
// a message re-sent logs nothing new, the secret is required, and the cadence status sees the logged email.
//   PGLITE_DIR=/path/to/dir node supabase/sql/touchpoint_email_feed.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);
const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
const CADENCE = read('client_cadence.sql'), FEED = read('touchpoint_email_feed.sql');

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
        create table client_contacts (client_name text, contact_name text, email text);
        create table daily_reports (date date, ad_account_id text, "Leads" int, spend numeric);
        insert into clients (name, status, client_email) values
            ('PANDEN Construction', 'active', 'alpha@pandenconstruction.com, estimates@pandenconstruction.com'),
            ('Caliber Cabinets', 'active', E'calibercabinets.utah@gmail.com\\r\\n'),
            ('Old Client', 'archived', 'old@oldclient.com'),
            ('Midas Media', 'active', 'video@midasmediafirm.com'),
            ('Two Gmail Co', 'active', 'someone@gmail.com');
        insert into client_contacts values
            ('Caliber Cabinets', 'Maddy', 'madisonthurgood17@gmail.com'),
            ('PANDEN Construction', 'Ryan', 'Ryan@PandenConstruction.com ');
    `);
    await db.exec(CADENCE);
    await db.exec(feed); await db.exec(feed);
    return db;
}
const secretOf = async (db) => (await db.query(`select decrypted_secret s from vault.decrypted_secrets where name = 'touchpoint_ingest_secret'`)).rows[0]?.s;
const log = async (db, msgs, secret) => (await db.query(`select log_sent_emails($1::jsonb, $2) r`, [JSON.stringify(msgs), secret])).rows[0].r;
const rows = async (db) => (await db.query(`select c.name, t.channel, t.source, t.source_ref, t.written_by from client_touchpoints t join clients c on c.id = t.client_id order by c.name, t.source_ref`)).rows;
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

async function run(feed = FEED) {
    const r = {};
    const db = await fresh(feed);
    const secret = await secretOf(db);
    r.secretMade = typeof secret === 'string' && secret.length >= 60;
    r.secretKeptOnRerun = (await db.query(`select count(*)::int n from vault.secrets where name = 'touchpoint_ingest_secret'`)).rows[0].n === 1;

    let refused = false;
    try { await log(db, [{ id: 'x', sent_at: ago(1), to: ['estimates@pandenconstruction.com'] }], 'wrong'); } catch (e) { refused = /refused/.test(e.message); }
    r.wrongSecretRefused = refused;
    refused = false;
    try { await log(db, [{ id: 'x', sent_at: ago(1), to: ['estimates@pandenconstruction.com'] }], null); } catch (e) { refused = /refused/.test(e.message); }
    r.missingSecretRefused = refused;
    r.nothingLoggedWhenRefused = (await rows(db)).length === 0;

    const msgs = [
        { id: 'm1', sent_at: ago(3), to: ['estimates@pandenconstruction.com'] },                     // exact, PANDEN
        { id: 'm2', sent_at: ago(2), to: ['newguy@pandenconstruction.com'] },                        // company domain, PANDEN
        { id: 'm3', sent_at: ago(2), to: ['madisonthurgood17@gmail.com'], cc: ['info@midasmediafirm.com'] }, // contact email, Caliber
        { id: 'm4', sent_at: ago(1), to: ['CaliberCabinets.Utah@gmail.com'] },                       // client_email with hidden \r\n, case
        { id: 'm5', sent_at: ago(1), to: ['stranger@gmail.com'] },                                   // free domain: no match
        { id: 'm6', sent_at: ago(1), to: ['alpha@pandenconstruction.com'] },                         // excluded: no match
        { id: 'm7', sent_at: ago(1), to: ['old@oldclient.com'] },                                    // archived: no match
        { id: 'm8', sent_at: ago(1), to: ['info@midasmediafirm.com'] },                              // to ourselves: no match
        { id: 'm9', sent_at: ago(1), to: ['video@midasmediafirm.com'] },                             // Midas client: no match
        { id: 'm10', sent_at: ago(1), to: ['ryan@pandenconstruction.com', 'madisonthurgood17@gmail.com'] }, // two clients
    ];
    const res = await log(db, msgs, secret);
    const got = await rows(db);
    const refs = got.map((x) => x.name + ':' + x.source_ref.split(':')[0]);
    r.resultCounts = res.ok === true && res.messages === 10 && res.logged === 6;
    r.exactMatch = refs.includes('PANDEN Construction:m1');
    r.domainMatch = refs.includes('PANDEN Construction:m2');
    r.contactMatch = refs.includes('Caliber Cabinets:m3');
    r.hiddenWhitespaceMatch = refs.includes('Caliber Cabinets:m4');
    r.twoClientsTwoRows = refs.includes('PANDEN Construction:m10') && refs.includes('Caliber Cabinets:m10');
    r.noFreeDomain = !refs.some((x) => x.endsWith(':m5')) && !refs.some((x) => x.startsWith('Two Gmail Co'));
    r.noExcluded = !refs.some((x) => x.endsWith(':m6'));
    r.noArchived = !refs.some((x) => x.startsWith('Old Client'));
    r.noOwnDomain = !refs.some((x) => x.endsWith(':m8') || x.endsWith(':m9'));
    r.rowShape = got.every((x) => x.channel === 'email' && x.source === 'gmail' && x.written_by === 'n8n');

    const again = await log(db, msgs, secret);
    r.resendLogsNothing = again.logged === 0 && (await rows(db)).length === 6;

    let bad = false;
    try { await log(db, [{ id: 'f', sent_at: new Date(Date.now() + 86400e3).toISOString(), to: ['estimates@pandenconstruction.com'] }], secret); } catch (e) { bad = true; }
    r.futureIgnored = !bad && (await rows(db)).length === 6;

    const st = (await db.query(`select client_name, last_email_at from client_cadence_status() where client_name = 'Caliber Cabinets'`)).rows[0];
    r.cadenceSeesEmail = st && st.last_email_at !== null;

    const anonCan = (await db.query(`select has_function_privilege('anon', 'public.log_sent_emails(jsonb, text)', 'execute') a`)).rows[0].a;
    r.anonCanCallWithSecret = anonCan === true;
    const anonTable = (await db.query(`select has_table_privilege('anon', 'public.touchpoint_excluded_addresses', 'select') a`)).rows[0].a;
    r.anonCantReadExcluded = anonTable === false;
    await db.close();
    return r;
}

const base = await run();
for (const [k, v] of Object.entries(base)) ok(v, k);

// Breakages: each must make at least one check fail.
const breaks = {
    'secret not checked': FEED.replace("coalesce(v_given, '') <> v_secret", 'false'),
    'free domains match': FEED.replace("'gmail.com', 'googlemail.com',", "'googlemail.com',"),
    'excluded list ignored': FEED.replace("and addr not in (select address from touchpoint_excluded_addresses)", ''),
    'archived clients count': FEED.replace("where c.status = 'active' and", 'where'),
    'no dedupe': FEED.replace("id || ':' || client_id::text", "id || ':' || client_id::text || ':' || clock_timestamp()::text"),
    'whitespace not stripped': FEED.replace("regexp_replace(coalesce(c.client_email, ''), '\\s', '', 'g')", "coalesce(c.client_email, '')"),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === FEED) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = await run(src); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
