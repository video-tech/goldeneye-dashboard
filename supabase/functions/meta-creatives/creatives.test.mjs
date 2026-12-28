// Run (node 22.6+): node --experimental-strip-types supabase/functions/meta-creatives/creatives.test.mjs
import { parseCreative, signatureOf, classify, baseName, cleanDescription } from './parse.ts';
import { checkAccount, syncAccounts } from './run.ts';

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

// ---- creatives, in the shapes Caliber's account returns ----
const placement = { asset_feed_spec: { images: [{ hash: 'h1' }, { hash: 'h1' }, { hash: 'h1' }], bodies: [{ text: 'What do cabinets  cost?' }], titles: [{ text: 'Cost Quiz' }] } };
const p = parseCreative(placement);
ok(p.kind === 'image' && p.visual_keys.join() === 'i:h1', 'one picture repeated per placement is one picture');
ok(p.texts.join('|') === 'cost quiz|what do cabinets cost?' && p.headline === 'Cost Quiz', 'texts normalized, headline as written');
const dof = parseCreative({ image_hash: 'h1', body: 'Know your number', title: 'What would it cost?', asset_feed_spec: { bodies: [{ text: 'Know your number' }] } });
ok(dof.visual_keys.join() === 'i:h1' && dof.texts.length === 2, 'top-level hash, repeated text once');
const vid = parseCreative({ video_id: '99', image_hash: 'cover', body: 'x' });
ok(vid.kind === 'video' && vid.visual_keys.join() === 'v:99', "a video's cover is not a second picture");
const car = parseCreative({ object_story_spec: { link_data: { child_attachments: [{ image_hash: 'a', name: 'One' }, { image_hash: 'b' }] } } });
ok(car.kind === 'carousel' && car.visual_keys.join() === 'i:a,i:b', 'carousel cards');
ok(parseCreative({ effective_object_story_id: 'P_1' }).visual_keys.join() === 'p:P_1', 'a post ad falls back to its post');
ok(parseCreative({ title: '{{product.name}}', image_hash: 'z' }).texts.length === 0, 'template placeholders are not wording');
ok(parseCreative(undefined).kind === 'unknown', 'nothing at all');
ok(signatureOf(p) === signatureOf(parseCreative({ ...placement, id: 'another creative id' })), 'a copy with a new creative id has the same signature');

ok(baseName('Image 2 - Copy 3') === 'image 2' && baseName('Calc Image 2 - Optimized - Copy - Copy 2') === 'calc image 2 - optimized', 'copy suffixes removed');

const ad = (id, keys, texts, name = id, day = id) => ({ ad_id: id, ad_name: name, created_time: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`, visual_keys: keys, texts });
const v = Object.fromEntries(classify([
    ad('9', ['i:b'], ['q'], 'Kitchen - Copy', 9),
    ad('1', ['i:a'], ['q', 'r'], 'Kitchen', 1),
    ad('2', ['i:a'], ['q'], 'Kitchen - Copy 2', 2),
    ad('3', ['i:a'], ['new words'], 'x', 3),
    ad('4', ['i:c'], ['r'], 'y', 4),
    ad('5', ['i:a', 'i:d'], ['q'], 'z', 5),
    ad('6', ['i:a', 'i:c'], ['q'], 'w', 6),
    ad('7', [], ['q'], 'n', 7),
    ad('8', ['i:e'], ['never seen'], 'm', 8),
]).map((r) => [r.ad_id, r]));
ok(v['1'].origin === 'brand_new' && !v['1'].possible_match, 'first ever ad is new');
ok(v['2'].origin === 'duplicate' && v['2'].origin_ad_id === '1', 'same picture, wording it already had');
ok(v['3'].origin === 'new_wording' && v['3'].origin_ad_id === '1', 'same picture, new wording');
ok(v['4'].origin === 'new_visual', 'new picture, old wording');
ok(v['5'].origin === 'partly_new' && v['5'].origin_ad_id === '1', 'one old picture and one new');
ok(v['6'].origin === 'recombined', 'two old pictures in a new pairing');
ok(v['7'].origin === 'unknown', 'no picture, no verdict');
ok(v['8'].origin === 'brand_new' && !v['8'].possible_match, 'new everything');
ok(v['9'].origin === 'new_visual' && v['9'].possible_match, 'a new file under an old name is flagged');

ok(cleanDescription('Photo of a green kitchen.\n') === 'photo of a green kitchen', 'description tidied');
ok(cleanDescription('x'.repeat(200)) === null && cleanDescription('') === null, 'too long or empty refused');
ok(!/[<>"]/.test(cleanDescription('photo of "a" <b>kitchen</b>')), 'no markup or quotes');

// ---- the run, against a fake Meta, model and database ----
function fakeDb(seed = {}) {
    const tables = { meta_ad_creatives: [], meta_ad_creative_history: [], meta_visuals: [], meta_creative_state: [], meta_ad_daily: [], ...seed };
    const q = (name) => {
        let filters = [], patch = null, from = 0, to = 1e9;
        const run = () => {
            const rows = tables[name].filter((r) => filters.every((f) => f(r)));
            if (patch) { rows.forEach((r) => Object.assign(r, patch)); return { data: null, error: null }; }
            return { data: rows.slice(from, to + 1).map((r) => ({ ...r })), error: null };
        };
        const b = {
            select: () => b, order: () => b,
            eq: (k, v) => (filters.push((r) => r[k] === v), b),
            gte: (k, v) => (filters.push((r) => r[k] >= v), b),
            range: (a, z) => (from = a, to = z, b),
            update: (p) => (patch = p, b),
            upsert: (rows, { onConflict, ignoreDuplicates }) => {
                const keys = onConflict.split(',');
                for (const row of [].concat(rows)) {
                    const hit = tables[name].find((r) => keys.every((k) => r[k] === row[k]));
                    if (!hit) tables[name].push({ ...row });
                    else if (!ignoreDuplicates) Object.assign(hit, row);
                }
                return Promise.resolve({ error: null });
            },
            then: (res, rej) => Promise.resolve(run()).then(res, rej),
        };
        return b;
    };
    return { tables, from: q };
}

const NOW = Date.parse('2026-12-21T12:00:00Z');
const res = (body, okay = true, type = 'application/json') => ({
    ok: okay, status: okay ? 200 : 400, statusText: '', headers: { get: () => type },
    json: async () => body, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
});
function fakeMeta(ads, opts = {}) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push(String(url));
        const u = new URL(url);
        if (u.hostname === 'api.openai.com') return res({ choices: [{ message: { content: 'Photo of a green kitchen.' } }] });
        if (u.hostname === 'img.test') return res(null, true, 'image/jpeg');
        if (opts.rateLimit) return res({ error: { code: 4, message: 'limit reached access_token=SECRET' } }, false);
        if (u.pathname.endsWith('/adimages')) return res({ data: [{ url: 'https://img.test/full.jpg' }] });
        if (u.searchParams.get('ids')) return res({ error: { code: 100, message: 'The ids query parameter is deprecated in v26.0+.' } }, false);
        if (u.pathname.endsWith('/ads')) {
            const filtering = u.searchParams.get('filtering');
            if (!filtering) return res({ data: ads.map((a) => ({ id: a.id, updated_time: a.updated })) });
            const list = JSON.parse(filtering)[0].value;
            if (list.some((i) => ads.find((a) => a.id === i)?.broken)) return res({ error: { code: 100, message: 'unsupported' } }, false);
            // one ad nobody asked for, as if the filter were loose
            return res({ data: [...list.map((i) => { const a = ads.find((x) => x.id === i); return { id: i, name: a.name, created_time: a.created, creative: a.creative }; }), { id: 'Z', name: 'stray' }] });
        }
        return res({ picture: 'https://img.test/v.jpg' });
    };
    return { fetch, calls };
}
const deps = (db, meta, extra = {}) => ({ db, fetch: meta.fetch, token: 'T', openaiKey: 'k', now: () => NOW, deadline: NOW + 1000, describeLimit: 25, ...extra });
const creative = (hash, body) => ({ id: 'c' + Math.random(), image_hash: hash, body, thumbnail_url: 'https://img.test/t.jpg' });
const ADS = [
    { id: 'A', name: 'Image 2', created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z', creative: creative('h1', 'cost quiz') },
    { id: 'B', name: 'Image 2 - Copy', created: '2026-02-01T00:00:00Z', updated: '2026-02-01T00:00:00Z', creative: creative('h1', 'cost quiz') },
    { id: 'C', name: 'gone', created: '2026-03-01T00:00:00Z', updated: '2026-03-01T00:00:00Z', broken: true },
];
const acct = { ad_account_id: '1', client_name: 'Caliber' };

{
    const db = fakeDb(), meta = fakeMeta(ADS);
    const c = await checkAccount(deps(db, meta), acct);
    ok(Object.values(db.tables).every((t) => !t.length), 'check writes nothing');
    ok(c.with_visual === 2 && c.picture_readable && c.ok && c.failed.length === 1, 'check reports what it could read');
    ok(!meta.calls.some((u) => u.includes('access_token') || u.includes('openai')), 'token stays in the header; check never calls the model');
}
{
    const db = fakeDb(), meta = fakeMeta(ADS);
    const [r] = await syncAccounts(deps(db, meta), [acct]);
    const rows = db.tables.meta_ad_creatives;
    ok(r.total === 3 && r.loaded === 2 && r.waiting === 0 && r.errors === 1, 'one unreadable ad does not stop the batch: ' + JSON.stringify(r));
    ok(rows.find((x) => x.ad_id === 'B').origin === 'duplicate' && rows.find((x) => x.ad_id === 'B').origin_ad_id === 'A', 'copy marked duplicate');
    ok(db.tables.meta_visuals.length === 1 && db.tables.meta_visuals[0].description === 'photo of a green kitchen', 'the shared picture is described once');
    ok(meta.calls.filter((u) => u.includes('openai')).length === 1, 'one model call');
    ok(db.tables.meta_ad_creative_history.length === 2 && db.tables.meta_creative_state[0].complete, 'history and state');

    // Next day: nothing changed, so no creative is read and nothing is described again
    const meta2 = fakeMeta(ADS.slice(0, 2));
    await syncAccounts(deps(db, meta2), [acct]);
    ok(meta2.calls.length === 1, 'an unchanged account costs one list call: ' + meta2.calls.length);

    // B is edited: a new version, kept beside the old one, and its verdict moves
    const edited = [ADS[0], { ...ADS[1], updated: '2026-12-22T00:00:00Z', creative: creative('h1', 'new words') }];
    await syncAccounts(deps(db, fakeMeta(edited)), [acct]);
    ok(db.tables.meta_ad_creative_history.length === 3, 'the edit is kept in history');
    ok(rows.find((x) => x.ad_id === 'B').origin === 'new_wording', 'edited ad judged again');
}
{
    // Out of time before anything loads: no verdicts are given
    const db = fakeDb(), meta = fakeMeta(ADS.slice(0, 2));
    let t = NOW;
    const [r] = await syncAccounts(deps(db, meta, { now: () => (t += 400), deadline: NOW + 900 }), [acct]);
    ok(r.waiting === 2 && r.judged === 0 && !db.tables.meta_creative_state[0].complete, 'a partial load is not judged: ' + JSON.stringify(r));
}
{
    const db = fakeDb(), meta = fakeMeta(ADS, { rateLimit: true });
    const out = await syncAccounts(deps(db, meta), [acct, { ad_account_id: '2', client_name: 'Two' }]);
    ok(out[1].skipped === 'Meta rate limit', 'a rate limit stops the run');
    ok(!JSON.stringify(out).includes('SECRET') && !db.tables.meta_creative_state[0].last_error.includes('SECRET'), 'token scrubbed from errors');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
