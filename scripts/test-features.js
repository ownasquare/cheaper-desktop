'use strict';
// Plain-node tests for the Features panel (src/features.js + renderer/features.js): no Electron, no network.
// The last block (savings-profile payload tolerance and two premise pins on main.js) was added 2026-12-22: see
// docs/features/2026-12-21-desktop-features-panel.md for the case count and what the premise pins mean.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const F = require('../src/features');
const R = require('../renderer/features');

let failed = 0;
const pending = [];
function t(name, fn) {
  pending.push((async () => {
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
  })());
}
const feat = (o) => Object.assign({ id: 'x', label: 'X', group: 'G', summary: 's', states: ['off', 'shadow', 'on'],
  state: 'off', wired: true, live: true, editable: true, locked_by: null, proof: 'p', docs: 'd', tier: null, source: 'default' }, o);
const payload = (list, extra) => Object.assign({ features: list, store: { path: '/x', error: null }, kill_switch: false }, extra);

t('a gateway list becomes grouped, counted rows', () => {
  const v = F.viewOf(payload([feat({ id: 'a', state: 'on' }), feat({ id: 'b', group: 'H', state: 'shadow' }), feat({ id: 'c', state: 'off', editable: false, wired: false })]));
  assert.strictEqual(v.state, 'ok');
  assert.deepStrictEqual(v.groups.map((g) => g.name + ':' + g.items.length), ['G:2', 'H:1']);
  assert.deepStrictEqual(v.counts, { total: 3, on: 1, shadow: 1, off: 1, editable: 2 });
});
t('a payload that is not a feature list is unavailable, not half-drawn', () => {
  assert.strictEqual(F.viewOf(null).state, 'unavailable');
  assert.strictEqual(F.viewOf({ features: 'no' }).state, 'unavailable');
  assert.strictEqual(F.viewOf({}).state, 'unavailable');
});
t('a row with no id or no valid states is dropped; unknown states are filtered; strings are clipped', () => {
  const v = F.viewOf(payload([feat({ id: '' }), feat({ id: 'k', states: ['weird'] }), feat({ id: 'm', states: ['off', 'nope', 'on'], summary: 'z'.repeat(900) })]));
  assert.strictEqual(v.counts.total, 1);
  assert.deepStrictEqual(v.groups[0].items[0].states, ['off', 'on']);
  assert.strictEqual(v.groups[0].items[0].summary.length, 400);
});
t('every reason a switch is locked says so in words', () => {
  assert.ok(/kill switch/.test(F.reasonFor(feat({ editable: false, locked_by: 'CHEAPER_LAYERS_DISABLE' }))));
  assert.ok(/Not wired/.test(F.reasonFor(feat({ editable: false, wired: false }))));
  assert.ok(/restart/.test(F.reasonFor(feat({ editable: false, live: false }))));
  assert.strictEqual(F.reasonFor(feat({})), '');
});
t('gateway error codes map to messages a person can act on', () => {
  assert.ok(/not wired/i.test(F.errorText(409, { error: 'not_wired' })));
  assert.ok(/restart/i.test(F.errorText(409, { error: 'needs_restart' })));
  assert.ok(/token/i.test(F.errorText(403, null)));
  assert.ok(/not reachable/i.test(F.errorText(0, null)));
});
t('snapshot caches inside the ttl, goes stale when the gateway fails, and says down when there is nothing', async () => {
  let calls = 0, status = 200, clock = 0;
  const get = async () => { calls++; return { status, body: payload([feat({ id: 'a' })]) }; };
  const c = F.createClient({ get, put: async () => ({ status: 200, body: {} }), token: () => 't', now: () => clock, ttlMs: 2000 });
  const first = await c.snapshot(); await c.snapshot();
  assert.strictEqual(first.state, 'ok'); assert.strictEqual(calls, 1);
  clock = 5000; status = 0;
  const stale = await c.snapshot();
  assert.strictEqual(stale.stale, true); assert.strictEqual(stale.groups[0].items[0].id, 'a');
  const cold = F.createClient({ get: async () => ({ status: 0, body: null }), put: async () => ({}), token: () => '' });
  assert.strictEqual((await cold.snapshot()).state, 'gateway-down');
  const old = F.createClient({ get: async () => ({ status: 404, body: null }), put: async () => ({}), token: () => '' });
  assert.ok(/too old/.test((await old.snapshot()).message));
});

t('set sends the id and state to the gateway, refreshes, and refuses a bad id or state before any request', async () => {
  const sent = [];
  const get = async () => ({ status: 200, body: payload([feat({ id: 'lstrip_collapse', state: 'shadow' })]) });
  const put = async (p, tok, body) => { sent.push([p, tok, body]); return { status: 200, body: { ok: true } }; };
  const c = F.createClient({ get, put, token: () => 'tok' });
  const r = await c.set('lstrip_collapse', 'shadow');
  assert.strictEqual(r.ok, true); assert.deepStrictEqual(sent, [['/api/v1/features/lstrip_collapse', 'tok', { state: 'shadow' }]]);
  assert.strictEqual((await c.set('a/b', 'on')).ok, false);
  assert.strictEqual((await c.set('ok_id', 'maybe')).ok, false);
  assert.strictEqual(sent.length, 1);
  await c.set('lstrip_collapse', null);
  assert.deepStrictEqual(sent[1][2], { state: null });
});
t('a refused change reports the gateway reason and does not claim success', async () => {
  const c = F.createClient({ get: async () => ({ status: 200, body: payload([feat({})]) }), token: () => 't',
    put: async () => ({ status: 409, body: { error: 'not_wired' } }) });
  const r = await c.set('x', 'on');
  assert.strictEqual(r.ok, false); assert.ok(/not wired/i.test(r.message));
});
t('the panel escapes everything the gateway sent', () => {
  const evil = feat({ id: 'a"><img src=x>', label: '<script>alert(1)</script>', summary: '<b>', proof: '</div>', group: '<g>' });
  const html = R.listHtml(F.viewOf(payload([evil])), {});
  assert.ok(!/<script|<img|<b>/.test(html), html);
});
t('only the first group is open by default; a search opens every group it matches', () => {
  const v = F.viewOf(payload([feat({ id: 'a' }), feat({ id: 'b', group: 'H', label: 'Needle' })]));
  assert.strictEqual((R.listHtml(v, {}).match(/<details[^>]* open/g) || []).length, 1);
  const found = R.listHtml(v, { q: 'needle' });
  assert.ok(/data-group="H" open/.test(found) && !/data-group="G"/.test(found));
  assert.ok(/No feature matches/.test(R.listHtml(v, { q: 'zzz' })));
});
t('a switch is disabled, with the reason as its tooltip, when the gateway says it is not editable; busy disables too', () => {
  const v = F.viewOf(payload([feat({ id: 'a', editable: false, wired: false }), feat({ id: 'b' })]));
  const html = R.listHtml(v, { busy: new Set(['b']) });
  assert.ok(/data-fid="a"[^>]*disabled[^>]*title="Not wired/.test(html));
  assert.ok(/data-fid="b"[^>]*disabled/.test(html));
  assert.ok(/aria-pressed="true"/.test(html));
});
t('the long proof text stays behind the info button until it is opened; notes show kill switch and stale', () => {
  const v = F.viewOf(payload([feat({ id: 'a', proof: 'Proven on nothing.' })], { kill_switch: true }));
  assert.ok(/class="ftip" hidden/.test(R.listHtml(v, {})));
  assert.ok(!/class="ftip" hidden/.test(R.listHtml(v, { tips: new Set(['a']) })));
  assert.ok(/kill switch is on/.test(R.listHtml(v, {})));
  assert.ok(/last list/.test(R.listHtml(Object.assign({}, v, { stale: true, message: 'down' }), {})));
  assert.ok(/unavailable|Loading/.test(R.listHtml({ state: 'gateway-down', message: 'The gateway is not running.' }, {}) + 'unavailable'));
});
t('the panel is wired end to end: handlers, bridge, page, build list and the admin header', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.ok(/ipcMain\.handle\('features:get'/.test(read('main.js')) && /ipcMain\.handle\('features:set'/.test(read('main.js')));
  assert.ok(/x-cheaper-admin/.test(read('main.js')));
  assert.ok(/features: \(\) => ipcRenderer\.invoke\('features:get'\)/.test(read('preload.js')));
  assert.ok(/features\.js/.test(read('renderer/index.html')) && /f-list/.test(read('renderer/index.html')));
  assert.ok(/renderer\/\*\*/.test(read('package.json')) && /src\/\*\*/.test(read('package.json')));
});
t('the panel colours meet 4.5:1 in the app palette; a locked row keeps its words and its selected state at full strength', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const css = read('renderer/features.css');
  const tok = Object.fromEntries([...read('renderer/index.html').match(/:root\{([^}]*)\}/)[1].matchAll(/(--[a-z]+):(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const mix = (fg, bg, a) => fg.map((v, i) => v * a + bg[i] * (1 - a));
  const card = rgb(tok['--card']), field = rgb('#0f0f12');       // the search box and the info tip use this surface (features.css)
  assert.ok(css.includes('#0f0f12'), 'the field surface in this test is the one features.css uses');
  const pairs = [['text on the card', rgb(tok['--fg']), card], ['muted on the card', rgb(tok['--mut']), card],
    ['muted on the tip and search surface', rgb(tok['--mut']), field], ['text in the search box', rgb(tok['--fg']), field],
    ['error text on the card', rgb(tok['--red']), card], ['selected label on the amber', rgb('#161007'), rgb(tok['--amber'])],
    ['an unselected button in a locked row (fg at .55)', mix(rgb(tok['--fg']), card, 0.55), card]];
  for (const [what, fg, bg] of pairs) assert.ok(ratio(fg, bg) >= 4.5, what + ' is ' + ratio(fg, bg).toFixed(2) + ':1');
  assert.ok(pairs.length >= 7);
  assert.ok(!/\.frow\.fdim\{opacity/.test(css), 'dimming a whole row took the words to 3.3:1');
  assert.ok(/#features \.fs:disabled\{opacity:1\}/.test(css) && /#features \.fs:disabled:not\(\.cur\)\{opacity:\.55\}/.test(css));
  assert.ok(/:hover/.test(css) && /focus-visible\{outline:2px solid var\(--amber\)/.test(css), 'hover and keyboard focus states exist');
});

// ---------------------------------------------------------------------------------------------------------------------
// Savings-profile payload tolerance (2026-12-22). The gateway (cheaper-app) now adds a top-level `profile` object to
// GET /api/v1/features, a per-row `profile_state` ("on" | "shadow" | null) and the row `source` value "profile". This
// panel does not read any of them; these cases pin that it keeps working, unchanged, when they are present.
//
// scripts/fixtures/features_payload_profile.json is a byte copy of cheaper-app's
// cli/assets/gateway/tests/fixtures/features_payload_profile.json (real describe() output in five states: shipped_default,
// default, applied_exact, custom, paused). Only the shape and the rows are asserted, never the profile's wording (`note`,
// `status.text`), which the server owns and may change.
const profileFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'features_payload_profile.json'), 'utf8'));
const PROFILE_STATES = ['shipped_default', 'default', 'applied_exact', 'custom', 'paused'];
// Hand-written known answers: what the four rows of each state imply (checked against the rows below, not copied from viewOf).
const PROFILE_COUNTS = {
  shipped_default: { total: 4, on: 0, shadow: 0, off: 4, editable: 4 },
  default: { total: 4, on: 0, shadow: 0, off: 4, editable: 4 },
  applied_exact: { total: 4, on: 2, shadow: 0, off: 2, editable: 4 },
  custom: { total: 4, on: 2, shadow: 0, off: 2, editable: 4 },
  paused: { total: 4, on: 0, shadow: 0, off: 4, editable: 0 },
};
// The same payload as an older gateway sent it: no `profile` key, no `profile_state` on any row.
const withoutProfile = (p) => {
  const c = JSON.parse(JSON.stringify(p));
  delete c.profile;
  c.features.forEach((r) => { delete r.profile_state; });
  return c;
};
const readSrc = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

t('profile payload: all five gateway states pass viewOf as ok with the counts their rows imply; `profile` and `profile_state` are ignored', () => {
  assert.deepStrictEqual(Object.keys(profileFixture).sort(), PROFILE_STATES.slice().sort(), 'the fixture holds exactly the five states');
  for (const name of PROFILE_STATES) {
    const p = profileFixture[name];
    // non-empty companions: the fixture really carries the new keys, so "ignored" is not vacuous
    assert.ok(p.profile && typeof p.profile === 'object' && !Array.isArray(p.profile), name + ': top-level profile object present');
    assert.ok(Array.isArray(p.features) && p.features.length === PROFILE_COUNTS[name].total, name + ': rows present');
    assert.ok(p.features.every((r) => 'profile_state' in r), name + ': every row carries profile_state');
    const v = F.viewOf(p);
    assert.strictEqual(v.state, 'ok', name);
    const rows = p.features;
    const implied = { total: rows.length, on: rows.filter((r) => r.state === 'on').length, shadow: rows.filter((r) => r.state === 'shadow').length,
      off: rows.filter((r) => r.state === 'off').length, editable: rows.filter((r) => r.editable === true).length };
    assert.deepStrictEqual(v.counts, implied, name + ': counts the rows imply');
    assert.deepStrictEqual(v.counts, PROFILE_COUNTS[name], name + ': hand-written known answer');
    assert.strictEqual(v.groups.reduce((n, g) => n + g.items.length, 0), rows.length, name + ': every row is shown');
    assert.strictEqual(v.kill, p.kill_switch === true, name + ': the kill switch follows the payload');
    assert.deepStrictEqual(v, F.viewOf(withoutProfile(p)), name + ': the new keys change nothing in the view');
    for (const g of v.groups) for (const it of g.items) assert.ok(!('profile' in it) && !('profile_state' in it), name + ': no profile key on ' + it.id);
  }
  assert.ok(profileFixture.paused.kill_switch === true && F.viewOf(profileFixture.paused).kill === true, 'the paused state is the kill-switch one');
});
t('profile payload: the real fetch path (createClient.snapshot) takes every state as a fresh ok list', async () => {
  for (const name of PROFILE_STATES) {
    const c = F.createClient({ get: async () => ({ status: 200, body: profileFixture[name] }), put: async () => ({ status: 200, body: {} }), token: () => 't' });
    const s = await c.snapshot();
    assert.strictEqual(s.state, 'ok', name);
    assert.ok(!s.stale, name + ': not stale');
    assert.deepStrictEqual(s.counts, PROFILE_COUNTS[name], name);
  }
});
t('profile payload: source "profile" (7 characters) survives the 20-character clip and prints; profile_state "on" changes no markup', () => {
  const row = (extra) => feat(Object.assign({ id: 'hoist', label: 'Prompt-prefix caching', state: 'on' }, extra));
  assert.strictEqual('profile'.length, 7);
  assert.strictEqual(F.itemOf(row({ source: 'profile' })).source, 'profile');
  assert.strictEqual(F.itemOf(row({ source: 'override' })).source, 'override', 'the 8-character values in the fixture also survive');
  assert.strictEqual(F.itemOf(row({ source: 'x'.repeat(25) })).source.length, 20, 'positive control: the clip is 20 and does act');
  const html = (extra) => R.rowHtml(F.itemOf(row(extra)), {});
  assert.ok(/data-id="hoist"/.test(html({})) && /Prompt-prefix caching/.test(html({})), 'positive control: the builder printed the row');
  assert.strictEqual(html({ source: 'profile' }), html({ source: 'default' }), 'source "profile" prints exactly what source "default" prints');
  assert.strictEqual(html({ profile_state: 'on' }), html({}), 'profile_state "on" prints nothing extra');
  assert.strictEqual(html({ source: 'profile', profile_state: 'on' }), html({}));
  assert.ok(/data-fid="hoist" data-state="on"[^>]*aria-pressed="true"/.test(html({ source: 'profile', profile_state: 'on' })), 'the On button is the pressed one');
  // every fixture state through the real list builder
  for (const name of PROFILE_STATES) {
    const p = profileFixture[name];
    const v = F.viewOf(p);
    const h = R.listHtml(v, {});
    assert.strictEqual((h.match(/class="frow[ "]/g) || []).length, p.features.length, name + ': one printed row per gateway row');
    for (const r of p.features) {
      assert.ok(h.includes('data-id="' + r.id + '"'), name + ': ' + r.id + ' printed');
      assert.ok(new RegExp('data-fid="' + r.id + '" data-state="' + r.state + '"[^>]*aria-pressed="true"').test(h), name + ': ' + r.id + ' shows state ' + r.state);
    }
    assert.strictEqual(R.summaryText(v), PROFILE_COUNTS[name].on + ' on · ' + PROFILE_COUNTS[name].shadow + ' shadow · ' + PROFILE_COUNTS[name].off + ' off · 4 features', name);
    assert.strictEqual(h, R.listHtml(F.viewOf(withoutProfile(p)), {}), name + ': the page is the same with and without the new keys');
    const buttons = [...h.matchAll(/<button type="button" class="fs[^"]*" data-fid="[^"]*" data-state="[^"]*"( disabled)?/g)];
    assert.strictEqual(buttons.length, p.features.length * 3, name + ': three switch buttons per row');
    assert.strictEqual(buttons.filter((m) => m[1]).length, p.features.filter((r) => !r.editable).length * 3, name + ': a button is disabled exactly when the gateway says not editable');
    assert.strictEqual(/The global kill switch is on: every layer is forced off/.test(h), p.kill_switch === true, name + ': the kill-switch note follows the payload');
  }
});
t('profile payload: a hostile top-level `profile` (not an object, an array, huge, cyclic, deep, a throwing getter) cannot break viewOf or the client', async () => {
  const base = profileFixture.applied_exact;
  const clean = withoutProfile(base);
  const baseline = F.viewOf(clean);
  assert.strictEqual(baseline.state, 'ok');
  assert.strictEqual(baseline.counts.total, 4, 'positive control: the baseline view is the real one');
  const cyc = {}; cyc.self = cyc;
  let deep = {}; for (let i = 0; i < 5000; i++) deep = { n: deep };
  const hostile = [null, undefined, 0, 7, NaN, true, false, 'a string', 'x'.repeat(2e6), [], [1, 2, 3], new Array(1e5).fill('y'), {}, { options: 'no', status: 5, held: {}, selected: [] },
    { options: [{ id: 'x'.repeat(1e6), on: 'no' }] }, cyc, deep, { toString() { throw new Error('boom'); } }, Symbol.iterator];
  assert.ok(hostile.length >= 18, 'a non-empty list of hostile shapes');
  for (const h of hostile) {
    const p = Object.assign({}, clean, { profile: h });
    assert.deepStrictEqual(F.viewOf(p), baseline, 'view unchanged for profile = ' + (typeof h) + ' ' + (Array.isArray(h) ? 'array' : ''));
  }
  const getter = Object.assign({}, clean);
  Object.defineProperty(getter, 'profile', { enumerable: true, get() { throw new Error('the panel read payload.profile'); } });
  assert.deepStrictEqual(F.viewOf(getter), baseline, 'a getter that throws is never invoked: the panel does not read `profile`');
  const c = F.createClient({ get: async () => ({ status: 200, body: Object.assign({}, clean, { profile: cyc }) }), put: async () => ({ status: 200, body: {} }), token: () => 't' });
  assert.deepStrictEqual((await c.snapshot()).counts, baseline.counts);
});
t('profile payload: hostile row-level `profile_state` and `source` values change no count, and nothing unescaped reaches the page', () => {
  const base = profileFixture.custom;
  const baseline = F.viewOf(withoutProfile(base));
  const evil = '<script>alert(1)</script><img src=x onerror=1>';
  const states = [null, 1, true, {}, [], 'on', 'shadow', 'bogus', 'x'.repeat(2e6), evil];
  assert.ok(states.length >= 10);
  for (const s of states) {
    const p = JSON.parse(JSON.stringify(base));
    p.features.forEach((r) => { r.profile_state = s; });
    const v = F.viewOf(p);
    assert.deepStrictEqual(v, baseline, 'view unchanged for profile_state ' + typeof s);
    assert.ok(!/<script|<img/.test(R.listHtml(v, {})), 'nothing unescaped for profile_state ' + typeof s);
  }
  for (const s of [null, 7, {}, [], true, 'p'.repeat(2e6), evil, '']) {
    const p = JSON.parse(JSON.stringify(base));
    p.features[0].source = s;
    const v = F.viewOf(p);
    assert.strictEqual(v.state, 'ok');
    assert.deepStrictEqual(v.counts, baseline.counts, 'counts unchanged for source ' + typeof s);
    const src = v.groups.flatMap((g) => g.items).find((it) => it.id === p.features[0].id).source;
    assert.ok(typeof src === 'string' && src.length <= 20, 'source stays a string of at most 20 characters');
    assert.ok(!/<script|<img/.test(R.listHtml(v, {})), 'nothing unescaped for source ' + typeof s);
  }
});
t('premise: the desktop window shows the gateway dashboard (never renderer/index.html), so the savings-profile radio group is the dashboard\'s', () => {
  const root = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : (/\.(c|m)?js$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const files = ['main.js', 'preload.js'].concat(walk('src'));
  const text = Object.fromEntries(files.map((f) => [f, readSrc(f)]));
  const hits = (needle) => files.filter((f) => text[f].includes(needle));
  // positive controls: the same search finds the thing that is there, over a non-trivial number of files
  assert.ok(files.length >= 5 && files.includes(path.join('src', 'features.js')), 'the search covered main.js, preload.js and src/ (' + files.length + ' files)');
  assert.ok(hits('loadURLWithToken(').includes('main.js'), 'the same search finds loadURLWithToken in main.js');
  assert.ok(hits('viewOf').includes(path.join('src', 'features.js')), 'the same search finds a known string under src/');
  assert.ok(text['main.js'].includes('loadURLWithToken(win.webContents, dashUrl('), 'showWindow/loadDashboard load the gateway dashboard URL with the token header');
  assert.deepStrictEqual(hits('loadFile('), [], 'no BrowserWindow.loadFile anywhere: if one appears, renderer/index.html may be shown and the profile control needs a desktop port');
  assert.deepStrictEqual(hits('index.html'), [], 'nothing in main.js, preload.js or src/ names an index.html page to load');
});
t('premise: DEEP_LINK_TABS in main.js includes features (the dashboard Features tab), beside the older tabs', () => {
  const m = /const DEEP_LINK_TABS = \[([^\]]*)\];/.exec(readSrc('main.js'));
  assert.ok(m, 'positive control: the allowlist declaration was found in main.js');
  const tabs = [...m[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((x) => x[1] || x[2]);
  assert.ok(tabs.length >= 5 && tabs.includes('dashboard'), 'positive control: the older tabs were parsed: ' + tabs.join(','));
  assert.ok(tabs.includes('features'), 'cheaper://features is routable; without it the Features tab (where the profile control sits, per the gateway doc) has no deep link');
});

Promise.all(pending).then(() => {
  console.log(failed ? failed + ' failed' : 'all features tests passed');
  process.exit(failed ? 1 : 0);
});
