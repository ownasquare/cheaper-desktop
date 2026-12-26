#!/usr/bin/env node
'use strict';
// Behavioural tests for src/analytics.js (Workstream 7). The page-side builders were never loaded by any window and were deleted (spec 009 T041).
// No Electron, no network: the gateway is a function passed to createClient().
// Every assertion is on a value the code computed -- a width, a label, a state --
// never on the fixture echoing back.

const assert = require('assert');
const path = require('path');
const A = require(path.resolve(__dirname, '..', 'src', 'analytics.js'));

// Family labels and peek harness labels come from the brand registry in the bundled CLI (src/brand.js), so this suite loads it
// first and FAILS CLOSED when it cannot: a run that silently fell back to capitalised names would pin the wrong words.
// CHEAPER_CLI_DIR (tests only; the app has no such override) names the CLI folder when node_modules/cheaper is not linked.
const brand = require(path.resolve(__dirname, '..', 'src', 'brand.js'));
const CLI_DIR = process.env.CHEAPER_CLI_DIR || brand.cliDir({ root: path.resolve(__dirname, '..') });
if (!brand.load(CLI_DIR)) {
  console.error('test-analytics: the brand registry cannot be read under ' + CLI_DIR + ' (' + brand.status().error + ').');
  console.error('  link node_modules/cheaper (npm install) or set CHEAPER_CLI_DIR to the cheaper-app cli folder.');
  process.exit(2);
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push([name, true]); console.log('  ✓ ' + name); }
  catch (e) { results.push([name, false]); console.log('  ✗ ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}

const W = (o) => ({
  modelId: 'claude-sonnet-4-5', vendorFamily: 'claude', actualCost: 1, counterfactualCost: 4,
  savings: 3, topEffortLevel: 'medium', topSaving: 2, ...o,
});
const payload = (waterfall, more) => ({ waterfall, ...(more || {}) });

(async () => {
  console.log('contract validation');
  await test('a non-object payload is rejected whole', () => {
    for (const bad of [null, undefined, 'x', 7, [], true]) assert.strictEqual(A.normalize(bad).ok, false);
  });
  await test('absent key = unavailable (null); empty array = reported-but-empty ([])', () => {
    const n = A.normalize({ waterfall: [] });
    assert.deepStrictEqual(n.waterfall, []);
    assert.strictEqual(n.effortBreakdown, null);
    assert.strictEqual(n.tierReadiness, null);
  });
  await test('malformed records are dropped and COUNTED, valid ones survive', () => {
    const n = A.normalize(payload([
      W({}), W({ modelId: '' }), W({ actualCost: -1 }), W({ actualCost: NaN }),
      W({ counterfactualCost: 'x' }), W({ topEffortLevel: 'HIGH!!' }), null, 'junk', W({ modelId: 'ok-2' }),
    ]));
    assert.strictEqual(n.waterfall.length, 2);
    assert.strictEqual(n.dropped.waterfall, 7);
  });
  await test('savings is recomputed from the costs and a disagreement is flagged', () => {
    const r = A.normalize(payload([W({ actualCost: 1, counterfactualCost: 4, savings: 99 })])).waterfall[0];
    assert.strictEqual(r.savings, 3);
    assert.strictEqual(r.savingsDisagrees, true);
    const ok = A.normalize(payload([W({ savings: 3 })])).waterfall[0];
    assert.strictEqual(ok.savingsDisagrees, false);
  });
  await test('a record list is capped, never unbounded', () => {
    const big = Array.from({ length: 900 }, () => W({}));
    const n = A.normalize(payload(big));
    assert.strictEqual(n.waterfall.length, 500);
    assert.strictEqual(n.dropped.waterfall, 400);
  });

  console.log('money');
  await test('formats like the existing dashboard, with a real minus sign', () => {
    assert.strictEqual(A.money(1.4), '$1.40');
    assert.strictEqual(A.money(1234.56), '$1,235');
    assert.strictEqual(A.money(-0.4), '−$0.40');
    assert.strictEqual(A.money(-0.001), '$0.00', 'a rounds-to-zero loss must not print a minus');
    assert.strictEqual(A.money(null), '—');
    assert.strictEqual(A.money(NaN), '—');
  });

  console.log('waterfall view');
  await test('segments reconcile: actual + saved = ceiling = track, on a shared scale', () => {
    const v = A.waterfallView(A.normalize(payload([
      W({ vendorFamily: 'claude', modelId: 'm1', actualCost: 2, counterfactualCost: 10 }),
      W({ vendorFamily: 'openai', modelId: 'm2', actualCost: 1, counterfactualCost: 5 }),
    ])));
    assert.strictEqual(v.state, 'ok');
    const [c, o] = v.rows;
    assert.strictEqual(c.key, 'claude'); // saved $8 outranks $4
    assert.deepStrictEqual(c.geo, { track: 100, actual: 20, saved: 80, over: 0 });
    assert.deepStrictEqual(o.geo, { track: 50, actual: 10, saved: 40, over: 0 });
    assert.strictEqual(v.totals.savedText, '$12.00');
    assert.strictEqual(v.totals.savedPct, 80);
  });
  await test('rows are ordered by dollars saved, ties by name', () => {
    const v = A.waterfallView(A.normalize(payload([
      W({ vendorFamily: 'b', actualCost: 1, counterfactualCost: 2 }),
      W({ vendorFamily: 'a', actualCost: 1, counterfactualCost: 2 }),
      W({ vendorFamily: 'z', actualCost: 1, counterfactualCost: 9 }),
    ])));
    assert.deepStrictEqual(v.rows.map((r) => r.key), ['z', 'a', 'b']);
  });
  await test('records of one family are summed into one bar', () => {
    const v = A.waterfallView(A.normalize(payload([
      W({ modelId: 'a', actualCost: 1, counterfactualCost: 3 }),
      W({ modelId: 'b', actualCost: 2, counterfactualCost: 6 }),
    ])));
    assert.strictEqual(v.rows.length, 1);
    assert.strictEqual(v.rows[0].actualText, '$3.00');
    assert.strictEqual(v.rows[0].ceilingText, '$9.00');
  });
  await test('top label names the model + effort with the largest single saving', () => {
    const v = A.waterfallView(A.normalize(payload([
      W({ modelId: 'gpt-5.1-codex', vendorFamily: 'openai', topEffortLevel: 'medium', topSaving: 1.4, actualCost: 1, counterfactualCost: 4 }),
      W({ modelId: 'gpt-5.1-mini', vendorFamily: 'openai', topEffortLevel: 'low', topSaving: 0.2, actualCost: 1, counterfactualCost: 2 }),
    ])));
    assert.strictEqual(v.rows[0].topLabel, 'gpt-5.1-codex · medium · $1.40 saved');
  });
  await test('no effort knob / unset effort leaves the effort part out of the label', () => {
    for (const lvl of [null, 'none']) {
      const v = A.waterfallView(A.normalize(payload([W({ topEffortLevel: lvl, topSaving: 1 })])));
      assert.strictEqual(v.rows[0].topLabel, 'claude-sonnet-4-5 · $1.00 saved');
    }
  });
  await test('a non-positive best saving yields NO label (never claim a saving that was not made)', () => {
    const v = A.waterfallView(A.normalize(payload([W({ actualCost: 3, counterfactualCost: 3, topSaving: 0 })])));
    assert.strictEqual(v.rows[0].topLabel, '');
  });
  await test('an escalation (cost > ceiling) draws red overshoot, no amber, signed text', () => {
    const v = A.waterfallView(A.normalize(payload([W({ actualCost: 5, counterfactualCost: 4, topSaving: -1 })])));
    const r = v.rows[0];
    assert.strictEqual(r.negative, true);
    assert.strictEqual(r.savedText, '−$1.00');
    assert.deepStrictEqual(r.geo, { track: 100, actual: 100, saved: 0, over: 20 });
    assert.ok(/cost \$1\.00 more/.test(r.aria));
  });
  await test('every geometry value stays inside 0..100', () => {
    const v = A.waterfallView(A.normalize(payload([
      W({ actualCost: 1e9, counterfactualCost: 3e9 }), W({ vendorFamily: 'x', actualCost: 0, counterfactualCost: 0 }),
    ])));
    for (const r of v.rows) for (const n of Object.values(r.geo)) assert.ok(n >= 0 && n <= 100, JSON.stringify(r.geo));
  });
  await test('all-zero spend does not divide by zero', () => {
    const v = A.waterfallView(A.normalize(payload([W({ actualCost: 0, counterfactualCost: 0 })])));
    assert.deepStrictEqual(v.rows[0].geo, { track: 0, actual: 0, saved: 0, over: 0 });
    assert.strictEqual(v.totals.savedPct, null);
  });
  await test('absent key -> unavailable; empty list -> empty (different messages)', () => {
    const un = A.waterfallView(A.normalize({}));
    const em = A.waterfallView(A.normalize({ waterfall: [] }));
    assert.strictEqual(un.state, 'unavailable');
    assert.strictEqual(em.state, 'empty');
    assert.notStrictEqual(un.message, em.message);
  });
  await test('at most 8 family rows', () => {
    const recs = Array.from({ length: 12 }, (_, i) => W({ vendorFamily: 'f' + i, actualCost: 1, counterfactualCost: 2 + i }));
    assert.strictEqual(A.waterfallView(A.normalize(payload(recs))).rows.length, 8);
  });
  await test('unknown families get a stable hue outside the amber band', () => {
    const a = A.familyInfo('weirdco'), b = A.familyInfo('weirdco');
    assert.strictEqual(a.hue, b.hue);
    assert.ok(a.hue >= 60 && a.hue < 360);
    assert.strictEqual(A.familyInfo('claude').label, 'Claude');
  });
  await test('registry families: google, moonshot and microsoft get their registry label and hue (they were hashed before)', () => {
    const reg = brand.current().registry();
    for (const key of ['google', 'moonshot', 'microsoft']) {
      const p = reg.providers.find((x) => x.key === key);
      assert.ok(p, key + ' is a registry provider');
      assert.deepStrictEqual(A.familyInfo(key), { label: p.label, hue: p.hue }, key);
    }
  });
  await test('alias families keep the word they were sent and take their family hue; prototype names are unknown, not a crash', () => {
    const reg = brand.current().registry();
    const xai = reg.providers.find((x) => x.key === 'xai');
    assert.deepStrictEqual(A.familyInfo('grok'), { label: 'Grok', hue: xai.hue });
    for (const k of ['constructor', '__proto__']) {
      const f = A.familyInfo(k);
      assert.strictEqual(typeof f.label, 'string'); assert.ok(Number.isFinite(f.hue) && f.hue >= 60, k);
    }
  });

  console.log('presenter (5% re-animation rule)');
  const rowsFor = (a, c) => A.waterfallView(A.normalize(payload([W({ actualCost: a, counterfactualCost: c })])));
  await test('first render animates', () => {
    const p = A.createPresenter();
    assert.strictEqual(p.hold('w', rowsFor(1, 4)).animate, true);
  });
  await test('a <=5% change keeps the held geometry, no animation', () => {
    const p = A.createPresenter();
    const first = p.hold('w', rowsFor(10, 40));
    const next = p.hold('w', rowsFor(10.4, 41.5)); // +4% / +3.75%
    assert.strictEqual(next.animate, false);
    assert.deepStrictEqual(next.rows[0].geo, first.rows[0].geo);
    assert.strictEqual(next.rows[0].actualText, '$10.40', 'text still updates');
  });
  await test('a >5% change animates and replaces the held geometry', () => {
    const p = A.createPresenter();
    p.hold('w', rowsFor(10, 40));
    const next = p.hold('w', rowsFor(10.6, 40)); // +6%
    assert.strictEqual(next.animate, true);
    const again = p.hold('w', rowsFor(10.6, 40));
    assert.strictEqual(again.animate, false, 'a repeat of the same data does not re-animate');
  });
  await test('exactly 5% does not animate; just over does', () => {
    const p = A.createPresenter();
    p.hold('w', rowsFor(100, 400));
    assert.strictEqual(p.hold('w', rowsFor(105, 400)).animate, false);
    assert.strictEqual(p.hold('w', rowsFor(110.5, 400)).animate, true, '+5.2% vs the held 105 must animate');
  });
  await test('a new row set animates; going unavailable then back animates again', () => {
    const p = A.createPresenter();
    p.hold('w', rowsFor(1, 4));
    const two = A.waterfallView(A.normalize(payload([W({}), W({ vendorFamily: 'openai' })])));
    assert.strictEqual(p.hold('w', two).animate, true);
    p.hold('w', A.waterfallView(A.normalize({})));
    assert.strictEqual(p.hold('w', two).animate, true);
  });
  await test('sub-half-cent movement near zero never counts as a change', () => {
    const p = A.createPresenter();
    p.hold('w', rowsFor(0, 0));
    assert.strictEqual(p.hold('w', rowsFor(0.003, 0.003)).animate, false);
  });

  console.log('client (cache + states)');
  const ok = (body) => async () => ({ status: 200, body });
  await test('first snapshot waits for one fetch and returns ok', async () => {
    let calls = 0;
    const c = A.createClient({ get: async () => { calls++; return { status: 200, body: payload([W({})]) }; }, token: () => 't' });
    const s = await c.snapshot();
    assert.strictEqual(s.state, 'ok');
    assert.strictEqual(s.waterfall.state, 'ok');
    assert.strictEqual(calls, 1);
  });
  await test('the token is sent to the gateway route, and only to /analytics/v1', async () => {
    const seen = [];
    const c = A.createClient({ get: async (p, t) => { seen.push([p, t]); return { status: 200, body: {} }; }, token: () => 'TOK' });
    await c.snapshot();
    assert.deepStrictEqual(seen, [['/analytics/v1', 'TOK']]);
  });
  await test('within the TTL, snapshots are served from cache without refetching', async () => {
    let calls = 0, t = 0;
    const c = A.createClient({ get: async () => { calls++; return { status: 200, body: payload([W({})]) }; }, token: () => '', now: () => t, ttlMs: 2500 });
    await c.snapshot(); t = 1000; await c.snapshot(); t = 2000; await c.snapshot();
    assert.strictEqual(calls, 1);
  });
  await test('past the TTL a snapshot returns the cached copy at once and refetches in the background', async () => {
    let calls = 0, t = 0, release;
    const gate = new Promise((r) => { release = r; });
    const c = A.createClient({
      get: async () => { calls++; if (calls > 1) await gate; return { status: 200, body: payload([W({})]) }; },
      token: () => '', now: () => t, ttlMs: 2500,
    });
    await c.snapshot();
    t = 3000;
    const s = await c.snapshot(); // must not block on the second (gated) fetch
    assert.strictEqual(s.state, 'ok');
    assert.strictEqual(calls, 2);
    release();
  });
  await test('overlapping refreshes share ONE in-flight request', async () => {
    let calls = 0;
    const c = A.createClient({ get: async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return { status: 200, body: {} }; }, token: () => '' });
    await Promise.all([c.refresh(), c.refresh(), c.refresh()]);
    assert.strictEqual(calls, 1);
  });
  await test('404 = old gateway, 401/403 = token, 0/5xx = down, junk = bad shape; each its own state', async () => {
    const cases = [[404, 'gateway-old'], [401, 'unauthorized'], [403, 'unauthorized'], [0, 'gateway-down'], [503, 'gateway-down']];
    for (const [status, want] of cases) {
      const s = await A.createClient({ get: async () => ({ status, body: null }), token: () => '' }).snapshot();
      assert.strictEqual(s.state, want, 'status ' + status);
      assert.ok(s.message.length > 0);
    }
    const bad = await A.createClient({ get: ok('not an object'), token: () => '' }).snapshot();
    assert.strictEqual(bad.state, 'bad-shape');
  });
  await test('a thrown transport error is gateway-down, not an unhandled rejection', async () => {
    const s = await A.createClient({ get: async () => { throw new Error('ECONNREFUSED'); }, token: () => '' }).snapshot();
    assert.strictEqual(s.state, 'gateway-down');
  });
  await test('after a good fetch, a later failure keeps the last good charts and marks them stale', async () => {
    let n = 0, t = 0;
    const c = A.createClient({
      get: async () => (++n === 1 ? { status: 200, body: payload([W({})]) } : { status: 0, body: null }),
      token: () => '', now: () => t, ttlMs: 1000,
    });
    await c.snapshot();
    t = 2000; await c.snapshot(); // kicks the failing refetch
    await c.refresh();
    const s = await c.snapshot();
    assert.strictEqual(s.state, 'ok');
    assert.strictEqual(s.stale, true);
    assert.strictEqual(s.waterfall.state, 'ok');
    assert.ok(/not running/.test(s.message));
  });

  console.log('effort view');
  const E = (o) => ({ vendorFamily: 'claude', effortLevel: 'low', spend: 1, savings: 1, callCount: 10, ...o });
  const eview = (recs) => A.effortView(A.normalize({ effortBreakdown: recs }));
  await test('contract: effortLevel null is allowed, a malformed level drops the record', () => {
    const n = A.normalize({ effortBreakdown: [E({ effortLevel: null }), E({ effortLevel: 'HIGH!' }), E({ spend: -1 }), E({ savings: 'x' }), E({ vendorFamily: '' })] });
    assert.strictEqual(n.effortBreakdown.length, 1);
    assert.strictEqual(n.dropped.effortBreakdown, 4);
  });
  await test('levels are ordered none < low < medium < high < xhigh, unknowns after', () => {
    const v = eview(['xhigh', 'low', 'weird', 'none', 'high', 'medium'].map((l) => E({ effortLevel: l })));
    assert.deepStrictEqual(v.rows.map((r) => r.level), ['none', 'low', 'medium', 'high', 'xhigh', 'weird']);
  });
  await test('xhigh is shown when the gateway sends it (and is not silently merged into high)', () => {
    const v = eview([E({ effortLevel: 'high', spend: 2 }), E({ effortLevel: 'xhigh', spend: 5 })]);
    assert.deepStrictEqual(v.rows.map((r) => r.level), ['high', 'xhigh']);
    assert.strictEqual(v.rows[1].spendText, '$5.00');
  });
  await test('records of one family+level are summed', () => {
    const v = eview([E({ spend: 1, savings: 2, callCount: 3 }), E({ spend: 2, savings: 1, callCount: 4 })]);
    assert.strictEqual(v.rows.length, 1);
    assert.deepStrictEqual([v.rows[0].spendText, v.rows[0].savedText, v.rows[0].callsText], ['$3.00', '$3.00', '7 calls']);
  });
  await test('bars share ONE scale within a family, so levels compare; families do not share', () => {
    const v = eview([
      E({ effortLevel: 'low', spend: 1, savings: 4 }), E({ effortLevel: 'high', spend: 8, savings: 2 }),
      E({ vendorFamily: 'openai', effortLevel: 'low', spend: 100, savings: 50 }),
    ]);
    const by = (k) => v.rows.find((r) => r.key === k);
    assert.deepStrictEqual(by('claude|high').geo, { spend: 100, save: 25 });
    assert.deepStrictEqual(by('claude|low').geo, { spend: 12.5, save: 50 });
    assert.deepStrictEqual(by('openai|low').geo, { spend: 100, save: 50 });
  });
  await test('a vendor with no effort knob collapses to ONE bar labelled no-effort-knob', () => {
    const v = eview([E({ vendorFamily: 'meta', effortLevel: null, spend: 2, savings: 1 })]);
    assert.strictEqual(v.rows.length, 1);
    assert.strictEqual(v.rows[0].level, 'no-effort-knob');
    assert.strictEqual(v.rows[0].noKnob, true);
    assert.strictEqual(v.groups[0].noKnob, true);
  });
  await test('null levels inside a family that HAS levels are "unset", not "no-effort-knob"', () => {
    const v = eview([E({ effortLevel: 'low' }), E({ effortLevel: null })]);
    assert.deepStrictEqual(v.rows.map((r) => r.level), ['low', 'unset']);
    assert.ok(v.rows.every((r) => r.noKnob === false));
  });
  await test('a level that spent money and saved none is flagged weak; a loss is flagged and signed', () => {
    const v = eview([E({ effortLevel: 'low', spend: 1, savings: 3 }), E({ effortLevel: 'high', spend: 4, savings: 0 }), E({ effortLevel: 'xhigh', spend: 5, savings: -2 })]);
    const by = (l) => v.rows.find((r) => r.level === l);
    assert.strictEqual(by('low').weak, false);
    assert.strictEqual(by('high').weak, true);
    assert.strictEqual(by('xhigh').weak, true);
    assert.strictEqual(by('xhigh').loss, true);
    assert.strictEqual(by('xhigh').savedText, '−$2.00');
    assert.strictEqual(by('high').loss, false);
    assert.strictEqual(by('xhigh').geo.save, 40, 'a loss is drawn at its magnitude, in red');
  });
  await test('families ordered by total saved; groups carry the family totals', () => {
    const v = eview([E({ vendorFamily: 'a', savings: 1 }), E({ vendorFamily: 'b', savings: 9 }), E({ vendorFamily: 'b', effortLevel: 'high', savings: 1, spend: 2 })]);
    assert.deepStrictEqual(v.groups.map((g) => g.key), ['b', 'a']);
    assert.strictEqual(v.groups[0].savedText, '$10.00');
    assert.strictEqual(v.groups[0].spendText, '$3.00');
  });
  await test('colour: same family hue for every level, lighter with more effort; unknown level has a fallback', () => {
    const v = eview([E({ effortLevel: 'low' }), E({ effortLevel: 'xhigh' }), E({ effortLevel: 'weird' })]);
    assert.strictEqual(new Set(v.rows.map((r) => r.hue)).size, 1);
    const L = Object.fromEntries(v.rows.map((r) => [r.level, r.light]));
    assert.ok(L.low < L.xhigh);
    assert.strictEqual(L.weird, 55);
  });
  await test('absent key -> unavailable, [] -> empty; all-zero spend does not divide by zero', () => {
    assert.strictEqual(A.effortView(A.normalize({})).state, 'unavailable');
    assert.strictEqual(A.effortView(A.normalize({ effortBreakdown: [] })).state, 'empty');
    const z = eview([E({ spend: 0, savings: 0 })]);
    assert.deepStrictEqual(z.rows[0].geo, { spend: 0, save: 0 });
    assert.strictEqual(z.rows[0].weak, false, 'zero spend is not "spent money and saved none"');
  });
  await test('the client serves the effort view and holds its geometry under the 5% rule', async () => {
    const body = (spend) => ({ effortBreakdown: [E({ effortLevel: 'low', spend, savings: 5 }), E({ effortLevel: 'high', spend: 10, savings: 5 })] });
    let n = 0, t = 0;
    const c = A.createClient({ get: async () => ({ status: 200, body: body([10, 10.3, 11][n++] || 11) }), token: () => '', now: () => t, ttlMs: 1000 });
    const s1 = await c.snapshot();
    assert.strictEqual(s1.effort.state, 'ok');
    assert.strictEqual(s1.effort.animate, true);
    t = 2000; await c.snapshot(); await c.refresh();
    const s2 = await c.snapshot();
    assert.strictEqual(s2.effort.animate, false, '+3% must not re-animate');
    assert.strictEqual(s2.effort.rows[0].geo.spend, s1.effort.rows[0].geo.spend);
    t = 4000; await c.snapshot(); await c.refresh();
    const s3 = await c.snapshot();
    assert.strictEqual(s3.effort.animate, true, '+10% must re-animate');
  });

  console.log('tier readiness view');
  const R = (o) => ({ vendorFamily: 'claude', fromTier: 'sonnet', toTier: 'haiku', readyPercent: 62, ...o });
  const rv = (recs, paid) => A.readinessView(A.normalize({ tierReadiness: recs }), paid === undefined ? true : paid);
  await test('contract: readyPercent must be a number in 0..100, tiers and family non-empty', () => {
    const n = A.normalize({ tierReadiness: [R({}), R({ readyPercent: 101 }), R({ readyPercent: -1 }), R({ readyPercent: '62' }), R({ readyPercent: NaN }), R({ fromTier: '' }), R({ vendorFamily: '' })] });
    assert.strictEqual(n.tierReadiness.length, 1);
    assert.strictEqual(n.dropped.tierReadiness, 6);
  });
  await test('free (or unknown plan) sees a locked card and NO scores', () => {
    const v = rv([R({})], false);
    assert.strictEqual(v.state, 'locked');
    assert.deepStrictEqual(v.pills, []);
  });
  await test('paid + data: spec wording, sorted most-ready first, percent rounded', () => {
    const v = rv([R({ vendorFamily: 'grok', fromTier: '4.7', toTier: '4.6', readyPercent: 40.6 }), R({})]);
    assert.deepStrictEqual(v.pills.map((p) => p.text), ['Claude Sonnet → Haiku: 62% ready', 'Grok 4.7 → 4.6: 41% ready']);
    assert.strictEqual(v.pills[1].fill, 40.6);
  });
  await test('tier names: plain words are capitalised; versions and model ids are left as the gateway sent them', () => {
    const v = rv([R({ vendorFamily: 'openai', fromTier: 'gpt-5.1-codex', toTier: 'gpt-5.1-mini', readyPercent: 73 })]);
    assert.strictEqual(v.pills[0].text, 'OpenAI gpt-5.1-codex → gpt-5.1-mini: 73% ready');
  });
  await test('paid + key absent -> "does not report" (no number invented); [] -> empty; failed fetch -> its message', () => {
    const un = A.readinessView(A.normalize({}), true);
    assert.strictEqual(un.state, 'unavailable');
    assert.deepStrictEqual(un.pills, []);
    assert.strictEqual(A.readinessView(A.normalize({ tierReadiness: [] }), true).state, 'empty');
    const failed = A.readinessView(null, true, 'Gateway not running');
    assert.strictEqual(failed.state, 'unavailable');
    assert.strictEqual(failed.message, 'Gateway not running');
  });
  await test('at most 12 pills', () => {
    const recs = Array.from({ length: 20 }, (_, i) => R({ vendorFamily: 'f' + i, readyPercent: i }));
    assert.strictEqual(rv(recs).pills.length, 12);
  });
  await test('client: paid() gates the card; a throwing or missing paid() fails CLOSED to locked', async () => {
    const get = async () => ({ status: 200, body: { tierReadiness: [R({})] } });
    const sNo = await A.createClient({ get, token: () => '' }).snapshot();
    assert.strictEqual(sNo.readiness.state, 'locked');
    const sThrow = await A.createClient({ get, token: () => '', paid: () => { throw new Error('boom'); } }).snapshot();
    assert.strictEqual(sThrow.readiness.state, 'locked');
    const sFree = await A.createClient({ get, token: () => '', paid: () => false }).snapshot();
    assert.strictEqual(sFree.readiness.state, 'locked');
    assert.ok(!JSON.stringify(sFree).includes('62'), 'a free client must not even receive the scores');
    const sPaid = await A.createClient({ get, token: () => '', paid: () => true }).snapshot();
    assert.strictEqual(sPaid.readiness.state, 'ok');
    assert.strictEqual(sPaid.readiness.pills.length, 1);
  });
  await test('client: re-checks the plan on every snapshot (upgrade/downgrade takes effect without a restart)', async () => {
    let paid = false;
    const c = A.createClient({ get: async () => ({ status: 200, body: { tierReadiness: [R({})] } }), token: () => '', paid: () => paid });
    assert.strictEqual((await c.snapshot()).readiness.state, 'locked');
    paid = true;
    assert.strictEqual((await c.snapshot()).readiness.state, 'ok');
    paid = false;
    assert.strictEqual((await c.snapshot()).readiness.state, 'locked');
  });
  await test('client: while the gateway is down a paid user sees why, a free user still sees locked', async () => {
    const get = async () => ({ status: 0, body: null });
    const p = await A.createClient({ get, token: () => '', paid: () => true }).snapshot();
    assert.strictEqual(p.readiness.state, 'unavailable');
    assert.ok(/not running/.test(p.readiness.message));
    assert.strictEqual((await A.createClient({ get, token: () => '', paid: () => false }).snapshot()).readiness.state, 'locked');
  });

  console.log('peek view');
  const H = (o) => ({ label: 'Claude Code', status: 'supported', calls: 40, downgradable: 10, dollarsSaved: 4.2, examples: [], ...o });
  const rep = (hs, totals) => ({ harnesses: hs, totals: totals || {} });
  await test('mini bar = downgradable/calls, counted as "tier moves"; dollars come through untouched', () => {
    const v = A.peekView(rep([H({})]));
    assert.strictEqual(v.state, 'ok');
    assert.strictEqual(v.harnesses[0].geo.down, 25);
    assert.strictEqual(v.harnesses[0].countText, '10/40 tier moves');
    assert.strictEqual(v.harnesses[0].ratioText, '25%');
    assert.strictEqual(v.harnesses[0].savedText, '$4.20');
  });
  await test('dollars with zero tier moves: 0% bar, dollars still shown (the two sets are not nested)', () => {
    const h = A.peekView(rep([H({ downgradable: 0, dollarsSaved: 1.2 })])).harnesses[0];
    assert.strictEqual(h.geo.down, 0);
    assert.strictEqual(h.savedText, '$1.20');
    assert.strictEqual(h.countText, '0/40 tier moves');
  });
  await test('hostile counts are clamped: downgradable > calls cannot exceed 100%; negatives are 0', () => {
    assert.strictEqual(A.peekView(rep([H({ downgradable: 99 })])).harnesses[0].geo.down, 100);
    assert.strictEqual(A.peekView(rep([H({ downgradable: 99 })])).harnesses[0].countText, '40/40 tier moves', 'the printed count must be clamped too');
    assert.strictEqual(A.peekView(rep([H({ downgradable: -5 })])).harnesses[0].geo.down, 0);
    assert.strictEqual(A.peekView(rep([H({ downgradable: NaN })])).harnesses[0].geo.down, 0);
  });
  await test('a harness with no calls keeps its note and gets no bar; empty harnesses are dropped', () => {
    const v = A.peekView(rep([H({ calls: 0, note: 'not installed' }), H({ label: 'Empty', calls: 0, note: '', error: '' })]));
    assert.strictEqual(v.harnesses.length, 1);
    assert.strictEqual(v.harnesses[0].hasCalls, false);
    assert.strictEqual(v.harnesses[0].note, 'not installed');
    assert.strictEqual(v.harnesses[0].savedText, '');
  });
  await test('unknown harness status degrades to "unsupported", never passes through', () => {
    assert.strictEqual(A.peekView(rep([H({ status: '<b>x' })])).harnesses[0].status, 'unsupported');
  });
  await test('opportunities: top five across harnesses, micro bar relative to the LARGEST', () => {
    const ex = (saved, to) => ({ from: 'opus', to: to || 'haiku', text: 't' + saved, saved });
    const v = A.peekView(rep([H({ examples: [ex(8), ex(2), ex(1)] }), H({ label: 'Codex', examples: [ex(4), ex(3), ex(0.5)] })]));
    assert.deepStrictEqual(v.opportunities.map((o) => o.savedText), ['$8.00', '$4.00', '$3.00', '$2.00', '$1.00']);
    assert.deepStrictEqual(v.opportunities.map((o) => o.geo.bar), [100, 50, 37.5, 25, 12.5]);
  });
  await test('opportunity tier class is allow-listed; a non-saving entry draws a zero bar', () => {
    const v = A.peekView(rep([H({ examples: [{ from: 'x', to: 'gpt-5', text: 'a', saved: 2 }, { from: 'x', to: 'haiku', text: 'b', saved: -1 }] })]));
    assert.strictEqual(v.opportunities[0].to, '');
    assert.strictEqual(v.opportunities[1].geo.bar, 0);
  });
  await test('annualised line: shown only for a positive finite figure, worded as a projection', () => {
    assert.strictEqual(A.peekView(rep([H({})], { annualizedSaved: 1234 })).annualText, 'At current run rate: ~$1,234/yr projected');
    for (const bad of [0, -3, NaN, null, undefined, '12']) assert.strictEqual(A.peekView(rep([H({})], { annualizedSaved: bad })).annualText, '');
  });
  await test('an error or empty report is "unavailable", not a chart', () => {
    for (const bad of [null, undefined, { error: 'boom' }, 'x']) assert.strictEqual(A.peekView(bad).state, 'unavailable');
    assert.strictEqual(A.peekView({ error: 'boom' }).message, 'boom');
  });

  const failed = results.filter((r) => !r[1]).length;
  console.log('\n  ' + (failed ? failed + ' FAILED of ' + results.length : 'all ' + results.length + ' analytics tests passed'));
  process.exit(failed ? 1 : 0);
})();
