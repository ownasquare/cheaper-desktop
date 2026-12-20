#!/usr/bin/env node
'use strict';
// Drives the REAL main.js analytics glue under a stubbed `electron`: the analytics:get IPC
// handler, the gateway fetch (a real http.get against a real local server), the token
// header, the status->state mapping, and the paid-tier seam that unlocks the readiness card.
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
  process.env.CHEAPER_PAID_TIER = '1';                      // account layer on (it is dormant by default)

  let readyCb = null;
  const fakeChild = () => Object.assign(new EventEmitter(), { pid: 99999, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const electron = {
    app: { requestSingleInstanceLock: () => true, on() {}, quit() {}, isPackaged: false, dock: null,
      setAsDefaultProtocolClient() {}, whenReady: () => ({ then: (cb) => { readyCb = cb; } }) },
    Tray: class { setToolTip() {} on() {} setContextMenu() {} },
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
  const origLoad = Module._load;
  Module._load = function (request, ...rest) { return stubs[request] || origLoad.call(this, request, ...rest); };
  // main.js arms intervals (peek refresh, poll loops); none may keep this process alive.
  const realSetInterval = global.setInterval;
  global.setInterval = (fn, ms) => { const t = realSetInterval(() => {}, 2 ** 30); t.unref && t.unref(); return t; };

  // account backends, wired BEFORE main.js loads (same resolved module instance).
  const account = require(path.join(R, 'src', 'account.js'));
  const kt = (() => { const m = new Map(); return { m, setPassword: async (s, a, v) => m.set(s + '/' + a, v), getPassword: async (s, a) => m.get(s + '/' + a) || null, deletePassword: async (s, a) => m.delete(s + '/' + a) }; })();
  const NOW = Date.now();
  account.configure({
    keytar: kt, now: () => NOW, env: { CHEAPER_PAID_TIER: '1' },
    fetch: async (url) => {
      const mk = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
      if (new URL(url).pathname === '/api/cheaper/subscription') return mk(200, { tier: 'saver', status: 'active', priceMonthly: 19 });
      return mk(404, {});
    },
  });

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

  await test('after a paid session is restored (accountView().tier = saver) the same call unlocks readiness', async () => {
    await account.saveSession({ accountId: 'acct_1', email: 'a@example.com', tier: 'saver',
      expiresAt: new Date(NOW + 3600e3).toISOString(), refreshToken: 'RT', accessToken: 'AT' });
    // initAccount() ran at ready time with an empty keychain; restore the session the way a
    // relaunch would, then confirm the seam reads the tier rather than a cached "free".
    readyCb(); await settle();
    const a = await H('account:load');
    assert.strictEqual(a.tier, 'saver', 'main.js now reports the paid tier');
    // the cached analytics snapshot is reused (TTL), but readiness is re-derived per call
    const s = await H('analytics:get');
    assert.strictEqual(s.readiness.state, 'ok');
    assert.deepStrictEqual(s.readiness.pills.map((p) => p.text), ['Claude Sonnet → Haiku: 62% ready']);
  });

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
