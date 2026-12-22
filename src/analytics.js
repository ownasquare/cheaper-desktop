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

// Family labels and hues come from the brand registry that ships in the bundled CLI (src/brand.js), the same words and
// hues the CLI and the gateway dashboard use. This file holds no provider roster. The registry's hues are all >= 60, so
// they stay outside the amber band that is reserved for "savings" in this UI. A family the registry does not know gets a
// stable hue from its name, never a random one, and its own name capitalised.
const brand = require('./brand');
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return 60 + (h % 300);
}
const capitalise = (k) => (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Unknown');
// The shared core indexes names in plain objects, so a lookup of 'constructor' or '__proto__' answers with a known entity that
// has no label. Only an entity with a real label and hue counts as found.
const usable = (e) => !!e && e.known !== false && typeof e.label === 'string' && e.label !== '' && typeof e.hue === 'number' && Number.isFinite(e.hue);
function familyInfo(key) {
  const k = String(key || '').toLowerCase();
  const core = brand.current();
  if (core && k) {
    try {
      // A canonical provider key (anthropic, openai, google, xai, moonshot, microsoft ...): the registry's label and hue.
      const p = core.providerByKey(k);
      if (usable(p)) return { label: p.label, hue: p.hue };
      // An alias the gateway might send (claude, codex, gemini, grok, kimi ...): keeps the word it was sent, takes its family's hue.
      const a = core.provider(k);
      if (usable(a)) return { label: capitalise(k), hue: a.hue };
    } catch { /* an unreadable registry is the same as none */ }
  }
  return { label: capitalise(k), hue: hashHue(k) };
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

// ---- reasoning-level comparison ------------------------------------------------

// Display order for the levels the gateway may send. Anything else sorts after these, by
// name, so an unknown level is shown rather than dropped.
const LEVEL_ORDER = ['none', 'low', 'medium', 'high', 'xhigh'];
// Lightness ramp inside one family's hue: more effort = lighter. 55 for an unknown level.
const LEVEL_LIGHT = { none: 36, low: 46, medium: 57, high: 68, xhigh: 78, unset: 42 };
const NO_KNOB = 'no-effort-knob';

function levelRank(l) {
  const i = LEVEL_ORDER.indexOf(l);
  return i === -1 ? LEVEL_ORDER.length : i;
}

// effortLevel null means "this vendor has no effort knob" (Llama, Composer): that family
// collapses to ONE bar labelled so, so the absence is stated instead of looking like missing
// data. A family that has real levels AND some null records keeps the nulls as "unset".
function effortView(norm) {
  if (!norm || !norm.ok || norm.effortBreakdown === null) {
    return { state: 'unavailable', message: UNAVAILABLE_ROUTE, rows: [], groups: [] };
  }
  const fams = new Map();
  for (const r of norm.effortBreakdown) {
    let f = fams.get(r.vendorFamily);
    if (!f) { f = { key: r.vendorFamily, levels: new Map() }; fams.set(r.vendorFamily, f); }
    const c = f.levels.get(r.effortLevel) || { spend: 0, savings: 0, calls: 0 };
    c.spend += r.spend; c.savings += r.savings; c.calls += r.callCount;
    f.levels.set(r.effortLevel, c);
  }
  if (!fams.size) {
    return { state: 'empty', message: 'No effort data yet — it appears once routed calls carry a reasoning level.', rows: [], groups: [] };
  }
  const famList = [...fams.values()].map((f) => {
    const t = [...f.levels.values()].reduce((a, c) => ({ spend: a.spend + c.spend, savings: a.savings + c.savings }), { spend: 0, savings: 0 });
    return { ...f, total: t };
  }).sort((a, b) => (b.total.savings - a.total.savings) || (a.key < b.key ? -1 : 1)).slice(0, MAX_ROWS);

  const rows = [], groups = [];
  for (const f of famList) {
    const info = familyInfo(f.key);
    const hasKnob = [...f.levels.keys()].some((l) => l !== null);
    const entries = [...f.levels.entries()].map(([lvl, c]) => ({
      lvl, c, label: lvl === null ? (hasKnob ? 'unset' : NO_KNOB) : lvl,
    })).sort((a, b) => {
      const ra = a.lvl === null ? 99 : levelRank(a.lvl), rb = b.lvl === null ? 99 : levelRank(b.lvl);
      return (ra - rb) || (a.label < b.label ? -1 : 1);
    });
    // One scale PER FAMILY: the question is how a family's levels compare with each other.
    const scale = Math.max(...entries.map((e) => Math.max(e.c.spend, Math.abs(e.c.savings))), 0);
    const pct = (n) => (scale > 0 ? clampPct(r1((Math.abs(n) / scale) * 100)) : 0);
    groups.push({
      key: f.key, label: info.label, hue: info.hue, noKnob: !hasKnob,
      spendText: money(f.total.spend), savedText: money(f.total.savings),
    });
    for (const e of entries) {
      const loss = e.c.savings < -MONEY_FLOOR;
      // A level whose calls cost money but saved none is the one worth noticing.
      const weak = e.c.spend > MONEY_FLOOR && e.c.savings <= MONEY_FLOOR;
      rows.push({
        key: f.key + '|' + (e.lvl === null ? '~' : e.lvl), familyKey: f.key, family: info.label,
        hue: info.hue, level: e.label, light: LEVEL_LIGHT[e.lvl === null ? 'unset' : e.lvl] || 55,
        noKnob: !hasKnob,
        spendText: money(e.c.spend), savedText: money(e.c.savings), callsText: e.c.calls + (e.c.calls === 1 ? ' call' : ' calls'),
        loss, weak,
        geo: { spend: pct(e.c.spend), save: pct(e.c.savings) },
        vals: [e.c.spend, e.c.savings],
        aria: info.label + ' ' + e.label + ': spent ' + money(e.c.spend) + ', '
          + (loss ? 'lost ' + money(-e.c.savings) : 'saved ' + money(e.c.savings)) + ' over ' + e.c.calls + ' calls',
      });
    }
  }
  return {
    state: 'ok', rows, groups,
    note: norm.dropped.effortBreakdown ? norm.dropped.effortBreakdown + ' unreadable record(s) skipped.' : '',
  };
}

// ---- tier migration readiness (7.6) ------------------------------------------------

const MAX_PILLS = 12;
// "sonnet" -> "Sonnet", but a version or model id ("4.7", "gpt-5.1-mini") is left exactly as sent.
const capWord = (s) => { const t = String(s || ''); return /^[a-z]+$/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1) : t; };

// Forward-looking twin of the waterfall: not what saved money, but what COULD if a family
// moved down one tier. Paid plans only (it depends on fingerprint scores). The percentages
// are the gateway's; when the gateway sends none, the card says so and no number is made up.
function readinessView(norm, paid, failMessage) {
  if (!paid) {
    return { state: 'locked', message: 'Tier migration readiness is included with paid plans.', pills: [] };
  }
  if (!norm || !norm.ok) {
    return { state: 'unavailable', message: failMessage || UNAVAILABLE_ROUTE, pills: [] };
  }
  if (norm.tierReadiness === null) {
    return { state: 'unavailable', message: 'This gateway does not report tier readiness yet.', pills: [] };
  }
  if (!norm.tierReadiness.length) {
    return { state: 'empty', message: 'No readiness scores reported yet.', pills: [] };
  }
  const pills = [...norm.tierReadiness]
    .sort((a, b) => (b.readyPercent - a.readyPercent) || (a.vendorFamily < b.vendorFamily ? -1 : 1))
    .slice(0, MAX_PILLS)
    .map((r) => {
      const pct = Math.round(r.readyPercent);
      const text = familyInfo(r.vendorFamily).label + ' ' + capWord(r.fromTier) + ' → ' + capWord(r.toTier) + ': ' + pct + '% ready';
      return { key: r.vendorFamily + '|' + r.fromTier + '|' + r.toTier, text, pct, fill: clampPct(r.readyPercent) };
    });
  return {
    state: 'ok', pills,
    note: norm.dropped.tierReadiness ? norm.dropped.tierReadiness + ' unreadable record(s) skipped.' : '',
  };
}

// ---- savings peek (7.5) -----------------------------------------------------------

// The peek runs locally over the user's own chat logs, so this needs no gateway route.
// Input is the report `cheaper peek` already returns: harnesses[] with calls/downgradable/
// dollarsSaved/examples[], and totals. Output adds geometry only; it invents no number.
const PEEK_STATUS = ['supported', 'experimental'];
const PEEK_TIERS = ['haiku', 'sonnet', 'opus'];

// The name a harness row is printed under: the registry's own label for the CLI's stable key (or, for an older CLI that sends
// none, for the label it sent), so the desktop prints the same name the CLI and the dashboard do. A harness the registry does
// not know keeps the cleaned label the CLI sent.
function harnessName(h) {
  const sent = cleanStr(String(h.label || ''), 60);
  const core = brand.current();
  if (core) {
    try {
      const e = (typeof h.key === 'string' && h.key ? core.harnessByKey(h.key) : null) || core.harness(h.label);
      if (usableName(e)) return { label: e.label, fromRegistry: true };
    } catch { /* an unreadable registry is the same as none */ }
  }
  return { label: sent || 'Unknown', fromRegistry: false };
}
const usableName = (e) => !!e && e.known !== false && typeof e.label === 'string' && e.label !== '';

function peekView(report) {
  if (!report || typeof report !== 'object' || report.error) {
    return { state: 'unavailable', message: String((report && report.error) || 'no result'), harnesses: [], opportunities: [] };
  }
  const hs = (Array.isArray(report.harnesses) ? report.harnesses : []).filter((h) => h && (h.calls || h.note || h.error));
  const harnesses = hs.map((h) => {
    const calls = isNum(h.calls) && h.calls > 0 ? h.calls : 0;
    const down = isNum(h.downgradable) && h.downgradable > 0 ? Math.min(h.downgradable, calls) : 0;
    const ratio = calls ? down / calls : null;
    const name = harnessName(h);
    return {
      // The CLI's stable key (claude-code, codex ...) when it sends one, so a row can be matched to the registry; the cleaned
      // label is only the fallback for a CLI that sends none.
      key: cleanStr(h.key, 60) || cleanStr(String(h.label || ''), 60) || 'harness',
      label: name.label,
      // Identity the CLI attached to the row, passed through untouched when it is a plain object; null otherwise.
      brand: h.brand && typeof h.brand === 'object' && !Array.isArray(h.brand) ? h.brand : null,
      status: PEEK_STATUS.includes(h.status) ? h.status : 'unsupported',
      hasCalls: calls > 0,
      ratioText: ratio === null ? '' : Math.round(ratio * 100) + '%',
      // "tier moves", not "calls": scan.js documents that `downgradable` (tier rank) and the dollars
      // (served MODEL) are different, non-nested populations, so the count must say what it counts.
      countText: calls ? down + '/' + calls + ' tier moves' : '',
      savedText: calls ? money(h.dollarsSaved) : '',
      note: calls ? '' : String(h.note || h.error || '—').slice(0, 160),
      geo: { down: ratio === null ? 0 : clampPct(r1(ratio * 100)) },
      vals: [down, calls],
      aria: (name.fromRegistry ? name.label : String(h.label || 'harness')) + ': ' + down + ' of ' + calls + ' calls could have used a cheaper model',
    };
  });
  const ex = [];
  for (const h of (Array.isArray(report.harnesses) ? report.harnesses : [])) {
    for (const e of (h && Array.isArray(h.examples) ? h.examples : [])) if (e && isNum(e.saved)) ex.push(e);
  }
  ex.sort((a, b) => b.saved - a.saved);
  const top = ex.slice(0, 5);
  const biggest = top.length ? Math.max(top[0].saved, 0) : 0;
  const opportunities = top.map((e) => ({
    from: cleanStr(String(e.from || ''), 20), to: PEEK_TIERS.includes(e.to) ? e.to : '',
    toLabel: cleanStr(String(e.to || ''), 20),
    text: String(e.text || '').slice(0, 200), savedText: money(e.saved),
    // Relative to the LARGEST entry, so the ranking is visual before it is numerical.
    geo: { bar: biggest > 0 ? clampPct(r1((Math.max(e.saved, 0) / biggest) * 100)) : 0 },
  }));
  const ann = report.totals && report.totals.annualizedSaved;
  return {
    state: 'ok', animate: true, harnesses, opportunities,
    annualText: isNum(ann) && ann > 0 ? 'At current run rate: ~' + money(ann) + '/yr projected' : '',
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
function createClient({ get, token, now, ttlMs, staleMs, paid }) {
  // `paid()` is the plan seam: true only for a paid subscription. Absent = free, so a missing
  // account layer can never unlock a paid card.
  const isPaid = () => { try { return !!(paid && paid()); } catch { return false; } };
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
        return { state: lastFail || 'loading', message, stale: false, readiness: readinessView(null, isPaid(), message) };
      }
      const isStale = !!lastFail || clock() - cache.at > stale;
      return {
        state: 'ok', stale: isStale, message: isStale && lastFail ? FAIL_TEXT[lastFail] : '',
        waterfall: presenter.hold('waterfall', waterfallView(cache.norm)),
        effort: presenter.hold('effort', effortView(cache.norm)),
        readiness: readinessView(cache.norm, isPaid()),
      };
    },
  };
}

module.exports = {
  PATH, REL_CHANGE, MONEY_FLOOR, money, familyInfo, normalize, waterfallView, effortView, readinessView, peekView, createPresenter, createClient,
};
