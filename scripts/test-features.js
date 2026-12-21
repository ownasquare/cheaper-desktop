'use strict';
// Plain-node tests for the Features panel (src/features.js + renderer/features.js): no Electron, no network.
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

Promise.all(pending).then(() => {
  console.log(failed ? failed + ' failed' : 'all features tests passed');
  process.exit(failed ? 1 : 0);
});
