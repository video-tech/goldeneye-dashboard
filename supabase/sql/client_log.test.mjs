// Runs supabase/sql/client_log.sql (twice) and the real rename_client.sql in PGlite, and checks who can read and add
// log entries, that nobody can edit, delete or wipe one, and that a rename moves the name and logs "Renamed from".
//   PGLITE_DIR=/path/to/dir node supabase/sql/client_log.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PGLITE_DIR) { console.log('Set PGLITE_DIR to a folder with @electric-sql/pglite installed.'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);

const LOG_SQL = fs.readFileSync(path.join(here, 'client_log.sql'), 'utf8');
const RENAME_SQL = fs.readFileSync(path.join(here, 'rename_client.sql'), 'utf8');

// Every table rename_client.sql touches, built from the file itself so the test can't fall behind it.
function renameTables() {
    const cols = {};
    for (const m of RENAME_SQL.matchAll(/update\s+([a-z0-9_]+)\s+(?:[a-z]\s+)?set\s+([a-z_]+)/g)) {
        if (['clients', 'client_log'].includes(m[1])) continue;
        (cols[m[1]] ||= new Set()).add(m[2]);
    }
    return Object.entries(cols).map(([t, c]) => `create table ${t} (${[...c].map(x => `${x} ${x === 'client_access' ? 'jsonb' : 'text'}`).join(', ')});`).join('\n');
}

async function fresh({ withLog = true, logSql = LOG_SQL } = {}) {
    const db = new PGlite();
    await db.exec(`
        create role anon nologin; create role authenticated nologin;
        create schema auth;
        create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
        create function auth.email() returns text language sql stable as $$ select auth.jwt() ->> 'email' $$;
        grant usage on schema auth, public to anon, authenticated;
        alter default privileges in schema public grant all on tables to anon, authenticated;
        alter default privileges in schema public grant all on sequences to anon, authenticated;
        create table user_profiles (email text, role text);
        -- the live definition (supabase dump 2026-12-28)
        create function current_user_is_admin() returns boolean language sql stable security definer set search_path to 'public' as $$
            select exists (select 1 from user_profiles p where lower(p.email) = lower(coalesce((auth.jwt() ->> 'email'), '')) and p.role = 'admin') $$;
        create table clients (id uuid primary key default gen_random_uuid(), name text);
        ${renameTables()}
        insert into user_profiles values ('info@midasmediafirm.com', 'admin'), ('client@acme.com', 'client');
        insert into clients (name) values ('PANDEN Construction'), ('Red Valley');
    `);
    if (withLog) { await db.exec(logSql); await db.exec(logSql); }
    await db.exec(RENAME_SQL);
    return db;
}

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };
const tryQ = async (db, q, p) => { try { const r = await db.query(q, p); return { rows: r.rows, n: r.affectedRows }; } catch (e) { return { error: e.message }; } };
async function as(db, email, q, p) {
    await db.exec(`set role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ email })}', false);`);
    try { return await tryQ(db, q, p); } finally { await db.exec(`reset role; select set_config('request.jwt.claims', '', false);`); }
}
const anon = async (db, q) => { await db.exec('set role anon'); try { return await tryQ(db, q); } finally { await db.exec('reset role'); } };
const id = async (db, name) => (await db.query('select id from clients where name = $1', [name])).rows[0].id;
const add = (db, email, cid, name, type, summary, closes = null) => as(db, email,
    `insert into client_log (client_id, client_name, entry_type, summary, source, written_by, closes_entry_id) values ($1, $2, $3, $4, 'manual', 'test', $5) returning id`,
    [cid, name, type, summary, closes]);
const count = async (db, email, from = 'client_log') => {
    const r = await as(db, email, `select count(*)::int n from ${from}`);
    return r.error ? r.error : r.rows[0].n;
};

async function run(logSql = LOG_SQL) {
    const db = await fresh({ logSql });
    const P = await id(db, 'PANDEN Construction'), R = await id(db, 'Red Valley');
    const r = { };

    // Who can add and read
    const a = await add(db, 'kj@midasmediafirm.com', P, 'PANDEN Construction', 'promise', 'New creative by Friday');
    r.kjAdds = !a.error && a.rows.length === 1;
    const first = a.rows?.[0]?.id;
    r.clientCantAdd = !!(await add(db, 'client@acme.com', P, 'PANDEN Construction', 'fyi', 'sneaky')).error;
    r.investorSeesNone = (await count(db, 'alpha@pandenconstruction.com')) === 0;
    r.clientSeesNone = (await count(db, 'client@acme.com')) === 0 && (await count(db, 'client@acme.com', 'client_log_open')) === 0;
    r.lookalikeSeesNone = (await count(db, 'x@sub.midasmediafirm.com')) === 0;
    r.adminSeesOpen = (await count(db, 'info@midasmediafirm.com', 'client_log_open')) === 1;
    r.anonRefused = !!(await anon(db, 'select count(*) from client_log')).error;

    // Nobody edits, deletes or wipes
    r.adminCantEdit = !!(await as(db, 'info@midasmediafirm.com', `update client_log set summary = 'changed'`)).error
        || (await as(db, 'info@midasmediafirm.com', `update client_log set summary = 'changed'`)).n === 0;
    r.adminCantDelete = !!(await as(db, 'info@midasmediafirm.com', 'delete from client_log')).error
        || (await as(db, 'info@midasmediafirm.com', 'delete from client_log')).n === 0;
    r.cantTruncate = !!(await as(db, 'info@midasmediafirm.com', 'truncate client_log')).error;
    r.ownerCantEdit = !!(await tryQ(db, `update client_log set summary = 'changed'`)).error;
    r.ownerCantDelete = !!(await tryQ(db, 'delete from client_log')).error;
    r.ownerCantTruncate = !!(await tryQ(db, 'truncate client_log')).error;
    r.ownerCantRenameWrong = !!(await tryQ(db, `update client_log set client_name = 'Someone Else'`)).error;
    r.ownerCantSneakEdit = !!(await tryQ(db, `update client_log set client_name = 'PANDEN Builders', summary = 'changed'`)).error;
    r.ownerCantMoveClient = !!(await tryQ(db, `update client_log set client_id = $1, client_name = 'Red Valley'`, [R])).error;

    // Closing
    r.closeWorks = !(await add(db, 'kj@midasmediafirm.com', P, 'PANDEN Construction', 'closed', 'Creative delivered', first)).error
        && (await count(db, 'info@midasmediafirm.com', 'client_log_open')) === 0;
    r.closeNeedsTarget = !!(await add(db, 'kj@midasmediafirm.com', P, 'PANDEN Construction', 'closed', 'done')).error;

    // Renames
    await add(db, 'kj@midasmediafirm.com', R, 'Red Valley', 'request', 'Send footage');
    r.nonAdminCantRename = !!(await as(db, 'kj@midasmediafirm.com', `select rename_client('PANDEN Construction', 'PANDEN Builders')`)).error;
    const ren = await as(db, 'info@midasmediafirm.com', `select rename_client('PANDEN Construction', 'PANDEN Builders')`);
    r.renameWorks = !ren.error;
    if (ren.error) console.log('  rename error:', ren.error);
    const names = (await db.query(`select distinct client_name from client_log where client_id = $1`, [P])).rows.map(x => x.client_name);
    r.logFollowsRename = names.length === 1 && names[0] === 'PANDEN Builders';
    const note = (await db.query(`select * from client_log where client_id = $1 and source = 'goldeneye'`, [P])).rows;
    r.renameNoted = note.length === 1 && note[0].summary === 'Renamed from PANDEN Construction to PANDEN Builders'
        && note[0].entry_type === 'fyi' && note[0].written_by === 'info@midasmediafirm.com';
    r.otherClientUntouched = (await db.query(`select client_name from client_log where client_id = $1`, [R])).rows.every(x => x.client_name === 'Red Valley')
        && (await db.query(`select count(*)::int n from client_log where client_id = $1 and source = 'goldeneye'`, [R])).rows[0].n === 0;
    r.summariesKept = (await db.query(`select summary from client_log where client_id = $1 order by id`, [P])).rows.map(x => x.summary).join('|')
        === 'New creative by Friday|Creative delivered|Renamed from PANDEN Construction to PANDEN Builders';
    r.lockStillOnAfterRename = !!(await tryQ(db, `update client_log set summary = 'changed'`)).error;

    // A rename still works on a database that hasn't run client_log.sql yet
    const bare = await fresh({ withLog: false });
    await bare.exec(`select set_config('request.jwt.claims', '{"email":"info@midasmediafirm.com"}', false)`);
    r.renameWithoutLog = !(await tryQ(bare, `select rename_client('Red Valley', 'Red Valley Construction')`)).error
        && (await bare.query(`select count(*)::int n from clients where name = 'Red Valley Construction'`)).rows[0].n === 1;
    return r;
}

const real = await run();
for (const [k, v] of Object.entries(real)) ok(v, k);

// Breakages the checks above must catch
const breakages = [
    ['lock ignores what else changed', s => s.replace(`and (to_jsonb(new) - 'client_name') = (to_jsonb(old) - 'client_name')`, '')],
    ['lock ignores the client row', s => s.replace(`if exists (select 1 from public.clients c where c.id = new.client_id and c.name = new.client_name) then`, 'if true then')],
    ['open view ignores access', s => s.replace('with (security_invoker = true) ', '')],
    ['truncate left to authenticated', s => s.replace('revoke update, delete, truncate on public.client_log from authenticated;', 'revoke update, delete on public.client_log from authenticated;').replace(/drop trigger if exists client_log_no_truncate[\s\S]*?execute function public\.client_log_block_changes\(\);/, '')],
];
let caught = 0;
for (const [name, mutate] of breakages) {
    const m = mutate(LOG_SQL);
    if (m === LOG_SQL) { console.log('BREAKAGE DID NOT APPLY:', name); continue; }
    const res = await run(m);
    if (Object.values(res).some(v => !v)) caught++; else console.log('NOT CAUGHT:', name);
}

console.log(`${pass} passed, ${fail} failed; ${caught} of ${breakages.length} breakages caught`);
process.exit(fail || caught < breakages.length ? 1 : 0);
