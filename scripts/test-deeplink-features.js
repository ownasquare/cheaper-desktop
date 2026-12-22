#!/usr/bin/env node
'use strict';
// `cheaper://features` and the tray row "Feature evidence…" reach the dashboard's Features tab through the SAME allowlisted
// deep-link handler as every other tab. The REAL main.js runs under the recording electron stub (scripts/lib/main-harness.js)
// against a gateway stand-in; nothing here touches the network beyond 127.0.0.1, no model, no key.
//   D1 cold-start argv link and an open-url before whenReady land on `#features` through the dashboard URL;
//   D2 a link once the dashboard is up (open-url, second-instance) and the tray row run exactly "location.hash = '#features'";
//   D3 anything else (cheaper://nope, an injection attempt, a lookalike host, an empty host) is ignored with no side effect at all;
//   D4 the tray row sits beside View logs… / View reports…, and the older tabs still route;
//   D5 mutations: four planted defects, each caught by the named check (red), the unmutated copy green (the control).

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { loadMain, startGateway, R } = require('./lib/main-harness');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 5).join('\n      ')); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-deeplink-features-'));
let n = 0;
const mkHome = () => { const h = path.join(tmp, 'home' + (++n)); fs.mkdirSync(h, { recursive: true }); return h; };
const HASH = (tab) => "location.hash = '#" + tab + "'";
const LABEL = 'Feature evidence\u2026';
const BAD = ['cheaper://nope', "cheaper://features';alert(1)//", 'cheaper://features.evil.test', 'cheaper://features%27', 'cheaper://', ''];

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(e.name)) continue;
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(a, b); else if (e.isFile()) fs.copyFileSync(a, b);
  }
}
function makeCopy(name) {
  const dst = path.join(tmp, name); fs.mkdirSync(dst, { recursive: true });
  for (const f of ['main.js', 'preload.js', 'package.json']) fs.copyFileSync(path.join(R, f), path.join(dst, f));
  for (const d of ['src', 'scripts', '.github']) if (fs.existsSync(path.join(R, d))) copyTree(path.join(R, d), path.join(dst, d));
  return dst;
}

(async () => {
  const gw = await startGateway();
  async function scenario(root, opts, fn) {
    const h = await loadMain(Object.assign({ root, home: mkHome(), port: gw.port, env: {} }, opts));
    try { if (opts.pre) opts.pre(h); await h.ready(); assert.ok(await h.waitFor(() => h.rec.loads.some((l) => l.kind === 'wc'), 20000), 'the dashboard was reached' /* 20 s above: a loaded host is slow to answer the first poll */); return await fn(h); } finally { h.cleanup(); }
  }
  const wcUrl = (h) => h.rec.loads.find((l) => l.kind === 'wc').url;

  // Every behavioural check, runnable against any tree (the real one: green; a mutated copy: it must throw).
  async function behaviour(root) {
    await scenario(root, { argv: ['cheaper://features'] }, async (h) => { assert.strictEqual(wcUrl(h), h.dashUrl + '#features', 'cold start argv'); });
    await scenario(root, { pre: (h) => h.appEmit('open-url', 'cheaper://features') }, async (h) => { assert.strictEqual(wcUrl(h), h.dashUrl + '#features', 'open-url before whenReady'); });
    await scenario(root, { argv: ['cheaper://nope'] }, async (h) => { assert.strictEqual(wcUrl(h), h.dashUrl, 'an unknown cold-start link adds no hash'); assert.deepStrictEqual(h.rec.js, []); });
    await scenario(root, {}, async (h) => {
      assert.deepStrictEqual(h.rec.js, [], 'nothing routed yet');
      h.appEmit('open-url', 'cheaper://features');
      h.appEmit('second-instance', ['x', 'cheaper://features']);
      h.clickMenu(LABEL);
      assert.deepStrictEqual(h.rec.js, [HASH('features'), HASH('features'), HASH('features')], 'open-url, second-instance and the tray row');
      h.appEmit('open-url', 'cheaper://logs');
      assert.strictEqual(h.rec.js[3], HASH('logs'), 'the older tabs still route');
    });
    await scenario(root, {}, async (h) => {
      const shows = () => h.rec.events.filter((e) => e[0] === 'show').length, before = shows();
      for (const u of BAD) h.appEmit('open-url', u);
      await h.settle();
      assert.strictEqual(shows(), before, 'an ignored open-url link does not even raise the window');
      for (const u of BAD) h.appEmit('second-instance', ['x', u]); // this path always raises the window (showWindow(user)); it must still route nothing
      await h.settle();
      assert.deepStrictEqual(h.rec.js, [], 'no executeJavaScript for any ignored link: ' + JSON.stringify(h.rec.js));
    });
    await scenario(root, {}, async (h) => {
      const labels = h.menu().map((m) => m.label);
      const at = (l) => labels.indexOf(l);
      assert.ok(at(LABEL) >= 0 && at('View logs\u2026') >= 0 && at('View reports\u2026') >= 0, 'all three rows exist: ' + JSON.stringify(labels));
      assert.ok(Math.abs(at(LABEL) - at('View logs\u2026')) <= 2, 'the new row sits beside View logs\u2026');
      assert.strictEqual(typeof h.menu()[at(LABEL)].click, 'function');
    });
  }
  const checkDeeplink = (root) => { const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-deeplink.js')], { cwd: root, encoding: 'utf8', timeout: 120000 }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  const behaves = async (root) => { try { await behaviour(root); return null; } catch (e) { return String(e && e.message || e); } };

  console.log('\n  D1 to D4: the real tree');
  await test('the structural pin (check-deeplink.js) passes and names the new checks', () => {
    const r = checkDeeplink(R); assert.ok(r.ok, r.out.split('\n').slice(-8).join('\n'));
    for (const s of ['positive: cheaper://features is accepted', 'negative: cheaper://nope stays ignored', 'Feature evidence']) assert.ok(r.out.includes(s), 'printed: ' + s);
  });
  await test('cheaper://features lands on #features; the tray row, open-url and second-instance run the same hash write; every other link is a no-op', async () => {
    const failure = await behaves(R);
    assert.strictEqual(failure, null, String(failure));
    assert.ok(BAD.length >= 6, 'non-empty companion: six ignored shapes');
  });

  console.log('\n  D5: mutations (each must turn the named check red; the control copy stays green)');
  const control = makeCopy('control');
  await test('control: an unmutated copy passes both checks, so a red below means the mutation did it', async () => { assert.ok(checkDeeplink(control).ok); assert.strictEqual(await behaves(control), null); });
  const rx = String.raw`['"]monitor['"]\s*,\s*['"]features['"]\s*\]`, rxOld = String.raw`['"]monitor['"]\s*\]`;
  const mutations = [
    ['drop `features` from DEEP_LINK_TABS', 'main.js', "'monitor', 'features'];", "'monitor'];", { pin: true, behaviour: true }],
    ['revert the pinned regex in check-deeplink.js to the four-tab form', path.join('scripts', 'check-deeplink.js'), rx, rxOld, { pin: true, behaviour: false }],
    ['delete the DEEP_LINK_TABS.includes(tab) guard', 'main.js', '  if (!DEEP_LINK_TABS.includes(tab)) return;\n', '', { pin: true, behaviour: true }],
    ['point the tray row at cheaper://logs', 'main.js', "label: 'Feature evidence\u2026', click: () => handleDeepLink('cheaper://features')", "label: 'Feature evidence\u2026', click: () => handleDeepLink('cheaper://logs')", { pin: true, behaviour: true }],
  ];
  for (const [name, file, from, to, red] of mutations) {
    await test('red: ' + name, async () => {
      const dir = makeCopy('mut' + (++n)), f = path.join(dir, file), src = fs.readFileSync(f, 'utf8');
      assert.strictEqual(src.split(from).length - 1, 1, 'the text to mutate occurs exactly once');
      fs.writeFileSync(f, src.replace(from, () => to));
      const now = fs.readFileSync(f, 'utf8');
      assert.ok(now !== src && now.split(from).length - 1 === 0, 'the mutation landed (grep for the effect)');
      const pin = checkDeeplink(dir), beh = await behaves(dir);
      assert.strictEqual(!pin.ok, red.pin, 'check-deeplink.js ' + (red.pin ? 'must fail' : 'must still pass') + ':\n' + pin.out.split('\n').filter((l) => l.includes('\u2717')).join('\n'));
      assert.strictEqual(beh !== null, red.behaviour, 'the behavioural check ' + (red.behaviour ? 'must fail' : 'must still pass') + ': ' + beh);
    });
  }

  await gw.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const bad = results.filter((r) => !r).length;
  console.log(bad ? `\n  ${bad} of ${results.length} FAILED` : `\n  all ${results.length} deep-link feature checks passed`);
  process.exit(bad ? 1 : 0);
})();
