// Client update leak guard (drafted 2026-12-30). Plan doc section 5, job 6: code, not the model, blocks a client update that
// would leak or promise anything. A blocked draft is never made in Gmail; it comes back to Aidan with the reason.
//
// Used in the n8n "Client updates: Monday and Thursday drafts" workflow (pasted between the markers) and in
// delegation/leak_guard.test.mjs. Keep the two copies identical.
// ---- LEAK GUARD START ----
function leakGuard(text, ctx) {
  ctx = ctx || {};
  const t = String(text || '');
  const low = t.toLowerCase();
  const reasons = [];
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const has = (word) => new RegExp('(^|[^a-z0-9])' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)', 'i').test(t);

  // Another client's name (whole words, and only names long enough to be distinctive).
  const self = norm(ctx.client);
  for (const other of ctx.otherClients || []) {
    const n = norm(other);
    if (!n || n === self || n.length < 4) continue;
    const core = n.replace(/\b(construction|cabinets?|industries|llc|inc|co|company|solutions|media|coaching|roofing|recruiting|real estate)\b/g, '').trim();
    for (const name of [n, core]) {
      if (name.length >= 4 && new RegExp('(^|[^a-z0-9])' + name.replace(/ /g, '[^a-z0-9]+') + '([^a-z0-9]|$)', 'i').test(t)) {
        reasons.push('mentions another client: ' + other); break;
      }
    }
  }
  // Team and tools: the client hears "we" and "our team".
  for (const name of ['KJ', 'Khaila', 'Kyla', 'Tenny', 'Claude', 'Grok', 'Grokbot', 'Omnia', 'Phylax', 'ChatGPT', 'AI assistant', 'VA', 'virtual assistant']) {
    if (has(name)) reasons.push('names the team or a tool: ' + name);
  }
  // Money and promises.
  if (/\brefund/i.test(t)) reasons.push('mentions a refund');
  if (/\$\s?\d|\d+\s?(dollars|bucks)\b/i.test(t)) {
    const allowed = (ctx.allowedNumbers || []).map(String);
    const found = t.match(/\$\s?[\d,]+(\.\d+)?/g) || [];
    if (!found.length || found.some((f) => !allowed.includes(f.replace(/[\s,]/g, '')))) reasons.push('has a dollar figure that is not from their own report');
  }
  if (/\b(price|pricing|invoice|retainer|discount|contract)\b/i.test(t)) reasons.push('talks about pricing or billing');
  if (/\b(guarantee[ds]?|guaranteed|promise[ds]?|you will (get|see|have)|we will (get|deliver) you|100%)\b/i.test(t)) reasons.push('promises results');
  // Internal text and style.
  for (const bit of ctx.internalSnippets || []) {
    const b = String(bit || '').trim();
    if (b.length >= 25 && low.includes(b.toLowerCase().slice(0, 60))) { reasons.push('repeats internal notes'); break; }
  }
  if (/\u2014/.test(t)) reasons.push('has an em dash');
  if (/!/.test(t)) reasons.push('has an exclamation mark');
  if (/\[[^\]]*\]/.test(t)) reasons.push('has a [bracket] left to fill');
  return { ok: reasons.length === 0, reasons };
}
// ---- LEAK GUARD END ----

export { leakGuard };
