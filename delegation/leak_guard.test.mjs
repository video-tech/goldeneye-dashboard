// Checks the client update leak guard, plus deliberate breakages.   node delegation/leak_guard.test.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, 'leak_guard.js'), 'utf8');
async function load(src) {
    const f = path.join(here, `.tmp_guard_${process.pid}_${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(f, src);
    try { return await import(pathToFileURL(f).href); } finally { fs.unlinkSync(f); }
}
const CTX = { client: 'PANDEN Construction', otherClients: ['PANDEN Construction', 'Caliber Cabinets', 'Red Valley Construction', 'Todd Woods Franchise Coaching', 'Level Pro'],
              allowedNumbers: ['$1,240'.replace(/[\s,]/g, '')], internalSnippets: ['Danny is slow to answer, push him hard on the survey questions'] };
const CLEAN = 'Hey Danny,\n\nThis week we finished the new cost calculator questions and moved the winter special ads into review. Next up is the follow-up texts for new leads.\n\nAidan';

function checks(G) {
    const r = {};
    const g = (t, c = CTX) => G.leakGuard(t, c);
    r.cleanPasses = g(CLEAN).ok;
    r.otherClient = !g(CLEAN + ' Caliber Cabinets did the same.').ok;
    r.otherClientCore = !g(CLEAN + ' Like we did for Caliber.').ok;
    r.ownNameFine = g(CLEAN + ' PANDEN is in good shape.').ok;
    r.shortNamesIgnored = g(CLEAN + ' Our team is level with the plan.').ok;
    r.team = !g(CLEAN + ' KJ will call you.').ok && !g(CLEAN + ' Claude wrote this.').ok;
    r.teamWordBoundary = g(CLEAN.replace('finished', 'finished the backlog')).ok;
    r.refund = !g(CLEAN + ' About the refund.').ok;
    r.priceWord = !g(CLEAN + ' Your retainer stays the same.').ok;
    r.ownDollarOk = g(CLEAN + ' You spent $1,240 last week.').ok;
    r.otherDollar = !g(CLEAN + ' That costs $500.').ok;
    r.promise = !g(CLEAN + ' We guarantee 20 leads.').ok && !g(CLEAN + ' You will get more calls.').ok;
    r.internal = !g(CLEAN + ' Danny is slow to answer, push him hard on the survey questions.').ok;
    r.emDash = !g(CLEAN + ' Next week \u2014 more.').ok;
    r.bang = !g(CLEAN + ' Great week!').ok;
    r.bracket = !g(CLEAN + ' [add the date]').ok;
    r.reasonsListed = g(CLEAN + ' KJ will call you!').reasons.length === 2;
    return r;
}

let pass = 0, fail = 0;
for (const [k, v] of Object.entries(checks(await load(SRC)))) { if (v) pass++; else { fail++; console.log('FAIL:', k); } }
const breaks = {
    'other clients ignored': SRC.replace("reasons.push('mentions another client: ' + other); break;", 'break;'),
    'team allowed': SRC.replace("if (has(name)) reasons.push('names the team or a tool: ' + name);", ''),
    'any dollar allowed': SRC.replace("found.some((f) => !allowed.includes(f.replace(/[\\s,]/g, '')))", 'false'),
    'own name blocked': SRC.replace("if (!n || n === self || n.length < 4) continue;", 'if (!n || n.length < 4) continue;'),
};
let caught = 0;
for (const [name, src] of Object.entries(breaks)) {
    if (src === SRC) { console.log('BREAK DID NOT APPLY:', name); continue; }
    let r; try { r = checks(await load(src)); } catch (e) { caught++; continue; }
    if (Object.values(r).some((v) => !v)) caught++; else console.log('BREAK NOT CAUGHT:', name);
}
console.log(`${pass} passed, ${fail} failed; ${caught} of ${Object.keys(breaks).length} breakages caught`);
process.exit(fail ? 1 : 0);
