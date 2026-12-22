#!/usr/bin/env node
'use strict';
// G5 the removal test, and G4 byte-identity when dormant. In a scratch copy of the tree, delete src/account/, the marked lines in
// preload.js and the guarded require in main.js. Then:
//   - every pre-existing script (check-deeplink, check-workflows, test-analytics, test-features, test-main-analytics) passes unchanged;
//   - the real main.js in the copy makes exactly the load calls the real tree makes when the account layer is dormant, in the same
//     order with the gateway started first, and the skip path of the real tree ends in those same two calls;
//   - a second copy with only the folder deleted (the guarded require left in place) behaves the same;
//   - negative control: a copy where one account reference is NOT null-safe is caught.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const { spawnSync } = require('child_process');
const { loadMain, startGateway, R } = require('./lib/main-harness');
const { createFakeAccountServer } = require('./lib/fake-account-server');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 5).join('\n      ')); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-removal-'));
let n = 0;
const mkHome = () => { const h = path.join(tmp, 'home' + (++n)); fs.mkdirSync(h, { recursive: true }); return h; };

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(e.name)) continue;
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(a, b); else if (e.isFile()) fs.copyFileSync(a, b);
  }
}
const stripMarked = (text) => text.replace(/^[^\n]*ACCOUNT-BEGIN[^\n]*\n[\s\S]*?^[^\n]*ACCOUNT-END[^\n]*\n/m, '');
function makeCopy(name, { removeBlocks, keepAccount }) {
  const dst = path.join(tmp, name);
  copyTree(R, dst);
  if (!keepAccount) fs.rmSync(path.join(dst, 'src', 'account'), { recursive: true, force: true });
  if (removeBlocks) for (const f of ['main.js', 'preload.js']) fs.writeFileSync(path.join(dst, f), stripMarked(fs.readFileSync(path.join(dst, f), 'utf8')));
  return dst;
}

(async () => {
  const gw = await startGateway();
  const fake = await createFakeAccountServer();
  const baseEnv = { CHEAPER_ACCOUNT_BASE: fake.base };
  const removed = makeCopy('removed', { removeBlocks: true });
  const folderOnly = makeCopy('folder-only', { removeBlocks: false });
  // THE CONTROL is an unmodified copy built by the same copyTree as the two removal copies, never the real tree: after `npm install` the real tree has node_modules/cheaper (the brand
  // registry the splash and test-analytics read) and the copies, which skip node_modules, do not. All three share one layout, so any difference is the account layer's.
  const controlTree = makeCopy('control', { removeBlocks: false, keepAccount: true });

  console.log('\n  G5 removal: src/account/, the preload lines and the guarded require are gone');
  await test('the copy really has none of it (grep for the effect, with a positive control against the real tree)', () => {
    const real = fs.readFileSync(path.join(R, 'main.js'), 'utf8'), realPre = fs.readFileSync(path.join(R, 'preload.js'), 'utf8');
    assert.ok(/require\('\.\/src\/account'\)/.test(real) && /accountWelcome/.test(realPre) && fs.existsSync(path.join(R, 'src', 'account', 'index.js')), 'the real tree has all three');
    const main = fs.readFileSync(path.join(removed, 'main.js'), 'utf8'), pre = fs.readFileSync(path.join(removed, 'preload.js'), 'utf8');
    assert.ok(!/require\('\.\/src\/account'\)/.test(main) && !/ACCOUNT-(BEGIN|END)/.test(main), 'guarded require removed');
    assert.ok(!/account|subscription|upgrade|accountWelcome/.test(pre.replace(/\/\/.*$/gm, '')), 'preload lines removed');
    assert.ok(!fs.existsSync(path.join(removed, 'src', 'account')), 'folder removed');
    assert.ok(/let account = null;/.test(main) && /let accountView;/.test(main), 'the null-safe declarations stay');
    assert.ok(fs.existsSync(path.join(folderOnly, 'main.js')) && /require\('\.\/src\/account'\)/.test(fs.readFileSync(path.join(folderOnly, 'main.js'), 'utf8')), 'folder-only copy keeps the guarded require');
  });
  const preExisting = ['scripts/check-deeplink.js', 'scripts/check-workflows.js', 'scripts/test-analytics.js', 'scripts/test-features.js', 'scripts/test-main-analytics.js'];
  // Each pre-existing script runs in the REAL tree first (the control) and then in each copy. A copy must behave exactly like the control: the same exit status and, when
  // the control is red for a reason of its own (for example test-analytics needs node_modules/cheaper or CHEAPER_CLI_DIR, which a remote host does not have), the same failure
  // text. At least four of the five must be green in the control, so the comparison is never vacuous.
  // test-analytics reads the brand registry from the cheaper-app CLI; the copies have no node_modules, so point all three at the CLI folder the real tree resolves, when it has one.
  const realCli = (() => { try { const b = require(path.join(R, 'src', 'brand.js')); const d = b.cliDir({ root: R }); return fs.existsSync(path.join(d, 'assets', 'gateway', 'app', 'brand_core.js')) ? d : null; } catch { return null; } })();
  const scriptEnv = Object.assign({}, process.env, realCli && !process.env.CHEAPER_CLI_DIR ? { CHEAPER_CLI_DIR: realCli } : {});
  const runScript = (dir, s) => { const r = spawnSync(process.execPath, [s], { cwd: dir, encoding: 'utf8', timeout: 120000, env: scriptEnv }); const out = r.stdout + r.stderr; return { status: r.status, pass: /passed|: OK/.test(r.stdout), head: out.split('\n')[0].split(dir).join('<TREE>').split(R).join('<TREE>').slice(0, 160) }; };
  const control = Object.fromEntries(preExisting.map((s) => [s, runScript(controlTree, s)]));
  for (const [label, dir] of [['removed', removed], ['folder-only', folderOnly]]) {
    await test('every pre-existing script behaves unchanged in the ' + label + ' copy: ' + preExisting.map((s) => path.basename(s)).join(', '), () => {
      const green = preExisting.filter((s) => control[s].status === 0 && control[s].pass);
      assert.ok(green.length >= 4, 'non-empty companion: at least four of five are green in the control (' + green.length + ')');
      for (const s of preExisting) {
        const r = runScript(dir, s);
        assert.strictEqual(r.status, control[s].status, s + ' differs from its control in the ' + label + ' copy: ' + r.head + ' vs ' + control[s].head);
        if (control[s].status === 0) assert.ok(r.pass, s + ' printed no pass line');
        else console.log('      note: ' + s + ' is red in the control as well and fails identically here (' + control[s].head.slice(0, 90) + ')');
      }
    });
  }

  console.log('\n  G4/G5: showWindow makes exactly the same load calls as the app does with the account layer removed');
  const fingerprint = (h) => JSON.stringify({ loads: h.rec.loads, events: h.rec.events.filter((e) => e[0] !== 'show'), opened: h.rec.opened, js: h.rec.js });
  async function run(root, scenarioName, opts, after) {
    const h = await loadMain(Object.assign({ root, home: mkHome(), port: gw.port }, opts));
    try {
      if (opts.preReady) opts.preReady(h);
      await h.ready();
      if (!opts.welcome) assert.ok(await h.waitFor(() => h.rec.loads.some((l) => l.kind === 'wc')), scenarioName + ': dashboard reached');
      if (after) await after(h);
      await h.settle();
      // The tree's own path is not behaviour: a spawn of a script that lives in the tree (the peek scan child,
      // src/peek-refresh-child.js) names a different absolute path in each copy, so it is masked before the
      // copies are compared. JSON escapes backslashes, hence the escaped form.
      const treePath = JSON.stringify(root).slice(1, -1);
      return { fp: fingerprint(h).split(treePath).join('<TREE>'), loads: h.rec.loads, ipcKeys: Object.keys(h.rec.ipc).sort(), menu: h.menu().map((m) => m.label || m.type), h: null };
    } finally { h.cleanup(); }
  }
  const scenarios = {
    'empty base': { env: {} },
    'kill switch with a base': { env: Object.assign({ CHEAPER_ACCOUNT: '0' }, baseEnv) },
    'packaged build ignores the override': { env: baseEnv, isPackaged: true },
    'a hostile base': { env: { CHEAPER_ACCOUNT_BASE: 'https://account.cheaper.app.evil.test' } },
    'a cold-start deep link': { env: baseEnv, argv: ['cheaper://logs'] },
    'open-url before whenReady': { env: baseEnv, preReady: (h) => h.appEmit('open-url', 'cheaper://reports') },
    'tray, menu and second-instance after launch (reasons user/deeplink)': { env: baseEnv, argv: ['cheaper://logs'] },
  };
  const afterUser = async (h) => { h.rec.trays[0].handlers.click(); h.clickMenu('Open Cheaper\u2026'); h.appEmit('second-instance', ['x', 'cheaper://logs']); h.appEmit('before-quit'); };
  for (const [name, opts] of Object.entries(scenarios)) {
    await test('identical in the real tree (account layer dormant or silent) and both removal copies: ' + name, async () => {
      const after = name.startsWith('tray') ? afterUser : null;
      const a = await run(controlTree, name, opts, after), b = await run(removed, name, opts, after), c = await run(folderOnly, name, opts, after);
      assert.strictEqual(a.loads.length, 2, 'two loads: splash and dashboard');
      assert.strictEqual(a.fp, b.fp, 'real tree vs removed copy:\n' + a.fp + '\n' + b.fp);
      assert.strictEqual(a.fp, c.fp, 'real tree vs folder-only copy');
      // With a valid base the account layer is ACTIVE and shows its one passive tray row (a separator and the row); with the layer
      // dormant (empty or hostile base, kill switch, packaged build) the tray is identical.
      const row = a.menu.indexOf('Sign in / Create account\u2026');
      if (row === -1) assert.deepStrictEqual(b.menu, a.menu, 'dormant: the same tray menu');
      else assert.deepStrictEqual(a.menu.filter((_, i) => i !== row && i !== row - 1), b.menu, 'active: the same tray menu plus exactly one separator and one row');
      assert.deepStrictEqual(c.menu, b.menu);
      assert.deepStrictEqual(a.ipcKeys.filter((k) => !k.startsWith('account:')), b.ipcKeys, 'the same IPC handlers apart from the four account ones');
      assert.ok(a.ipcKeys.filter((k) => k.startsWith('account:')).length === 4 && b.ipcKeys.every((k) => !k.startsWith('account:')));
    });
  }
  await test('the skip path of the real tree ends in the same two load calls as the removed copy (G3); the comparison can fail (the welcome run differs)', async () => {
    const skip = await run(controlTree, 'skip', { env: baseEnv, welcome: true }, async (h) => { await h.invoke('account:welcome', h.pageEvent(), 'skip'); await h.waitFor(() => h.rec.loads.some((l) => l.kind === 'wc')); });
    const plain = await run(removed, 'plain', { env: baseEnv });
    assert.deepStrictEqual(skip.loads.length, 3);
    assert.deepStrictEqual(skip.loads.slice(1), plain.loads, 'splash then dashboard: the same two calls');
    assert.notStrictEqual(skip.fp, plain.fp, 'control: with the welcome in front the full sequences differ, so the comparison above can fail');
    const evs = (JSON.parse(skip.fp).events).map((e) => e[0]);
    assert.ok(evs.indexOf('spawn') < evs.indexOf('BrowserWindow'), 'startGateway() before showWindow() on the skip path');
  });
  await test('negative control: a copy with ONE account reference that is not null-safe fails the same run', async () => {
    const bad = makeCopy('removed-bad', { removeBlocks: true });
    const f = path.join(bad, 'main.js'); const src = fs.readFileSync(f, 'utf8');
    assert.ok(src.includes('account ? account.trayItems() : []'));
    fs.writeFileSync(f, src.replace('account ? account.trayItems() : []', 'account.trayItems()'));
    assert.ok(!fs.readFileSync(f, 'utf8').includes('account ? account.trayItems()'), 'the mutation landed');
    let threw = false;
    try { await run(bad, 'bad', { env: {} }); } catch (e) { threw = /null|undefined|trayItems/.test(String(e && e.message)); }
    assert.ok(threw, 'the removed copy with an unguarded reference throws, so the passing runs above mean something');
  });

  console.log('\n  the preload bridge: four members with the account layer, none without');
  await test('preload.js exposes account, subscription, upgrade and accountWelcome only between the markers', () => {
    const keysOf = (root) => {
      let exposed = null; const orig = Module._load;
      Module._load = function (req, ...rest) { if (req === 'electron') return { contextBridge: { exposeInMainWorld: (_n, o) => { exposed = Object.keys(o); } }, ipcRenderer: { invoke() {}, on() {} } }; return orig.call(this, req, ...rest); };
      try { delete require.cache[path.join(root, 'preload.js')]; require(path.join(root, 'preload.js')); } finally { Module._load = orig; delete require.cache[path.join(root, 'preload.js')]; }
      return exposed;
    };
    const real = keysOf(R), gone = keysOf(removed);
    assert.ok(real.length >= 17, 'non-empty companion');
    assert.deepStrictEqual(real.filter((k) => !gone.includes(k)).sort(), ['account', 'accountWelcome', 'subscription', 'upgrade']);
    assert.deepStrictEqual(gone.filter((k) => !real.includes(k)), []);
  });

  await fake.close(); await gw.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account removal tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
