// The weekly report names ads by what they show, never by our internal ad names.  node tests/report-ad-descriptions.test.mjs
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const code = src.slice(src.indexOf('const AD_FACTS_MAX_CHANGES'), src.indexOf('// Leads check (2026-11-09)'));

const tables = {};
const query = (name) => {
    let rows = tables[name] || [];
    const q = {
        select: () => q, eq: () => q, gte: () => q, lt: () => q, lte: () => q, order: () => q, limit: () => q,
        in: (col, list) => { rows = rows.filter(r => list.includes(r[col])); return q; },
        range: () => q,
        then: (ok) => ok(tables.fail === name ? { data: null, error: { message: 'no' } } : { data: rows, error: null }),
    };
    return q;
};
const env = new Function('stripSlashEscapes', 'globalClientsData', 'normalize', 'normalizeAccountId', 'supabaseClient',
    code + '; return { buildReportAdActivityBlock, describeAdChange };')(
    x => x, [{ name: 'Acme', ad_account_id: '1' }], x => String(x).toLowerCase(), x => x, { from: query });

const ad = (ad_id, spend, leads) => ({ date: '2026-12-20', ad_id, ad_name: 'SECRET ' + ad_id, adset_id: 's1', campaign_id: 'c1', spend, leads });
tables.meta_ad_daily = [ad('a', 10, 1), ad('b', 20, 1), ad('c', 5, 0), ad('d', 3, 0), ad('e', 2, 0)];
tables.meta_ad_creatives = [
    { ad_id: 'a', kind: 'video', visual_keys: ['v1'], headline: 'Free quote' },
    { ad_id: 'b', kind: 'video', visual_keys: ['v1'], headline: 'Free quote' },
    { ad_id: 'c', kind: 'video', visual_keys: ['v2'], headline: 'Free quote' },
    { ad_id: 'd', kind: 'unknown', visual_keys: ['v3'], headline: 'Call today' },
];
tables.meta_visuals = [
    { visual_key: 'v1', description: 'video showing a man on a jobsite.' },
    { visual_key: 'v2', description: 'wrong', edited_description: 'video showing a man on a jobsite' },
    { visual_key: 'v3', description: 'a guess' },
];
tables.meta_activity = [
    { significant: true, category: 'status', event_time: '2026-12-20T18:00:00Z', object_id: 'a', object_type: 'ADGROUP', object_name: 'SECRET a', extra: { new_value: 'Active' } },
    { significant: true, category: 'status', event_time: '2026-12-20T18:00:00Z', object_id: 'b', object_type: 'ADGROUP', object_name: 'SECRET b', extra: { new_value: 'Active' } },
    { significant: true, category: 'budget', event_time: '2026-12-21T18:00:00Z', object_id: 's1', object_type: 'CAMPAIGN', object_name: 'SECRET set', extra: {} },
];

let passed = 0, failed = 0;
const check = (name, ok) => { ok ? passed++ : (failed++, console.log('FAIL', name)); };
const s = new Date(2026, 11, 14), e = new Date(2026, 11, 27);
const out = await env.buildReportAdActivityBlock('Acme', s, e);

check('no internal name anywhere', !out.includes('SECRET'));
check('described with headline', out.includes('the video showing a man on a jobsite, headlined "Free quote": $30.00 spent, 2 leads, $15.00 per lead'));
check('same words, different video, kept apart', out.includes('headlined "Free quote" (version 2): $5.00 spent'));
check('unknown format uses headline only', out.includes('the ad headlined "Call today": $3.00') && !out.includes('a guess'));
check('no creative falls back', out.includes('an ad with no picture on file: $2.00'));
check('ad change described', out.includes('we turned on the ad (the video showing a man on a jobsite'));
check('copies give one line', out.split('we turned on').length === 2);
check('ad set described', out.includes('we changed the budget on an ad set running the video showing') && out.includes('and 4 other ads'));
check('admin panel keeps names', env.describeAdChange(tables.meta_activity[0], 'Kay').includes('SECRET a'));

tables.fail = 'meta_ad_creatives';
const bare = await env.buildReportAdActivityBlock('Acme', s, e);
check('failed lookup keeps the section, no names', bare.includes('EACH AD THIS PERIOD') && !bare.includes('SECRET'));

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
