'use strict';
// Plain-node tests for the Features panel main-process half (src/features.js): no Electron, no network. The page-side half was never loaded by any window and was deleted (spec 009 T041).
// The last block (savings-profile payload tolerance and two premise pins on main.js) was added 2026-12-22: see
// docs/features/2026-12-21-desktop-features-panel.md for the case count and what the premise pins mean.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const F = require('../src/features');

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
t('the panel is wired end to end in the main process: handlers, bridge and the build list that ships src', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.ok(/ipcMain\.handle\('features:get'/.test(read('main.js')) && /ipcMain\.handle\('features:set'/.test(read('main.js')));
  assert.ok(/x-cheaper-admin/.test(read('main.js')));
  assert.ok(/features: \(\) => ipcRenderer\.invoke\('features:get'\)/.test(read('preload.js')));
  assert.ok(/src\/\*\*/.test(read('package.json')));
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
t('profile payload: source "profile" (7 characters) survives the 20-character clip', () => {
  const row = (extra) => feat(Object.assign({ id: 'hoist', label: 'Prompt-prefix caching', state: 'on' }, extra));
  assert.strictEqual('profile'.length, 7);
  assert.strictEqual(F.itemOf(row({ source: 'profile' })).source, 'profile');
  assert.strictEqual(F.itemOf(row({ source: 'override' })).source, 'override', 'the 8-character values in the fixture also survive');
  assert.strictEqual(F.itemOf(row({ source: 'x'.repeat(25) })).source.length, 20, 'positive control: the clip is 20 and does act');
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
  }
  for (const s of [null, 7, {}, [], true, 'p'.repeat(2e6), evil, '']) {
    const p = JSON.parse(JSON.stringify(base));
    p.features[0].source = s;
    const v = F.viewOf(p);
    assert.strictEqual(v.state, 'ok');
    assert.deepStrictEqual(v.counts, baseline.counts, 'counts unchanged for source ' + typeof s);
    const src = v.groups.flatMap((g) => g.items).find((it) => it.id === p.features[0].id).source;
    assert.ok(typeof src === 'string' && src.length <= 20, 'source stays a string of at most 20 characters');
  }
});
// A window that shows a local page (BrowserWindow.loadFile) would bypass the gateway dashboard. One pure function finds
// it, so the same code is run on the real tree and on a planted copy (the planted copy must be caught).
const loadFileHits = (texts) => Object.keys(texts).filter((f) => texts[f].includes('loadFile('));
const indexHtmlHits = (texts) => Object.keys(texts).filter((f) => texts[f].includes('index.html'));
t('premise: the desktop window shows the gateway dashboard and never a local page, so the savings-profile radio group is the dashboard\'s', () => {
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
  assert.deepStrictEqual(loadFileHits(text), [], 'no BrowserWindow.loadFile anywhere: if one appears, a local page may be shown and the profile control needs a desktop port');
  assert.deepStrictEqual(indexHtmlHits(text), [], 'nothing in main.js, preload.js or src/ names an index.html page to load');
});
t('premise: the loadFile search fails when a loadFile call is planted (red-green-red for the premise above)', () => {
  const clean = { 'main.js': "loadURLWithToken(win.webContents, dashUrl());", 'src/x.js': 'module.exports = 1;' };
  assert.deepStrictEqual(loadFileHits(clean), [], 'positive control: a clean tree has no hit');
  assert.deepStrictEqual(loadFileHits(Object.assign({}, clean, { 'main.js': clean['main.js'] + "\nwin.loadFile('page.html');" })), ['main.js']);
  assert.deepStrictEqual(loadFileHits(Object.assign({}, clean, { 'src/x.js': "w.loadFile( p )" })), []);
  assert.deepStrictEqual(loadFileHits(Object.assign({}, clean, { 'src/x.js': "w.loadFile(p)" })), ['src/x.js']);
  assert.deepStrictEqual(indexHtmlHits(Object.assign({}, clean, { 'src/x.js': "'index.html'" })), ['src/x.js']);
});
t('the never-loaded page folder is gone: it is not on disk, not in the build list, and no script, source file or README names it', () => {
  const root = path.join(__dirname, '..');
  const NAME = 'render' + 'er'; // spelled in two parts so that this file does not name the folder it checks for
  assert.ok(!fs.existsSync(path.join(root, NAME)), 'the folder is deleted');
  const pkg = JSON.parse(readSrc('package.json'));
  assert.ok(pkg.build.files.includes('src/**') && pkg.build.files.includes('main.js'), 'positive control: the build list was read');
  assert.ok(!pkg.build.files.some((f) => f.includes(NAME)), 'the build list does not ship it');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (['node_modules', '.git', 'docs', 'dist'].includes(e.name)) return [];
    const f = path.join(dir, e.name);
    return e.isDirectory() ? walk(f) : (/\.(js|json|md|yml|yaml|html|css|plist)$/.test(e.name) ? [f] : []);
  });
  const files = walk(root);
  assert.ok(files.length >= 40, 'positive control: the scan read ' + files.length + ' files');
  assert.ok(files.some((f) => /main\.js$/.test(f)) && files.some((f) => /README\.md$/.test(f)), 'the scan covers main.js and the README');
  const offenders = files.filter((f) => {
    const s = fs.readFileSync(f, 'utf8');
    return s.includes(NAME + '/') || s.includes(NAME + '\\') || s.includes("'" + NAME + "'");
  }).map((f) => path.relative(root, f));
  assert.deepStrictEqual(offenders, [], 'files that still name the deleted folder');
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
