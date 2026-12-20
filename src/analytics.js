'use strict';
// Savings-analytics view-models for the desktop dashboard (Workstream 7).
//
// WHAT THIS IS: the main-process half of the visualization layer. It fetches the
// gateway's /analytics/v1 payload, validates it field by field, keeps the last good
// copy, and turns it into display-ready view-models: strings already formatted,
// bar geometry already in percent. The renderer (renderer/analytics.js) prints
// them and does no arithmetic, so everything that can be wrong is testable here
// with plain `node` (scripts/test-analytics.js) -- no Electron, no network.
//
// THE CONTRACT IS ASSUMED, NOT VERIFIED. When this was written the gateway
// (cheaper-app) had no /analytics/v1 route. Its decisions table does record
// requested_effort, but `normalize_effort` folds xhigh/max into `high` at write
// time and the effort the router APPLIED is not stored at all (see
// docs/analytics/2026-12-20-workstream-7-visualization.md). So every shape below
// is validated and a server that disagrees yields an explicit "unavailable" state
// instead of a half-drawn chart. A missing key means "this gateway does not report
// it"; an empty array means "reported, nothing yet" -- they render differently.

const PATH = '/analytics/v1';
// A bar only re-animates when the number behind it moved by more than this share.
const REL_CHANGE = 0.05;
// ...and never for less than half a cent, so a $0.00 -> $0.003 blip is not "infinite %".
const MONEY_FLOOR = 0.005;
const MAX_RECORDS = 500;
const MAX_ROWS = 8;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clampPct = (n) => (isNum(n) ? Math.max(0, Math.min(100, n)) : 0);
const r1 = (n) => Math.round(n * 10) / 10;

function money(n) {
  if (!isNum(n)) return '—';
  const a = Math.abs(n);
  const v = a >= 100 ? Math.round(a) : Math.round(a * 100) / 100;
  const s = '$' + v.toLocaleString('en-US', {
    minimumFractionDigits: a >= 100 ? 0 : 2, maximumFractionDigits: 2,
  });
  return n < 0 && v !== 0 ? '−' + s : s;
}

// ---- families ---------------------------------------------------------------

// Amber (hues ~20-60) is reserved for "savings" everywhere in this UI, so family hues
// stay outside it. Unknown families get a stable hue from their name, never a random one.
const FAMILIES = {
  claude: { label: 'Claude', hue: 265 }, anthropic: { label: 'Claude', hue: 265 },
  openai: { label: 'OpenAI', hue: 160 }, codex: { label: 'Codex', hue: 160 },
  grok: { label: 'Grok', hue: 200 }, xai: { label: 'xAI', hue: 200 },
  meta: { label: 'Meta', hue: 225 }, mistral: { label: 'Mistral', hue: 330 },
  composer: { label: 'Composer', hue: 300 }, gemini: { label: 'Gemini', hue: 190 },
  deepseek: { label: 'DeepSeek', hue: 215 }, qwen: { label: 'Qwen', hue: 285 },
  kimi: { label: 'Kimi', hue: 140 },
};
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return 60 + (h % 300);
}
function familyInfo(key) {
  const k = String(key || '').toLowerCase();
  if (FAMILIES[k]) return FAMILIES[k];
  return { label: k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Unknown', hue: hashHue(k) };
}

// ---- contract validation ------------------------------------------------------

function cleanStr(v, max) {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && s.length <= (max || 80) ? s : '';
}
function cleanLevel(v) {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,16}$/.test(s) ? s : undefined; // undefined = malformed, caller drops
}

// Returns { list, dropped } where list === null means "key absent or not an array".
function normList(arr, one) {
  if (!Array.isArray(arr)) return { list: null, dropped: 0 };
  const list = [];
  let dropped = 0;
  for (const raw of arr.slice(0, MAX_RECORDS)) {
    const r = raw && typeof raw === 'object' ? one(raw) : null;
    if (r) list.push(r); else dropped++;
  }
  dropped += Math.max(0, arr.length - MAX_RECORDS);
  return { list, dropped };
}

function normWaterfallRec(o) {
  const modelId = cleanStr(o.modelId), vendorFamily = cleanStr(o.vendorFamily, 40);
  if (!modelId || !vendorFamily) return null;
  if (!isNum(o.actualCost) || o.actualCost < 0 || !isNum(o.counterfactualCost) || o.counterfactualCost < 0) return null;
  const lvl = cleanLevel(o.topEffortLevel);
  if (lvl === undefined) return null;
  const derived = o.counterfactualCost - o.actualCost;
  return {
    modelId, vendorFamily: vendorFamily.toLowerCase(),
    actualCost: o.actualCost, counterfactualCost: o.counterfactualCost,
    // The costs are the evidence; a `savings` that disagrees with them is the gateway
    // contradicting itself, and the bars are drawn from the costs either way.
    savings: derived,
    savingsDisagrees: isNum(o.savings) && Math.abs(o.savings - derived) > MONEY_FLOOR,
    topEffortLevel: lvl,
    topSaving: isNum(o.topSaving) ? o.topSaving : null,
  };
}

function normEffortRec(o) {
  const vendorFamily = cleanStr(o.vendorFamily, 40);
  if (!vendorFamily) return null;
  const lvl = cleanLevel(o.effortLevel);
  if (lvl === undefined) return null;
  if (!isNum(o.spend) || o.spend < 0 || !isNum(o.savings)) return null;
  const callCount = isNum(o.callCount) && o.callCount >= 0 ? Math.round(o.callCount) : 0;
  return { vendorFamily: vendorFamily.toLowerCase(), effortLevel: lvl, spend: o.spend, savings: o.savings, callCount };
}

function normReadinessRec(o) {
  const vendorFamily = cleanStr(o.vendorFamily, 40), fromTier = cleanStr(o.fromTier, 40), toTier = cleanStr(o.toTier, 40);
  if (!vendorFamily || !fromTier || !toTier) return null;
  if (!isNum(o.readyPercent) || o.readyPercent < 0 || o.readyPercent > 100) return null;
  return { vendorFamily: vendorFamily.toLowerCase(), fromTier, toTier, readyPercent: o.readyPercent };
}

// A payload that is not an object is rejected whole. Otherwise each of the four keys is
// validated independently: one malformed list must not blank the other charts.
function normalize(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'bad-shape' };
  const w = normList(payload.waterfall, normWaterfallRec);
  const e = normList(payload.effortBreakdown, normEffortRec);
  const t = normList(payload.tierReadiness, normReadinessRec);
  return {
    ok: true,
    waterfall: w.list, effortBreakdown: e.list, tierReadiness: t.list,
    harnessPeek: Array.isArray(payload.harnessPeek) ? payload.harnessPeek : null,
    dropped: { waterfall: w.dropped, effortBreakdown: e.dropped, tierReadiness: t.dropped },
  };
}

// ---- waterfall --------------------------------------------------------------

const UNAVAILABLE_ROUTE = 'This gateway does not report analytics yet — update Cheaper.';

function waterfallView(norm) {
  if (!norm || !norm.ok || norm.waterfall === null) {
    return { state: 'unavailable', message: UNAVAILABLE_ROUTE, rows: [] };
  }
  const fam = new Map();
  for (const r of norm.waterfall) {
    let f = fam.get(r.vendorFamily);
    if (!f) { f = { key: r.vendorFamily, actual: 0, cf: 0, recs: [] }; fam.set(r.vendorFamily, f); }
    f.actual += r.actualCost; f.cf += r.counterfactualCost; f.recs.push(r);
  }
  if (!fam.size) {
    return { state: 'empty', message: 'No priced calls yet — savings appear here once routed traffic is priced.', rows: [] };
  }
  const list = [...fam.values()].map((f) => ({ ...f, saved: f.cf - f.actual }))
    .sort((a, b) => (b.saved - a.saved) || (a.key < b.key ? -1 : 1))
    .slice(0, MAX_ROWS);
  // One shared scale, so a $50 bar is visibly bigger than a $5 bar.
  const scale = Math.max(...list.map((f) => Math.max(f.actual, f.cf)), 0);
  const pct = (n) => (scale > 0 ? clampPct(r1((n / scale) * 100)) : 0);

  const rows = list.map((f) => {
    const info = familyInfo(f.key);
    // The model whose single record saved the most. Prefer the gateway's own topSaving;
    // fall back to the record's cost gap. A best saving that is not positive is "nothing
    // saved here yet", never a label that claims a saving.
    let top = null, topVal = -Infinity;
    for (const r of f.recs) {
      const v = r.topSaving !== null ? r.topSaving : r.savings;
      if (v > topVal) { top = r; topVal = v; }
    }
    const lvl = top && top.topEffortLevel && top.topEffortLevel !== 'none' ? top.topEffortLevel : '';
    const topLabel = top && topVal > MONEY_FLOOR
      ? top.modelId + (lvl ? ' · ' + lvl : '') + ' · ' + money(topVal) + ' saved'
      : '';
    const over = f.saved < 0;
    return {
      key: f.key, family: info.label, hue: info.hue,
      actualText: money(f.actual), ceilingText: money(f.cf),
      savedText: money(f.saved), negative: over,
      topLabel,
      geo: {
        track: pct(Math.max(f.actual, f.cf)),
        actual: pct(f.actual),
        saved: over ? 0 : pct(f.cf - f.actual),
        over: over ? pct(f.actual - f.cf) : 0,
      },
      vals: [f.actual, f.cf],
      aria: info.label + ': paid ' + money(f.actual) + ', would have paid ' + money(f.cf)
        + (over ? ', cost ' + money(-f.saved) + ' more' : ', saved ' + money(f.saved)),
    };
  });
  const tA = list.reduce((s, f) => s + f.actual, 0), tC = list.reduce((s, f) => s + f.cf, 0);
  const disagree = norm.waterfall.some((r) => r.savingsDisagrees);
  return {
    state: 'ok', rows,
    totals: {
      actualText: money(tA), ceilingText: money(tC), savedText: money(tC - tA),
      savedPct: tC > 0 ? Math.round(((tC - tA) / tC) * 100) : null,
    },
    note: (norm.dropped.waterfall ? norm.dropped.waterfall + ' unreadable record(s) skipped. ' : '')
      + (disagree ? 'Some savings figures were recomputed from the costs.' : ''),
  };
}

// ---- hold geometry steady between polls ----------------------------------------

// The 3-second poll refreshes numbers, but bars only move (and re-animate) when the
// data behind them moved by more than 5%. Between those moments the previous geometry
// is reused so the dashboard does not shimmer, while the text stays current.
function createPresenter() {
  const held = new Map();
  const changed = (a, b) => Math.abs(b - a) > Math.max(REL_CHANGE * Math.abs(a), MONEY_FLOOR);
  return {
    hold(key, view) {
      if (!view || view.state !== 'ok') { held.delete(key); return { ...view, animate: false }; }
      const sig = view.rows.map((r) => r.key).join('|');
      const vals = view.rows.flatMap((r) => r.vals);
      const prev = held.get(key);
      const moved = !prev || prev.sig !== sig || prev.vals.length !== vals.length
        || vals.some((v, i) => changed(prev.vals[i], v));
      if (moved) {
        held.set(key, { sig, vals, geos: view.rows.map((r) => r.geo) });
        return { ...view, animate: true };
      }
      return { ...view, animate: false, rows: view.rows.map((r, i) => ({ ...r, geo: prev.geos[i] })) };
    },
    reset() { held.clear(); },
  };
}

// ---- client: fetch once, serve from cache ----------------------------------------

// `get(path, token)` resolves { status, body } and never rejects for HTTP errors; a
// transport failure resolves { status: 0 }. Injected so tests need no socket.
function createClient({ get, token, now, ttlMs, staleMs }) {
  const clock = now || Date.now;
  const ttl = ttlMs === undefined ? 2500 : ttlMs;
  const stale = staleMs === undefined ? 60000 : staleMs;
  const presenter = createPresenter();
  let cache = null;      // { at, norm }
  let lastFail = null;   // 'gateway-down' | 'gateway-old' | 'unauthorized' | 'bad-shape'
  let inflight = null;

  function refresh() {
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(() => get(PATH, token()))
      .then((res) => {
        const status = res && res.status;
        if (status === 200) {
          const norm = normalize(res.body);
          if (norm.ok) { cache = { at: clock(), norm }; lastFail = null; } else lastFail = 'bad-shape';
        } else if (status === 404) lastFail = 'gateway-old';
        else if (status === 401 || status === 403) lastFail = 'unauthorized';
        else lastFail = 'gateway-down';
      })
      .catch(() => { lastFail = 'gateway-down'; })
      .then(() => { inflight = null; });
    return inflight;
  }

  const FAIL_TEXT = {
    'gateway-down': 'Gateway not running — start it to see savings analytics.',
    'gateway-old': UNAVAILABLE_ROUTE,
    unauthorized: 'The gateway refused the dashboard token.',
    'bad-shape': 'The gateway sent analytics this version of Cheaper cannot read.',
  };

  return {
    refresh,
    // The first call waits for one fetch (itself time-limited); every later call returns
    // the cached copy immediately and refreshes in the background.
    async snapshot() {
      if (!cache) await refresh();
      else if (clock() - cache.at >= ttl) refresh();
      if (!cache) {
        const message = FAIL_TEXT[lastFail] || 'Loading…';
        return { state: lastFail || 'loading', message, stale: false };
      }
      const isStale = !!lastFail || clock() - cache.at > stale;
      return {
        state: 'ok', stale: isStale, message: isStale && lastFail ? FAIL_TEXT[lastFail] : '',
        waterfall: presenter.hold('waterfall', waterfallView(cache.norm)),
      };
    },
  };
}

module.exports = {
  PATH, REL_CHANGE, MONEY_FLOOR, money, familyInfo, normalize, waterfallView, createPresenter, createClient,
};
