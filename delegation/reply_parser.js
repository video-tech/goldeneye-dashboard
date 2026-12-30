// Task Desk reply parser: turns Aidan's one-line answer to the morning list into decisions (drafted 2026-12-30).
//
// The grammar is section 7 of the plan doc "Midas Media task capture, approval and delegation system: plan". Plain code, no
// model. It never guesses: anything it isn't sure of goes into `unclear` and stays Proposed, and the Task Desk texts back what
// it understood before anything happens.
//
// One rule differs from the plan's table, because the plan listed weekdays and dates under both "hold" and "due":
//   * hold words: tmrw, tomorrow, later, next week, or "hold <day>"  -> held until that day, back on that morning's list
//   * a weekday, "today" or a date like 1/15 on its own               -> approved with that due date
//
// Used in two places: the n8n "Task Desk: replies" workflow (pasted into a Code node, between the markers below) and
// delegation/reply_parser.test.mjs. Keep the two copies identical.
// ---- PARSER START ----
function parseReply(text, opts) {
  opts = opts || {};
  const today = opts.today || new Date().toISOString().slice(0, 10);     // the list's date, YYYY-MM-DD, Mountain
  const labels = (opts.labels || []).map((l) => String(l).toUpperCase());  // labels on that list: '1'..'12', 'C1', 'E1', 'P1', 'A1', 'U'
  const answered = new Set((opts.answered || []).map((l) => String(l).toUpperCase()));

  const OWNERS = {
    aidan: ['aidan', 'me', 'myself', 'mine', 'aiden'],
    kj: ['kj', 'kjs', 'kj\'s'],
    khaila: ['khaila', 'kyla', 'kayla', 'kaila', 'kila', 'caila', 'khayla'],
    tenny: ['tenny', 'tenney', 'tennie', 'teny'],
    claude: ['claude', 'clod', 'claud'],
  };
  const YES = ['yes', 'y', 'ok', 'okay', 'approve', 'approved', 'yep', 'yeah', 'sure', 'go', '\u{1F44D}'];
  const NO = ['no', 'n', 'reject', 'drop', 'x', 'nope', 'skip'];
  const HOLD = ['tmrw', 'tomorrow', 'tmr', 'later', 'hold'];
  const NUMWORDS = { one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const DAYFULL = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, tues: 2, thur: 4, thurs: 4, weds: 3 };

  // One edit (insert, delete, swap, change) away, for fixed words of 3+ letters.
  const near = (a, b) => {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) {
      const d = [];
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d.push(i);
      if (d.length === 1) return true;
      return d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]];
    }
    const [s, l] = a.length < b.length ? [a, b] : [b, a];
    for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
    return false;
  };
  const TMRW = /^t[o]?m+[o]?r+[o]?w$|^tmr$/;     // tmrw, tomorrow, tomorow, tmorow, tmorrow
  const isWord = (w, list) => list.includes(w) || list.some((x) => x.length >= 3 && near(w, x));
  const ownerOf = (w) => { for (const [k, v] of Object.entries(OWNERS)) if (v.includes(w) || v.some((x) => x.length >= 4 && near(w, x))) return k; return null; };

  const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const dow = (iso) => new Date(iso + 'T12:00:00Z').getUTCDay();
  const weekday = (w) => {
    let n = DAYS.indexOf(w.slice(0, 3));
    if (w in DAYFULL) n = DAYFULL[w];
    else if (n >= 0 && !(w.length <= 3 || Object.keys(DAYFULL).some((f) => f.startsWith(w)))) n = -1;
    return n;
  };
  const nextDay = (n) => { const d = (n - dow(today) + 7) % 7; return addDays(today, d); };
  const dateOf = (w) => {
    if (w === 'today') return today;
    if (TMRW.test(w)) return addDays(today, 1);
    const m = w.match(/^(\d{1,2})\/(\d{1,2})$/);
    if (m) {
      const y = Number(today.slice(0, 4)); const mo = Number(m[1]); const da = Number(m[2]);
      if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
      let iso = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
      if (iso < today) iso = `${y + 1}-${iso.slice(5)}`;
      return iso;
    }
    const n = weekday(w);
    return n >= 0 ? nextDay(n) : null;
  };

  const out = { actions: [], unclear: [], undo: null, missed: [], why: [], source: [] };
  let raw = String(text || '').replace(/[\u2018\u2019]/g, "'").trim();
  if (!raw) return out;

  // Free-text commands keep their text, so pull them out before splitting.
  const freeText = (re, key) => {
    raw = raw.replace(re, (all, body) => { out[key].push(body.trim()); return ' ; '; });
  };
  // Free text runs to a semicolon, a new line, or a comma or period that starts a new item ("..., 1 yes").
  const BODY = '((?:(?![;\\n]|[,.]\\s*(?:\\d{1,2}|[cepaCEPA]\\d{1,2}|[uU])\\s)[^])+)';
  freeText(new RegExp('\\bmissed\\s*:\\s*' + BODY, 'gi'), 'missed');
  freeText(new RegExp('\\bwhy\\s*:\\s*' + BODY, 'gi'), 'why');
  const edits = [];
  raw = raw.replace(new RegExp('(^|[,;\\n]|\\band\\b)\\s*([a-z0-9]+)\\s+edit\\s*:\\s*' + BODY, 'gi'), (all, pre, label, body) => {
    edits.push({ label: label.trim(), title: body.trim() }); return pre + ' ; ';
  });

  const labelOf = (w) => {
    if (/^\d{1,2}$/.test(w)) return String(Number(w));
    if (w in NUMWORDS) return String(NUMWORDS[w]);
    if (/^[cepa]\d{1,2}$/.test(w)) return w.toUpperCase();
    if (w === 'u') return 'U';
    return null;
  };

  // Split on commas, semicolons, periods, new lines and "and"; then split again wherever a new item number starts after an
  // answer ("one yes two kj" is two items). Words after "dup" and "undo" or "?" are not new items.
  const parts = [];
  for (const seg of raw.toLowerCase().replace(/\band\b/g, ';').split(/[;,\n]|\.(?!\d)/).map((x) => x.trim()).filter(Boolean)) {
    const ws = seg.replace(/!/g, ' ! ').replace(/\?/g, ' ? ').split(/\s+/).filter(Boolean);
    let cur = [];
    let answered = false;
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k];
      const prev = ws[k - 1];
      const startsItem = labelOf(w) || /^\d{1,2}-\d{1,2}$/.test(w);
      const soft = w in NUMWORDS && !/^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/.test(w);
      if (answered && startsItem && !['dup', 'duplicate', 'undo', '?'].includes(prev) && !(soft && (k + 1 >= ws.length || dateOf(ws[k + 1])))) {
        parts.push(cur.join(' ')); cur = []; answered = false;
      }
      cur.push(w);
      if (!startsItem) answered = true;
    }
    if (cur.length) parts.push(cur.join(' '));
  }

  for (const e of edits) {
    const l = labelOf(e.label.toLowerCase());
    if (!l || (labels.length && !labels.includes(l))) { out.unclear.push(`${e.label} edit: ${e.title}`); continue; }
    out.actions.push({ label: l, action: 'edit', title: e.title });
  }

  for (const part of parts) {
    const words = part.replace(/!/g, ' ! ').replace(/\?/g, ' ? ').split(/\s+/).filter(Boolean);

    if (words[0] === 'undo') {
      const l = words[1] ? labelOf(words[1]) : null;
      out.undo = l || 'last';
      continue;
    }
    if (words[0] === '?') {
      const l = words[1] && labelOf(words[1]);
      if (l) out.source.push(l); else out.unclear.push(part);
      continue;
    }

    // Labels: a range (1-4), "all", "rest", or a run of labels (1 3 5, one two).
    let targets = [];
    let i = 0;
    const range = words[0] && words[0].match(/^(\d{1,2})-(\d{1,2})$/);
    if (range) {
      for (let n = Number(range[1]); n <= Number(range[2]); n++) targets.push(String(n));
      i = 1;
    } else if (words[0] === 'all' || words[0] === 'rest') {
      targets = labels.filter((l) => /^\d+$/.test(l) && (words[0] === 'all' || !answered.has(l)));
      i = 1;
    } else {
      while (i < words.length) {
        const l = labelOf(words[i]);
        // "to" and "for" count as numbers only in the label position, before any action word.
        if (!l) break;
        if (targets.length && (words[i] === 'to' || words[i] === 'too' || words[i] === 'for') && i + 1 >= words.length) break;
        targets.push(l); i++;
      }
    }
    if (!targets.length) { out.unclear.push(part); continue; }
    const unknown = labels.length ? targets.filter((t) => !labels.includes(t)) : [];
    if (unknown.length) { out.unclear.push(part); continue; }

    const rest = words.slice(i);
    if (!rest.length) { out.unclear.push(part); continue; }

    // "U yes except Caliber, PANDEN"
    if (targets.length === 1 && targets[0] === 'U') {
      if (isWord(rest[0], YES)) {
        const ex = part.match(/except\s+(.+)$/);
        out.actions.push({ label: 'U', action: 'send_updates', except: ex ? ex[1].split(/\s+or\s+|\s*\/\s*/).map((s) => s.trim()).filter(Boolean) : [] });
      } else if (isWord(rest[0], NO)) {
        out.actions.push({ label: 'U', action: 'reject' });
      } else out.unclear.push(part);
      continue;
    }

    const a = { action: null, owner: null, due: null, hold_until: null, bump: false, lower: false, merge_with: null };
    let bad = false;
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k];
      const o = ownerOf(w) || (w === 'kay' && rest[k + 1] === 'jay' ? (k++, 'kj') : null) || (w === 'k' && rest[k + 1] === 'j' ? (k++, 'kj') : null);
      if (o) { a.owner = o; continue; }
      if (w === '!') { a.bump = true; continue; }
      if (w === 'low' || w === 'lower') { a.lower = true; continue; }
      if (w === 'same') { a.action = 'merge'; continue; }
      if (w === 'dup' || w === 'duplicate') { const l = labelOf(rest[k + 1] || ''); if (l) { a.action = 'merge'; a.merge_with = l; k++; continue; } bad = true; break; }
      if (w === 'new') { a.action = 'keep'; continue; }
      if (w === 'nudge') { a.action = 'nudge'; continue; }
      if (w === 'reassign') { const o2 = ownerOf(rest[k + 1] || ''); if (o2) { a.action = 'reassign'; a.owner = o2; k++; continue; } bad = true; break; }
      if (w === 'next' && rest[k + 1] === 'week') { a.action = 'hold'; a.hold_until = nextDay(1) === today ? addDays(today, 7) : nextDay(1); k++; continue; }
      if (w === 'hold') {
        const d = rest[k + 1] && dateOf(rest[k + 1]);
        a.action = 'hold'; a.hold_until = d || addDays(today, 1); if (d) k++; continue;
      }
      if (TMRW.test(w) || (isWord(w, HOLD) && !['hold'].includes(w))) { a.action = 'hold'; a.hold_until = isWord(w, ['later']) ? addDays(today, 7) : addDays(today, 1); continue; }
      if (isWord(w, YES)) { a.action = a.action || 'approve'; continue; }
      if (isWord(w, NO)) { a.action = 'reject'; continue; }
      const d = dateOf(w);
      if (d) { a.due = d; continue; }
      bad = true; break;
    }
    if (bad) { out.unclear.push(part); continue; }
    if (!a.action && (a.owner || a.due || a.bump || a.lower)) a.action = 'approve';
    if (!a.action) { out.unclear.push(part); continue; }

    for (const t of targets) {
      const kind = t[0];
      const x = { label: t, action: a.action };
      if (/^\d/.test(t)) {
        if (a.owner) x.owner = a.owner;
        if (a.due) x.due = a.due;
        if (a.hold_until) x.hold_until = a.hold_until;
        if (a.bump) x.bump = true;
        if (a.lower) x.lower = true;
        if (a.merge_with) x.merge_with = a.merge_with;
      } else if (kind === 'C' || kind === 'P' || kind === 'A') {
        if (x.action === 'approve') x.action = kind === 'C' ? 'close' : kind === 'P' ? 'phase' : 'approve';
        if (!['close', 'phase', 'reject', 'hold', 'approve'].includes(x.action)) { out.unclear.push(part); continue; }
        if (a.hold_until) x.hold_until = a.hold_until;
      } else if (kind === 'E') {
        if (!['nudge', 'reassign', 'approve', 'reject'].includes(x.action)) { out.unclear.push(part); continue; }
        if (x.action === 'reassign') x.owner = a.owner;
      }
      out.actions.push(x);
    }
  }

  // The same label answered twice in one reply with different meanings is a question, not a guess.
  const byLabel = {};
  for (const x of out.actions) (byLabel[x.label] = byLabel[x.label] || []).push(x);
  for (const [l, xs] of Object.entries(byLabel)) {
    if (xs.length > 1 && new Set(xs.map((x) => JSON.stringify(x))).size > 1) {
      out.actions = out.actions.filter((x) => x.label !== l);
      out.unclear.push(`${l} was answered more than one way`);
    }
  }
  return out;
}
// ---- PARSER END ----

// Plain words for the confirmation text. Periods only.
function describe(parsed, titles) {
  titles = titles || {};
  const name = { aidan: 'you', kj: 'KJ', khaila: 'Khaila', tenny: 'Tenny', claude: 'Claude' };
  const day = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
  const lines = [];
  for (const x of parsed.actions) {
    const t = titles[x.label] ? ` ${titles[x.label]}` : '';
    let s;
    switch (x.action) {
      case 'approve': s = `${x.label} approved${x.owner ? `, ${name[x.owner]}` : ''}${x.due ? `, due ${day(x.due)}` : ''}${x.bump ? ', to the top' : ''}${x.lower ? ', moved to Later' : ''}`; break;
      case 'reject': s = `${x.label} dropped`; break;
      case 'hold': s = `${x.label} held until ${day(x.hold_until)}`; break;
      case 'edit': s = `${x.label} approved as "${x.title}"`; break;
      case 'merge': s = `${x.label} merged${x.merge_with ? ` into ${x.merge_with}` : ' into the suggested task'}`; break;
      case 'keep': s = `${x.label} kept as its own task`; break;
      case 'close': s = `${x.label} closes it`; break;
      case 'phase': s = `${x.label} phase change approved`; break;
      case 'nudge': s = `${x.label} nudge sent again`; break;
      case 'reassign': s = `${x.label} reassigned to ${name[x.owner]}`; break;
      case 'send_updates': s = `Client updates go out${x.except && x.except.length ? `, except ${x.except.join(', ')}` : ''}`; break;
      default: s = `${x.label} ${x.action}`;
    }
    lines.push(s + t + '.');
  }
  if (parsed.undo) lines.push(parsed.undo === 'last' ? 'Undoing your last reply.' : `Undoing ${parsed.undo}.`);
  for (const m of parsed.missed) lines.push(`Added as a new draft: ${m}.`);
  for (const l of parsed.source) lines.push(`Sending the source for ${l}.`);
  if (parsed.unclear.length) lines.push(`Not sure about: ${parsed.unclear.join(' / ')}. Those stay as they were. Reply again for them.`);
  lines.push('Reply undo within 30 minutes to reverse this.');
  return lines.join('\n');
}

export { parseReply, describe };
