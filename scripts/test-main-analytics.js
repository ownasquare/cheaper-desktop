#!/usr/bin/env node
'use strict';
// Drives the REAL main.js analytics glue under a stubbed `electron`: the analytics:get IPC
// handler, the gateway fetch (a real http.get against a real local server), the token
// header, the status->state mapping, and the paid-tier seam, which must stay locked while no account layer exists.
//
// scripts/test-analytics.js proves src/analytics.js with an injected `get`. It cannot notice
// if main.js wired that module wrongly -- a token sent in the URL, a handler that is never
// registered, a seam that reads the wrong field. This can, because it loads the shipped
// main.js and talks to it the way the renderer does, over a socket.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const Module = require('module');
const { EventEmitter } = require('events');

const R = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-main-analytics-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; // never touch a real ~/.cheaper
fs.mkdirSync(path.join(TMP, '.cheaper'), { recursive: true });
fs.writeFileSync(path.join(TMP, '.cheaper', 'dash.token'), 'TESTTOKEN-0123456789abcdef');

const rec = { handlers: {}, hits: [] };
let respond = () => ({ status: 200, body: {} });

const server = http.createServer((req, res) => {
  rec.hits.push({ url: req.url, token: req.headers['x-cheaper-token'] || null });
  const { status, body, raw } = respond(req);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(raw !== undefined ? raw : JSON.stringify(body));
});

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  ✓ ' + name); }
  catch (e) { results.push(false); console.log('  ✗ ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}

server.listen(0, '127.0.0.1', async () => {
  process.env.CHEAPER_PORT = String(server.address().port); // main.js reads PORT at load

  let readyCb = null;
  const fakeChild = () => Object.assign(new EventEmitter(), { pid: 99999, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const electron = {
    app: { requestSingleInstanceLock: () => true, on() {}, quit() {}, isPackaged: false, dock: null, getVersion: () => '0.0.0-test', getPath: () => TMP,
      setAsDefaultProtocolClient() {}, whenReady: () => ({ then: (cb) => { readyCb = cb; } }) },
    Tray: class { setToolTip() {} on() {} setContextMenu() {} setTitle() {} },
    safeStorage: { isEncryptionAvailable: () => false },
    session: { defaultSession: {} },
    Menu: { buildFromTemplate: (t) => t },
    BrowserWindow: class { constructor() { Object.assign(this, {
      webContents: { setWindowOpenHandler() {}, on() {}, loadURL: async () => {}, send() {}, executeJavaScript: async () => {} },
      loadURL: async () => {}, show() {}, focus() {}, isDestroyed: () => false, on() {} }); } },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({}) },
    shell: { openExternal() {}, showItemInFolder() {} },
    ipcMain: { handle: (ch, fn) => { rec.handlers[ch] = fn; } },
    dialog: { showMessageBox() {}, showSaveDialog: async () => ({ canceled: true }) },
    Notification: class { static isSupported() { return false; } show() {} },
  };
  const stubs = {
    electron,
    'electron-updater': { autoUpdater: { on() {}, checkForUpdates: async () => {} } },
    child_process: { spawn: fakeChild, spawnSync: () => ({ status: 0 }) },
  };
  // The optional account layer (src/account) is stubbed here ONLY so the paid-tier seam can be driven with any view. When the folder
  // does not exist (the removal test runs this file in a copy without it) nothing is stubbed and main.js's guarded require fails
  // naturally, leaving `accountView` undefined: the original "no account layer" case.
  const HAS_ACCOUNT = fs.existsSync(path.join(R, 'src', 'account'));
  let seam = () => { throw new Error('no view yet'); };
  const fakeAccount = { create: () => ({
    accountView: () => seam(), trustedPages: () => [], trayItems: () => [], navigate: () => false, input() {}, loadFailed() {}, beginWelcome: () => false,
    welcomeActive: () => false, welcomeUrl: () => '', windowClosed() {}, interrupt() {}, start() {}, shutdown() {}, isFlowPage: () => false,
    bridgeWelcome: async () => false, bridge: { act: async () => ({}), sub: async () => ({}), upgrade: async () => ({}) },
  }) };
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (HAS_ACCOUNT && request === './src/account') return fakeAccount;
    return stubs[request] || origLoad.call(this, request, ...rest);
  };
  // main.js arms intervals (peek refresh, poll loops); none may keep this process alive.
  const realSetInterval = global.setInterval;
  global.setInterval = (fn, ms) => { const t = realSetInterval(() => {}, 2 ** 30); t.unref && t.unref(); return t; };

  const READY = [{ vendorFamily: 'claude', fromTier: 'sonnet', toTier: 'haiku', readyPercent: 62 }];
  const GOOD = () => ({ status: 200, body: {
    waterfall: [{ modelId: 'claude-sonnet-4-5', vendorFamily: 'claude', actualCost: 2, counterfactualCost: 10, savings: 8, topEffortLevel: 'high', topSaving: 5 }],
    effortBreakdown: [{ vendorFamily: 'claude', effortLevel: 'low', spend: 1, savings: 3, callCount: 5 }],
    tierReadiness: READY,
  } });
  const H = (ch, ...a) => rec.handlers[ch](null, ...a);

  console.log('\n  main.js analytics glue (stubbed electron, real local gateway)');
  require(path.join(R, 'main.js'));
  assert.ok(readyCb, 'main.js registered a whenReady callback');
  readyCb();
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  await settle();

  await test('main.js registers analytics:get', () => {
    assert.strictEqual(typeof rec.handlers['analytics:get'], 'function');
  });

  await test('signed out (free): charts load, readiness is LOCKED and carries no scores', async () => {
    respond = GOOD;
    const s = await H('analytics:get');
    assert.strictEqual(s.state, 'ok');
    assert.strictEqual(s.waterfall.state, 'ok');
    assert.strictEqual(s.waterfall.rows[0].geo.saved, 80);
    assert.strictEqual(s.effort.state, 'ok');
    assert.strictEqual(s.readiness.state, 'locked');
    assert.ok(!JSON.stringify(s.readiness).includes('62'), 'a free user must not receive the score');
  });

  await test('the dashboard token goes in the x-cheaper-token HEADER, never in the URL', () => {
    const h = rec.hits.find((x) => x.url.startsWith('/analytics/v1'));
    assert.ok(h, 'the gateway route was requested');
    assert.strictEqual(h.url, '/analytics/v1', 'no query string at all');
    assert.strictEqual(h.token, 'TESTTOKEN-0123456789abcdef');
    assert.ok(rec.hits.every((x) => !x.url.includes('TESTTOKEN')), 'token leaked into a URL');
  });

  await test('the renderer never receives the dashboard token', async () => {
    const out = JSON.stringify(await H('analytics:get'));
    assert.ok(!out.includes('TESTTOKEN'));
  });

  const locked = async (why) => {
    for (let i = 0; i < 2; i++) {
      const s = await H('analytics:get');
      assert.strictEqual(s.readiness.state, 'locked', why);
      assert.ok(!JSON.stringify(s).includes('Sonnet → Haiku'), why + ': scores must not reach a free/unknown plan');
    }
  };
  await test('no account layer, or one whose view throws: readiness stays LOCKED on every call (the seam fails closed)', async () => {
    // Folder absent: accountView is undefined. Folder present: the stub's view throws. Either way isPaidTier() is false.
    await locked(HAS_ACCOUNT ? 'a throwing accountView' : 'no accountView');
  });
  if (HAS_ACCOUNT) {
    // errata A2: isPaidTier() is a POSITIVE match that defaults to false: only `paid === true` unlocks anything.
    const views = { '{}': {}, '{enabled:false}': { enabled: false }, '{signedIn:false}': { signedIn: false }, 'tier undefined': { tier: undefined }, "tier 'x'": { tier: 'x' },
      "tier 'free'": { tier: 'free' }, "tier 'paid'": { tier: 'paid' }, "paid 'true'": { paid: 'true' }, 'paid 1': { paid: 1 }, 'paid false': { paid: false }, 'null': null, 'a string': 'paid' };
    await test('isPaidTier is false for every view that is not exactly {paid:true}: ' + Object.keys(views).length + ' shapes, and the seam CAN open (positive control)', async () => {
      for (const [name, v] of Object.entries(views)) { seam = () => v; await locked(name); }
      seam = () => { throw new Error('boom'); }; await locked('a view that throws');
      seam = () => ({ paid: true });
      const open = await H('analytics:get');
      assert.notStrictEqual(open.readiness.state, 'locked', 'positive control: {paid:true} unlocks, so the locked results above mean something');
      seam = () => { throw new Error('reset'); };
    });
    await test('the account layer\'s own views (disabled, signed out, skipped, signed in) never say paid, so the seam stays locked for each', async () => {
      const real = require(path.join(R, 'src', 'account'));
      const { createState } = require(path.join(R, 'src', 'account', 'state'));
      const { createVault } = require(path.join(R, 'src', 'account', 'vault'));
      const store = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s, 'utf8').reverse(), decryptString: (b) => Buffer.from(b).reverse().toString('utf8') };
      const mk = (name, env) => { const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-seam-' + name + '-')); return { home, a: real.create({ env, home, electron: { safeStorage: store } }) }; };
      const dir = (home) => path.join(home, '.cheaper', 'account');
      const cases = {
        disabled: mk('d', {}),
        'signed out': mk('o', { CHEAPER_ACCOUNT_BASE: 'http://127.0.0.1:9' }),
        skipped: mk('s', { CHEAPER_ACCOUNT_BASE: 'http://127.0.0.1:9' }),
        'signed in (free)': mk('i', { CHEAPER_ACCOUNT_BASE: 'http://127.0.0.1:9' }),
      };
      createState({ fs, dir: dir(cases.skipped.home) }).decideWelcome(); createState({ fs, dir: dir(cases.skipped.home) }).markOutcome('skipped');
      createVault({ safeStorage: store, fs, dir: dir(cases['signed in (free)'].home) }).save({ v: 1, token: 'chd_' + 'a'.repeat(43), accountId: 'acc_x1', email: 'a@example.com', emailVerified: true, deviceId: 'dev_12345678' });
      const real2 = real.create({ env: { CHEAPER_ACCOUNT_BASE: 'http://127.0.0.1:9' }, home: cases['signed in (free)'].home, electron: { safeStorage: store } });
      cases['signed in (free)'].a = real2;
      assert.strictEqual(real2.accountView().signedIn, true, 'the signed-in case really is signed in');
      for (const [name, c] of Object.entries(cases)) {
        const v = c.a.accountView();
        assert.ok(!('paid' in v) && !('tier' in v) && !('plan' in v), name + ' view carries no billing field: ' + JSON.stringify(v));
        seam = () => v; await locked(name);
      }
      seam = () => { throw new Error('reset'); };
    });
  }

  await test('an old gateway (404) is reported as such, and last good charts are kept stale', async () => {
    respond = () => ({ status: 404, body: { detail: 'Not Found' } });
    await H('analytics:get');            // kicks the background refetch (TTL passed below)
    await new Promise((r) => setTimeout(r, 2600));
    await H('analytics:get'); await settle();
    const s = await H('analytics:get');
    assert.strictEqual(s.state, 'ok');
    assert.strictEqual(s.stale, true);
    assert.ok(/does not report analytics/.test(s.message), s.message);
  });

  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' main.js analytics tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  server.close();
  process.exit(results.every(Boolean) ? 0 : 1);
});
