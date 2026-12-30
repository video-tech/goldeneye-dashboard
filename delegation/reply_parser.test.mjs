// Checks the Task Desk reply grammar (plan section 7) against the parser, plus deliberate breakages.
//   node delegation/reply_parser.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, 'reply_parser.js'), 'utf8');

// 2026-12-30 is a Wednesday.
const OPTS = { today: '2026-12-30', labels: ['1', '2', '3', '4', '5', '6', '7', '8', 'C1', 'E1', 'P1', 'A1', 'U'] };

async function load(src) {
    const f = path.join(here, `.tmp_parser_${process.pid}_${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(f, src);
    try { return await import(pathToFileURL(f).href); } finally { fs.unlinkSync(f); }
}

function checks(P) {
    const r = {};
    const p = (t, o = OPTS) => P.parseReply(t, o);
    const one = (t) => { const x = p(t); return x.actions.length === 1 && !x.unclear.length ? x.actions[0] : null; };

    r.yes = one('1 yes')?.action === 'approve';
    r.yesWords = ['1 y', '1 ok', '1 approve', '1 \u{1F44D}', '1 Yes.', '1 yse'].every((t) => one(t)?.action === 'approve');
    r.assign = one('2 kj')?.owner === 'kj' && one('2 kj')?.action === 'approve';
    r.khailaSpellings = ['kyla', 'kayla', 'kaila', 'kila', 'caila', 'Khaila'].every((n) => one(`2 ${n}`)?.owner === 'khaila');
    r.kjSpellings = one('2 kay jay')?.owner === 'kj' && one('2 k j')?.owner === 'kj' && one('2 KJs')?.owner === 'kj';
    r.meIsAidan = one('2 me')?.owner === 'aidan' && one('2 myself')?.owner === 'aidan';
    r.no = ['3 no', '3 n', '3 reject', '3 drop', '3 x'].every((t) => one(t)?.action === 'reject');
    r.holdTmrw = one('4 tmrw')?.action === 'hold' && one('4 tmrw')?.hold_until === '2026-12-31';
    r.holdTomorrowTypo = one('4 tmorow')?.hold_until === '2026-12-31';
    r.holdNextWeek = one('4 next week')?.hold_until === '2027-01-04';
    r.holdLater = one('4 later')?.hold_until === '2027-01-06';
    r.holdDay = one('4 hold fri')?.hold_until === '2027-01-01';
    r.edit = one('5 edit: Send Danny the cost survey questions')?.title === 'Send Danny the cost survey questions';
    r.editKeepsCase = p('5 edit: Ask Travis for footage, 1 yes').actions.some((a) => a.label === '5' && a.title === 'Ask Travis for footage');
    r.dueFri = one('6 fri')?.due === '2027-01-01' && one('6 fri')?.action === 'approve';
    r.dueDate = one('6 1/15')?.due === '2027-01-15';
    r.dueToday = one('6 today')?.due === '2026-12-30';
    r.dueWedIsToday = one('6 wed')?.due === '2026-12-30';
    r.combo = (() => { const a = one('2 kj fri !'); return a && a.owner === 'kj' && a.due === '2027-01-01' && a.bump && a.action === 'approve'; })();
    r.low = one('3 low')?.lower === true;
    r.mergeSame = one('8 same')?.action === 'merge' && !one('8 same').merge_with;
    r.mergeDup = one('8 dup 3')?.merge_with === '3';
    r.keepNew = one('8 new')?.action === 'keep';
    r.range = p('1-4 yes').actions.map((a) => a.label).join() === '1,2,3,4';
    r.list = p('1 3 5 yes').actions.map((a) => a.label).join() === '1,3,5';
    r.all = p('all yes').actions.filter((a) => /^\d/.test(a.label)).length === 8;
    r.rest = p('rest yes', { ...OPTS, answered: ['1', '2'] }).actions.map((a) => a.label).join() === '3,4,5,6,7,8';
    r.close = one('C1 yes')?.action === 'close';
    r.nudge = one('E1 nudge')?.action === 'nudge';
    r.reassign = one('E1 reassign khaila')?.owner === 'khaila' && one('E1 reassign khaila')?.action === 'reassign';
    r.updates = one('U yes')?.action === 'send_updates';
    r.updatesExcept = (one('U yes except Caliber')?.except || []).join() === 'caliber';
    r.undoLast = p('undo').undo === 'last';
    r.undoOne = p('undo 3').undo === '3';
    r.missed = p('missed: Caliber wants a new calendar').missed[0] === 'Caliber wants a new calendar';
    r.why = p('why: wrong client').why[0] === 'wrong client';
    r.source = p('? 4').source[0] === '4';
    r.separators = p('1 yes, 2 kj; 3 no. 4 tmrw\n5 low and 6 fri').actions.length === 6;
    r.numberWords = (() => { const x = p('one yes two KJ'); return x.actions.length === 2 && x.actions[1].owner === 'kj' && x.actions[1].label === '2'; })();
    r.toMeansTwo = (() => { const x = p('one yes to kj'); return x.actions.length === 2 && x.actions[1].label === '2'; })();
    r.forMeansFour = one('for no')?.label === '4';
    r.unknownLabel = p('9 yes').unclear.length === 1 && p('9 yes').actions.length === 0;
    r.gibberishUnclear = p('2 maybe purple').unclear.length === 1 && p('2 maybe purple').actions.length === 0;
    r.labelOnlyUnclear = p('3').unclear.length === 1;
    r.conflictUnclear = (() => { const x = p('1 yes, 1 no'); return x.actions.length === 0 && x.unclear.length === 1; })();
    r.otherItemsSurviveUnclear = (() => { const x = p('1 yes, 2 banana'); return x.actions.length === 1 && x.unclear.length === 1; })();
    r.emptyIsNothing = p('   ').actions.length === 0 && p('').unclear.length === 0;
    r.describePeriods = (() => { const d = P.describe(p('2 kj fri !, 9 yes')); return !d.includes('!') && /KJ/.test(d) && /Not sure about/.test(d); })();
    return r;
}

let pass = 0, fail = 0;
const base = checks(await load(SRC));
for (const [k, v] of Object.entries(base)) { if (v) pass++; else { fail++; console.log('FAIL:', k); } }

const breaks = {
    'no typo tolerance': SRC.replace("list.some((x) => x.length >= 3 && near(w, x))", 'false'),
    'hold reads as due': SRC.replace("if (TMRW.test(w) || (isWord(w, HOLD) && !['hold'].includes(w))) {", "if (false) {"),
    'unknown labels allowed': SRC.replace('const unknown = labels.length ? targets.filter((t) => !labels.includes(t)) : [];', 'const unknown = [];'),
    'conflicts guessed': SRC.replace("if (xs.length > 1 && new Set(xs.map((x) => JSON.stringify(x))).size > 1) {", 'if (false) {'),
    'no mid-item split': SRC.replace('parts.push(cur.join(\' \')); cur = []; answered = false;', 'answered = false;'),
    'rest includes answered': SRC.replace("(words[0] === 'all' || !answered.has(l))", 'true'),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === SRC) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = checks(await load(src)); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
