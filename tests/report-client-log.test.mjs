// The client log in the weekly report: which entries are offered, ticked, and how they reach the prompt.
//   node tests/report-client-log.test.mjs
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = fs.readFileSync(new URL('../body.html', import.meta.url), 'utf8');
const piece = (from, to) => { const i = src.indexOf(from), j = src.indexOf(to, i); if (i < 0 || j < 0) throw new Error('missing ' + from); return src.slice(i, j); };
const dates = piece('function adFactsYmd(d)', 'function adFactsDenverDay') + piece('function adFactsDenverDay', '\n}\n') + '\n}\n';
const code = piece('const CLIENT_LOG_KIND', '// The ticked entries, only when') + piece('// The ticked entries, only when', '\n// ----');

// A tiny stand-in for the page: the box, its checkboxes, and the globals the code reads
const box = { style: { display: 'none' }, innerHTML: '' };
const picks = () => [...box.innerHTML.matchAll(/<input type="checkbox" class="rpt-log-pick" data-log-id="([^"]+)" data-log-group="([^"]+)"( checked)?/g)]
    .map(m => ({ checked: !!m[3], dataset: { logId: m[1], logGroup: m[2] } }));
let tickOverride = null;
const document = {
    getElementById: (id) => id === 'rpt-client-log' ? box : null,
    querySelectorAll: () => tickOverride || picks(),
};
let rows = [], fail = false;
const supabaseClient = { from: () => { const q = { select: () => q, eq: () => q, order: () => q, limit: () => Promise.resolve(fail ? { data: null, error: { message: 'relation does not exist' } } : { data: rows, error: null }) }; return q; } };
const state = { role: 'admin', account: 'Acme Builders' };
const env = new Function('document', 'supabaseClient', 'state', 'escapeAttr', 'normalize', 'globalClientsData', 'dateRangeFor',
    `let currentUserRole = state.role; let cSelectedAccount = state.account; const cDateRange = 'x', cCustomStart = null, cCustomEnd = null;
     ${dates}${code}
     return { clientLogReportItems, clientLogLeaks, renderReportClientLog, pickedClientLogItems, buildReportClientLogBlock };`)(
    document, supabaseClient, state,
    (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''),
    [{ id: 'u1', name: 'Acme Builders' }, { id: 'u2', name: 'Sunset Design Build' }, { id: 'u3', name: 'test' }, { id: 'u4', name: 'Midas Media' }],
    () => ({ s: new Date(2026, 11, 21), e: new Date(2026, 11, 27) }));

let passed = 0, failed = 0;
const check = (name, ok) => { ok ? passed++ : (failed++, console.log('FAIL', name)); };
const at = (ymd, hour = 18) => `${ymd}T${String(hour).padStart(2, '0')}:00:00Z`;   // 18:00 UTC is midday in Denver
const e = (id, type, ymd, summary, closes = null, hour) => ({ id, entry_type: type, created_at: at(ymd, hour), summary, closes_entry_id: closes });

rows = [
    e(1, 'decision', '2026-12-22', 'Agreed to pause the kitchen ads over Christmas'),
    e(2, 'update', '2026-12-10', 'Old update before the period'),
    e(3, 'promise', '2026-12-01', 'Send the new before-and-after video ads'),
    e(4, 'promise', '2026-12-15', 'Fix the booking page'),
    e(5, 'closed', '2026-12-23', 'Booking page fixed and tested', 4),
    e(6, 'waiting_on_client', '2026-12-18', 'Photos of the last three jobs'),
    e(7, 'waiting_on_client', '2026-12-19', 'Their logo file'),
    e(8, 'closed', '2026-12-24', 'Logo received', 7),
    e(9, 'request', '2026-12-22', 'Asked if we can add Provo to the ads'),
    e(10, 'fyi', '2026-12-23', 'Owner is out until Jan 5'),
    e(11, 'update', '2026-12-24', 'Launched the winter offer at 20 dollars a day'),
    e(12, 'correction', '2026-12-25', 'Launched the winter offer', 11),
    e(13, 'promise', '2026-12-29', 'Promise made after the period'),
    e(14, 'update', '2026-12-28', 'Midnight edge, Denver Dec 27', null, 5),   // 05:00 UTC Dec 28 = 22:00 Dec 27 in Denver
    e(15, 'waiting_on_client', '2026-12-05', 'Their GHL login'),
    e(16, 'closed', '2026-12-30', 'Login came in after the period', 15),
];
const items = env.clientLogReportItems(rows, '2026-12-21', '2026-12-27');
const byId = Object.fromEntries(items.map(i => [i.id, i]));

check('decision in the period, ticked, what happened', byId[1]?.group === 'happened' && byId[1].on);
check('update before the period left out', !byId[2]);
check('old promise still open is offered', byId[3]?.group === 'promise' && byId[3].on);
check('promise closed in the period is not "to do"', !byId[4]);
check('its close is a ticked "done"', byId[5]?.group === 'happened' && byId[5].on && byId[5].kind === 'Done');
check('open waiting item goes to need', byId[6]?.group === 'need' && byId[6].on);
check('waiting item closed in the period is not asked again', !byId[7]);
check('its close is offered unticked', byId[8]?.group === 'other' && !byId[8].on);
check('client request offered unticked', byId[9]?.group === 'other' && !byId[9].on);
check('fyi offered unticked', byId[10] && !byId[10].on);
check('a corrected entry uses the correction', byId[11]?.summary === 'Launched the winter offer' && !items.some(i => /20 dollars/.test(i.summary)));
check('correction not listed on its own', !byId[12]);
check('promise after the period left out', !byId[13]);
check('Denver day decides the edge', byId[14]?.date === '2026-12-27');
check('closed after the period still open on the end date', byId[15]?.group === 'need');
check('close after the period not shown', !byId[16]);
check('sorted by date', items.map(i => i.date).join() === [...items.map(i => i.date)].sort().join());

// The box
await env.renderReportClientLog();
check('box shown', box.style.display === '');
check('entries escaped', !box.innerHTML.includes('<script'));
check('untick text explains', box.innerHTML.includes('Untick anything'));
const picked = env.pickedClientLogItems('Acme Builders', new Date(2026, 11, 21), new Date(2026, 11, 27));
check('ticked by default only', picked.every(i => i.on) && picked.some(i => i.id === '6') && !picked.some(i => i.id === '9'));
check('other dates give nothing', env.pickedClientLogItems('Acme Builders', new Date(2026, 11, 14), new Date(2026, 11, 20)).length === 0);
check('other client gives nothing', env.pickedClientLogItems('Sunset Design Build', new Date(2026, 11, 21), new Date(2026, 11, 27)).length === 0);
tickOverride = picks().map(p => p.dataset.logId === '1' ? { ...p, checked: false } : p.dataset.logId === '9' ? { ...p, checked: true } : p);
const repicked = env.pickedClientLogItems('Acme Builders', new Date(2026, 11, 21), new Date(2026, 11, 27));
check('unticking drops it, ticking adds it', !repicked.some(i => i.id === '1') && repicked.some(i => i.id === '9'));
tickOverride = null;

const block = env.buildReportClientLogBlock(picked);
check('block has the three parts', block.includes('WHAT HAPPENED THIS PERIOD') && block.includes('STILL TO DO FOR THEM') && block.includes('WHAT WE NEED FROM THEM'));
check('waiting item in need part', block.split('WHAT WE NEED FROM THEM')[1].includes('Photos of the last three jobs'));
check('unticked text never in the block', !block.includes('Provo') && !block.includes('Jan 5'));
check('empty pick, empty block', env.buildReportClientLogBlock([]) === '');

rows = [];
await env.renderReportClientLog();
check('nothing logged says so', box.style.display === '' && box.innerHTML.includes('Nothing in the client log'));
fail = true;
await env.renderReportClientLog();
check('missing table hides the box', box.style.display === 'none');
fail = false;
check('admins only', code.includes("if (currentUserRole !== 'admin' || cSelectedAccount === 'ALL') { box.style.display = 'none'; return; }"));

// Leaks
const others = ['Acme Builders', 'Sunset Design Build', 'test', 'Midas Media'];
check('team name caught', env.clientLogLeaks('KJ sent the video', 'Acme Builders', others).includes('KJ'));
check('bot name caught', env.clientLogLeaks('Phylax noted it', 'Acme Builders', others).includes('Phylax'));
check('another client caught', env.clientLogLeaks('Like we did for Sunset Design Build', 'Acme Builders', others).includes('Sunset Design Build'));
check('own name, short names, Midas and plain words pass', env.clientLogLeaks('Acme Builders: we will test the van at Midas Media', 'Acme Builders', others).length === 0);

// Wiring in generateReport and the page
check('box in the pop-up', body.includes('id="rpt-client-log"'));
check('drawn when the pop-up opens', /renderLeadsCheck\(\);\n\s*renderReportClientLog\(\);/.test(src));
check('block in the prompt', src.includes('${leadsCheckBlock}${clientLogBlock}'));
check('need section only with need items', src.includes("const needSectionTemplate = needItems.length ?"));
check('need marker filled by code', src.includes('finalHtml.split(NEED_MARKER).join(needBlocks)'));
check('missing need entries trigger the retry', src.includes('f.needShort ?'));
check('open promises reach working_on', src.includes('then every STILL TO DO FOR THEM item from the'));
check('leak warning before send', src.includes('clientLogLeaks(plain, cSelectedAccount'));
check('picked entries saved with the notes', src.includes('From the client log:'));
check('details never selected', !code.includes("'id, created_at, entry_type, summary, closes_entry_id, details") && code.includes(".select('id, created_at, entry_type, summary, closes_entry_id')"));

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
