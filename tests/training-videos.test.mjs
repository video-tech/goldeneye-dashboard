// Training videos (training_videos.sql): the portal list, banner, tall player, watched rule, launch question and editor.
// Runs the real app.js code and body.html markup in jsdom.
//   JSDOM_DIR=/path/to/dir node tests/training-videos.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.JSDOM_DIR) { console.log('Set JSDOM_DIR to a folder with jsdom installed.'); process.exit(2); }
const { JSDOM } = createRequire(path.join(process.env.JSDOM_DIR, 'package.json'))('jsdom');
const src = fs.readFileSync(path.join(here, '..', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const body = fs.readFileSync(path.join(here, '..', 'body.html'), 'utf8').replace(/\r\n/g, '\n');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found: ' + a); return src.slice(i, j); };
const code = cut('window.renderKnowledgeBase = function', '// ---- Weekly check-in (client portal)')
    + cut('window.executeStageTransition = async', '// ============================================================================')
    + cut('window.toggleSetupStep = async', '// A step is a task underneath');
const doc = new JSDOM(body).window.document;
const $ = (id) => doc.getElementById(id);

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };
const vids = () => [
    { client_name: 'Acme', video_id: 1, title: 'App <b>basics</b>', description: 'd', video_url: 'https://x/a.mp4', required: true, launched: false, watch_percent: 40, completed_at: null },
    { client_name: 'Acme', video_id: 2, title: 'Extra', description: '', video_url: 'https://x/b.mp4', required: false, launched: false, watch_percent: 0, completed_at: null }];
const S = { finished: false, stage: 'Onboarding', rows: vids(), rpcError: null, saves: [], saveError: null, asked: [], answer: true, updates: [], alerts: [] };
const q = (result, log) => { const o = {}; for (const m of ['order', 'eq', 'range']) o[m] = () => o; o.select = () => o; o.update = f => { log?.(f); return o; }; o.insert = f => { log?.(f); return o; };
    o.then = (a, b) => Promise.resolve(result()).then(a, b); return o; };
const env = {
    document: doc, window: { cpCurrentTab: 'dashboard', isClientPreview: false }, console: { ...console, warn() {}, error() {} },
    normalize: (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''),
    escapeAttr: (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    stripSlashEscapes: (x) => x, isDirectVideo: (u) => /\.mp4$/i.test(u), OB_VIDEO_RATE: 1.5, clientEmail: 'a@x.com', currentUserRole: 'admin', cSelectedAccount: 'Acme',
    activeOnboardingSteps: () => [], onboardingProgressFor: () => null, portalClientStage: () => S.stage, clientFinishedOwnSteps: () => S.finished,
    lifecycleStages: ['Onboarding', 'Campaign Building', 'Campaign Learning', 'Optimizing', 'Offboarding'],
    globalClientsData: [{ id: 9, name: 'Acme', current_stage: 'Campaign Building' }],
    globalSetupSteps: [{ id: 5, client: 'Acme', title: 'Ads — Launch in Ads Manager, then Move Stage to Campaign Learning', status: 'Not Started' }, { id: 6, client: 'Acme', title: 'Ads — Build the creatives', status: 'Not Started' }],
    refreshSetupViews() {}, syncSetupSummaries: async () => 0, runLifecycleCatchUp: async () => false, renderStageProgress() {}, generateStageTasks: async () => 0,
    conditionEditorHtml: () => '<div class="ob-conditions"><select class="ob-autocheck"></select></div>', updateConditionSummary() {},
    readConditions: () => ({ service_keys: [], website_statuses: [], auto_check: null, fact_conditions: {} }),
    confirm: (m) => { S.asked.push(m); return S.answer; }, alert: (m) => S.alerts.push(m),
    supabaseClient: {
        rpc: () => q(() => ({ data: S.rpcError ? null : S.rows, error: S.rpcError })),
        from: (t) => t === 'client_training_progress' ? { upsert: async (r) => { S.saves.push(r); return { error: S.saveError }; } }
            : t === 'training_videos' ? q(() => ({ data: [{ id: 1, title: 'A', video_url: 'https://x/a.mp4', required: true }], error: null }), f => S.updates.push([t, f]))
            : q(() => ({ data: [{ id: 1 }], error: null }), f => S.updates.push([t, f])),
    },
};
const A = new Function(...Object.keys(env), `let currentActiveClient = 'Acme'; const fitTallVideo = (v) => window.fitTallVideo(v), renderTrainingBanner = () => window.renderTrainingBanner(),
    addTrainingRow = (v) => window.addTrainingRow(v), renderTrainingEditor = () => window.renderTrainingEditor();
    ${code}; return { w: window, loadTraining, trainingFor, trainingOutstanding, trainingSummaryHtml };`)(...Object.values(env));
const w = A.w;
const hidden = (id) => $(id).classList.contains('hidden');

// Not installed yet
S.rpcError = { message: 'no function' };
await A.loadTraining(['Acme']); w.renderKnowledgeBase(); w.renderTrainingBanner();
ok(hidden('kb-training') && hidden('cp-training-banner') && /No walkthrough/.test($('kb-video-grid').innerHTML), 'before the SQL: the page is as it was');
S.rpcError = null;
await A.loadTraining(['Acme']);

// During onboarding: there to watch, never asked for
w.renderKnowledgeBase(); w.renderTrainingBanner();
ok(!hidden('kb-training') && $('kb-training-grid').querySelectorAll('video').length === 2, 'both videos show');
ok(hidden('cp-training-banner') && !/before launch/i.test($('kb-training').textContent), 'onboarding not finished: nothing required');
ok(!$('kb-training-grid').querySelector('b'), 'titles are escaped');
ok(!/No walkthrough/.test($('kb-video-grid').innerHTML), 'no empty message when training shows');

// Finished their steps
S.finished = true; w.renderKnowledgeBase(); w.renderTrainingBanner();
ok(!hidden('cp-training-banner') && /One short video/.test($('cp-training-banner-text').innerText), 'finished: the banner asks for the one required video');
ok(/before launch/i.test($('training-badge-1').innerHTML) && !$('training-badge-2').innerHTML, 'only the required one is marked');
w.cpCurrentTab = 'knowledge'; w.renderTrainingBanner(); ok(hidden('cp-training-banner'), 'no banner on the Knowledge Base itself');
w.cpCurrentTab = 'dashboard';

// Tall player
const box = (vw, vh) => { const d = doc.createElement('div'); d.className = 'w-full aspect-video'; const v = doc.createElement('div'); d.appendChild(v); Object.assign(v, { videoWidth: vw, videoHeight: vh }); w.fitTallVideo(v); return d; };
ok(!box(720, 1426).classList.contains('aspect-video'), 'a tall video gets a tall frame');
ok(box(1920, 1080).className === 'w-full aspect-video' && !box(1920, 1080).getAttribute('style'), 'a wide video is untouched');

// Watching
const at = (pct) => ({ currentTime: pct, duration: 100 });
const r = { duration: 100, currentTime: 0, parentElement: null }; w.trainingReady(r, 1);
ok(r.currentTime === 40 && r.playbackRate === 1.5, 'picks up where they left off');
await w.trainingProgress(at(45), 1); ok(S.saves.length === 0, 'small steps are not saved');
await w.trainingProgress(at(60), 1); ok(S.saves.length === 1 && !('completed_at' in S.saves[0]), 'place saved, not watched');
w.isClientPreview = true; await w.trainingProgress(at(99), 1); ok(S.saves.length === 1, 'our preview never counts'); w.isClientPreview = false;

// Launching with it unwatched
S.answer = false;
await w.toggleSetupStep(5); ok(/hasn't watched/.test(S.asked[0]) && /60% watched/.test(S.asked[0]) && S.updates.length === 0, 'the launch step asks, and No stops');
$('trans-target-stage').innerHTML = env.lifecycleStages.map(s => `<option>${s}</option>`).join(''); $('trans-target-stage').value = 'Campaign Learning';
await w.executeStageTransition(); ok(S.asked.length === 2 && S.updates.length === 0, 'the stage move asks, and No stops');
S.answer = true;
await w.toggleSetupStep(6); ok(S.asked.length === 2 && S.updates.length === 1, 'other steps never ask');
await w.toggleSetupStep(5); ok(S.asked.length === 3 && S.updates.length === 2, 'Yes launches anyway');
await w.executeStageTransition(); ok(S.updates.some(u => u[1].current_stage === 'Campaign Learning'), 'Yes moves the stage anyway');
ok(/60% watched/.test(A.trainingSummaryHtml('Acme')), 'our checklist shows how far they got');

// A failed save isn't shown as watched; then it finishes
S.saveError = { message: 'x' }; await w.trainingProgress(at(97), 1); ok(!/Watched/.test($('training-badge-1').innerHTML), 'a failed save is not shown as watched');
const node = $('training-vid-1');
S.saveError = null; await w.trainingProgress(at(97), 1);
ok(S.saves.at(-1).completed_at && /Watched/.test($('training-badge-1').innerHTML) && hidden('cp-training-banner'), 'reaching the end ticks it and clears the banner');
ok($('training-vid-1') === node, 'without redrawing the player');
const n = S.asked.length; env.globalClientsData[0].current_stage = 'Campaign Building'; await w.executeStageTransition(); ok(S.asked.length === n, 'nothing owed, nothing asked');

// Already launched
S.rows = vids().map(v => ({ ...v, launched: true })); S.stage = 'Optimizing'; await A.loadTraining(['Acme']); w.renderTrainingBanner();
ok(hidden('cp-training-banner') && !A.trainingOutstanding('Acme').length, 'a launched client is never asked');

// Editor
await w.renderTrainingEditor(); ok($('training-editor').querySelectorAll('.training-row').length === 1 && !$('training-editor').querySelector('.ob-autocheck'), 'editor lists the videos');
w.addTrainingRow(); const row = $('training-editor').lastElementChild; row.querySelector('.tv-title').value = 'New'; row.querySelector('.tv-url').value = 'http://x/page';
S.updates = []; await w.saveTrainingVideos(); ok(S.alerts.length === 1 && !S.updates.length, 'a bad link is refused before anything saves');
row.querySelector('.tv-url').value = 'https://x/new.mp4'; await w.saveTrainingVideos();
ok(S.updates.length === 2 && S.updates[1][1].title === 'New' && !('auto_check' in S.updates[1][1]), 'the rest saves, without a column that does not exist');
for (const id of ['t-view-training', 'tab-btn-tpl-training', 'btn-save-training']) ok($(id), id + ' is in the page');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
