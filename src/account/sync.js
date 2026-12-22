'use strict';
// History sync (phase 2): opt-in, default OFF, COUNTS ONLY.
//
// What it reads: the local gateway's existing GET /api/v1/reports/trend?bucket=day (main.js injects `gatewayGet(route)`; this module
// never touches the gateway token). What it sends: for each calendar day and each basis (measured, estimated), calls, tokens and unpriced
// calls: nothing else. No money (saved, spent, baseline, gross, extra), no timezone, no timestamp below a day, no ids of any kind, never a
// prompt, response or path. The payload is built field by field from an allowlist and checked against the contract's closed schema
// before every send. `measured` and `estimated` are two rows and are never added together.
//
// Accumulator keys in the gateway's trend points (store._mk_acc), classified once:
//   calls tokens          COUNTS, sent.   (calls = rows priced; tokens = tokens of priced rows)
//   credited offset       counts of rows with a positive / negative saving: derived from money, NOT in the contract, NOT sent.
//   saved spent baseline gross extra   MONEY (reporting._DOLLAR_FIELDS), never read here.
//   events.<basis>        rows SEEN; unpriced_calls per basis = events - calls (rows seen but not priced), and the gateway's day-level
//                         unpriced_calls must equal the sum over the two bases or the day is not uploaded.
// The Worker's limit of 100 is on ROWS (two per day), so a request carries at most 50 days. Consent is native-dialog only, shows the
// literal payload, and is bound to the opaque account id (a different account clears it).

const crypto = require('crypto');
const path = require('path');
const { HISTORY, LIMITS } = require('./contract');

const ACC_KEYS = Object.freeze({ calls: 'count', tokens: 'count', credited: 'count-not-sent', offset: 'count-not-sent', saved: 'money', spent: 'money', baseline: 'money', gross: 'money', extra: 'money' });
const CURSOR = 'sync-state.json';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]{1,32})?$/;
const DIGEST = /^[A-Za-z0-9._:-]{1,128}$/;
const TREND = '/api/v1/reports/trend?bucket=day';
const CONSENT_VERSION = 1;
const MAX_DAYS_PER_REQUEST = LIMITS.historyMaxDays / 2; // two rows per day
const SIX_HOURS = 6 * 3600 * 1000;
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isInt = (x) => Number.isSafeInteger(x) && x >= 0;
const pad = (n) => String(n).padStart(2, '0');
const localDay = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const validDay = (s) => { if (typeof s !== 'string' || !DAY.test(s)) return false; const d = new Date(s + 'T00:00:00Z'); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };

function rowsOf(p) {
  if (!isObj(p) || !validDay(p.bucket) || p.bucket < LIMITS.historyMinDay || !isObj(p.events) || !isInt(p.events.measured) || !isInt(p.events.estimated)) return null;
  const rows = []; let unpriced = 0;
  for (const basis of HISTORY.bases) {
    const a = p[basis];
    if (!isObj(a) || !isInt(a.calls) || !isInt(a.tokens) || p.events[basis] < a.calls) return null;
    const u = p.events[basis] - a.calls;
    unpriced += u;
    rows.push({ day: p.bucket, scope: HISTORY.scope, scope_key: HISTORY.scopeKey, basis, calls: a.calls, tokens: a.tokens, unpriced_calls: u });
  }
  if (p.unpriced_calls !== undefined && p.unpriced_calls !== unpriced) return null; // the two readings of "unpriced" must agree
  return rows;
}

// Gateway trend body -> {ok, digest, asOf, days:[{day, rows}], dropped, undated} or {ok:false, reason}. Pure.
function readTrend(body, today) {
  if (!isObj(body) || !Array.isArray(body.points)) return { ok: false, reason: 'shape' };
  if (!isObj(body.gateway) || body.gateway.truncated !== false) return { ok: false, reason: 'truncated' };
  const c = body.catalog;
  if (!isObj(c) || typeof c.digest !== 'string' || c.digest === 'sha256:unavailable' || !DIGEST.test(c.digest)) return { ok: false, reason: 'no_catalog_digest' };
  if (!validDay(c.as_of)) return { ok: false, reason: 'no_catalog_date' };
  const limit = localDay(new Date(new Date(today + 'T12:00:00').getTime() + LIMITS.historyMaxFutureDays * 86400000));
  const days = []; let dropped = 0, undated = 0; const seen = new Set();
  for (const p of body.points) {
    if (isObj(p) && (p.undatable === true || p.bucket === 'undated')) { undated++; continue; }
    const rows = rowsOf(p);
    if (!rows || p.bucket > limit || seen.has(p.bucket)) { dropped++; continue; }
    seen.add(p.bucket); days.push({ day: p.bucket, rows });
  }
  days.sort((a, b) => (a.day < b.day ? -1 : 1));
  return { ok: true, digest: c.digest, asOf: c.as_of, days, dropped, undated };
}

function payloadOf(days, { version, digest, asOf }) {
  return { schema: HISTORY.schema, client: { kind: 'desktop', version: SEMVER.test(String(version)) && String(version).length <= 40 ? String(version) : '0.0.0' }, catalog: { digest, as_of: asOf }, days: days.flatMap((d) => d.rows) };
}

// The closed schema, checked before anything is sent: exact keys at every level, no forbidden fragment in any key, counts only.
function assertClosed(p) {
  const same = (o, keys) => isObj(o) && Object.keys(o).sort().join() === keys.slice().sort().join();
  const bad = (m) => { throw new Error('history payload refused: ' + m); };
  if (!same(p, HISTORY.payloadKeys) || p.schema !== HISTORY.schema) bad('top level');
  if (!same(p.client, HISTORY.clientKeys) || p.client.kind !== 'desktop' || !SEMVER.test(p.client.version)) bad('client');
  if (!same(p.catalog, HISTORY.catalogKeys) || !DIGEST.test(p.catalog.digest) || !validDay(p.catalog.as_of)) bad('catalog');
  if (!Array.isArray(p.days) || p.days.length > LIMITS.historyMaxDays) bad('rows'); // the Worker counts rows, not distinct days
  const ids = new Set();
  for (const d of p.days) {
    if (!same(d, HISTORY.dayKeys) || !validDay(d.day) || d.scope !== HISTORY.scope || d.scope_key !== HISTORY.scopeKey || !HISTORY.bases.includes(d.basis) || !isInt(d.calls) || !isInt(d.tokens) || !isInt(d.unpriced_calls)) bad('day row');
    if (ids.has(d.day + '|' + d.basis)) bad('duplicate day and basis'); ids.add(d.day + '|' + d.basis);
  }
  const offender = forbiddenKey(p);
  if (offender) bad('key ' + offender);
  return p;
}
// Defence in depth behind the exact-key checks: no key at any depth may contain a forbidden fragment. Returns the first offender or null.
function forbiddenKey(o) {
  if (Array.isArray(o)) { for (const x of o) { const k = forbiddenKey(x); if (k) return k; } return null; }
  if (!isObj(o)) return null;
  for (const k of Object.keys(o)) {
    if (HISTORY.forbiddenKeyFragments.some((f) => k.toLowerCase().includes(f))) return k;
    const inner = forbiddenKey(o[k]); if (inner) return inner;
  }
  return null;
}
const hashDay = (rows) => crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const chunk = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };

function createSync({ fs, dir, now, timers, client, session, state, gatewayGet, dialog, version, openAccountPage, onUnauthorized, onChange }) {
  const cursorFile = path.join(dir, CURSOR);
  let timer = null, running = null, stopped = true;
  const today = () => localDay(now());

  function readCursor(accountId) {
    try { const c = JSON.parse(fs.readFileSync(cursorFile, 'utf8')); if (c && c.v === 1 && c.accountId === accountId && isObj(c.hashes)) return c; } catch { /* absent or unreadable: start fresh */ }
    return { v: 1, accountId, hashes: {}, last: { at: null, code: 'none' } };
  }
  function writeCursor(c) {
    try {
      const keys = Object.keys(c.hashes).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete c.hashes[k];
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = cursorFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 }); fs.renameSync(tmp, cursorFile);
    } catch { /* the cursor is an optimisation: the worst case is a re-send of an unchanged day, which replaces itself */ }
  }
  async function trend() {
    const r = await gatewayGet(TREND);
    return r && r.status === 200 ? readTrend(r.body, today()) : { ok: false, reason: 'gateway' };
  }
  const consent = () => { const s = state.get(); return s && s.sync; };
  const active = () => { const c = consent(); const s = session(); return !!(c && c.enabled && s && c.accountId === s.accountId); };

  // One cycle. Never throws; never advances the cursor on a partial read; never sends before consent.
  async function syncOnce({ earlier } = {}) {
    if (running) return running;
    running = (async () => {
      const s = session(); const c = consent();
      if (!s || !c || !c.enabled || c.accountId !== s.accountId) return { code: 'off', uploaded: 0 };
      const t = await trend();
      if (!t.ok) return { code: t.reason, uploaded: 0 };
      const cur = readCursor(s.accountId);
      const since = c.sinceDay || today();
      const pick = t.days.filter((d) => (earlier ? d.day < since : d.day >= since) && cur.hashes[d.day] !== hashDay(d.rows));
      let uploaded = 0, code = 'ok', retryAfter = null;
      for (const part of chunk(pick, MAX_DAYS_PER_REQUEST)) {
        const body = assertClosed(payloadOf(part, { version, digest: t.digest, asOf: t.asOf }));
        const r = await client.historyPut(s.token, body);
        if (!r.ok) { code = r.code; if (r.retryAfter) retryAfter = r.retryAfter; break; }
        const bad = new Set(r.rejected.map((x) => x.day));
        for (const d of part) if (!bad.has(d.day)) { cur.hashes[d.day] = hashDay(d.rows); uploaded++; }
      }
      cur.last = { at: now().toISOString(), code };
      if (code === 'unauthorized') { onUnauthorized(); return { code, uploaded }; }
      writeCursor(cur);
      return { code, uploaded, retryAfter };
    })().catch(() => ({ code: 'error', uploaded: 0 })).finally(() => { running = null; });
    return running;
  }

  function arm(ms) { if (stopped) return; timer = timers.setTimeout(run, ms); if (timer && timer.unref) timer.unref(); }
  async function run() {
    timer = null;
    if (stopped || !active()) return;
    const r = await syncOnce();
    if (stopped || r.code === 'unauthorized') return;
    arm(r.code === 'rate_limited' ? Math.min(SIX_HOURS, Math.max(60000, (r.retryAfter || 60) * 1000)) : SIX_HOURS); // network or 5xx: the next regular cycle, 6 hours on
  }
  function start() { if (!stopped) return; stopped = false; if (active()) arm(60000); }
  function stop() { stopped = true; if (timer) timers.clearTimeout(timer); timer = null; }

  const ask = async (opts) => { try { const r = await dialog.showMessageBox(opts); return r && r.response; } catch { return null; } };
  async function turnOn() {
    const s = session(); if (!s || !dialog) return { ok: false, reason: 'signed_out' };
    const me = await client.me(s.token);
    if (!me.ok) { if (me.code === 'unauthorized') onUnauthorized(); return { ok: false, reason: me.code }; }
    if (!me.account.emailVerified) {
      const pick = await ask({ type: 'info', message: 'Confirm your email address first', detail: 'Savings sync needs a confirmed email address. Your sign-in works without it.', buttons: ['Open account page', 'Not now'], defaultId: 1, cancelId: 1 });
      if (pick === 0) openAccountPage();
      return { ok: false, reason: 'email_unverified' };
    }
    const t = await trend();
    if (!t.ok) { await ask({ type: 'info', message: 'Nothing to show yet', detail: 'Cheaper could not read your local savings (is the gateway running?). Try again in a moment.', buttons: ['OK'], defaultId: 0, cancelId: 0 }); return { ok: false, reason: t.reason }; }
    const preview = assertClosed(payloadOf(t.days.slice(-3), { version, digest: t.digest, asOf: t.asOf }));
    const pick = await ask({
      type: 'question', message: 'Turn on savings sync?', buttons: ['Turn on', 'Not now'], defaultId: 1, cancelId: 1,
      detail: 'Cheaper will send, for each day, the number of calls and tokens (measured and estimated kept apart) from this computer. No prompts, responses, files, '
        + 'paths, keys, money or timestamps. You can turn it off at any time and delete what was synced from your account page. This is exactly what would be sent '
        + 'for your most recent days:\n\n' + JSON.stringify(preview, null, 2),
    });
    if (pick !== 0) return { ok: false, reason: 'declined' };
    const okWrite = state.mutate((x) => { x.sync = { enabled: true, accountId: s.accountId, consentedAt: now().toISOString(), consentVersion: CONSENT_VERSION, sinceDay: today() }; });
    if (!okWrite) return { ok: false, reason: 'state' };
    stopped = true; start(); onChange();
    return { ok: true };
  }
  function turnOff() { state.mutate((x) => { x.sync.enabled = false; }); stop(); onChange(); return { ok: true }; }
  async function uploadEarlier() {
    if (!active() || !dialog) return { ok: false, reason: 'off' };
    const t = await trend(); if (!t.ok) return { ok: false, reason: t.reason };
    const c = consent(); const cur = readCursor(session().accountId);
    const old = t.days.filter((d) => d.day < (c.sinceDay || today()) && cur.hashes[d.day] !== hashDay(d.rows));
    if (!old.length) { await ask({ type: 'info', message: 'No earlier days to upload', buttons: ['OK'], defaultId: 0, cancelId: 0 }); return { ok: true, uploaded: 0 }; }
    const pick = await ask({ type: 'question', message: 'Upload ' + old.length + ' earlier day' + (old.length === 1 ? '' : 's') + '?', buttons: ['Upload', 'Not now'], defaultId: 1, cancelId: 1,
      detail: 'From ' + old[0].day + ' to ' + old[old.length - 1].day + ': counts of calls and tokens only, the same fields shown when you turned sync on.' });
    if (pick !== 0) return { ok: false, reason: 'declined' };
    const r = await syncOnce({ earlier: true });
    return { ok: r.code === 'ok', uploaded: r.uploaded };
  }
  function trayItems() {
    if (!session()) return [];
    return active()
      ? [{ label: 'Savings sync: on. Turn off', click: () => turnOff() }, { label: 'Upload earlier days\u2026', click: () => uploadEarlier() }]
      : [{ label: 'Savings sync: off. Turn on\u2026', click: () => turnOn() }];
  }

  return { syncOnce, start, stop, turnOn, turnOff, uploadEarlier, trayItems, active, cursorFile };
}

module.exports = { ACC_KEYS, CURSOR, TREND, MAX_DAYS_PER_REQUEST, SIX_HOURS, rowsOf, readTrend, payloadOf, assertClosed, forbiddenKey, hashDay, localDay, validDay, createSync };
