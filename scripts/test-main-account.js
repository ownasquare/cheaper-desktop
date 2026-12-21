#!/usr/bin/env node
'use strict';
// Drives the REAL main.js account glue (IPC handlers, tray rows, sign-in poll, upgrade
// poll, celebration, sign-out) under a stubbed `electron`, without launching Electron.
//
// test-account.js proves src/account.js in isolation and check-account.js proves the
// wiring EXISTS. Neither would notice if main.js called the module wrongly -- a handler
// that returned the raw session, a poll that never stops, a tray row that never flips
// after an upgrade. This does, because it loads the shipped main.js and calls its
// registered handlers and timers.
//
// Everything outside the account path is stubbed, and HOME/USERPROFILE point at a temp
// dir BEFORE main.js loads, so main.js's PID file / dash.token paths can never touch a
// real gateway that happens to be running on the machine running this test.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const { EventEmitter } = require('events');

const R = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-main-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP;

const rec = { open: [], notes: [], dialogs: [], menu: null, handlers: {}, sent: [], loaded: [], js: [] };
const timers = [];
const realSetInterval = global.setInterval, realClearInterval = global.clearInterval;
global.setInterval = (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; };
global.clearInterval = (h) => { if (h) h.cleared = true; };
const liveTimers = (ms) => timers.filter((t) => !t.cleared && t.ms === ms);

let readyCb = null;
const win = () => ({
  webContents: { setWindowOpenHandler() {}, on() {}, loadURL: async (u) => { rec.loaded.push(u); }, send: (ch) => rec.sent.push(ch), executeJavaScript: async (c) => { rec.js.push(c); } },
  loadURL: async (u) => { rec.loaded.push(u); }, show() {}, focus() {}, isDestroyed: () => false, on() {},
});
const electron = {
  app: {
    requestSingleInstanceLock: () => true, on() {}, quit() {}, isPackaged: false, dock: null,
    setAsDefaultProtocolClient() {}, whenReady: () => ({ then: (cb) => { readyCb = cb; } }),
  },
  Tray: class { setToolTip() {} on() {} setContextMenu(m) { rec.menu = m; } },
  Menu: { buildFromTemplate: (t) => t },
  BrowserWindow: class { constructor() { Object.assign(this, win()); } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({}) },
  shell: { openExternal: (u) => rec.open.push(u), showItemInFolder() {} },
  ipcMain: { handle: (ch, fn) => { rec.handlers[ch] = fn; } },
  dialog: { showMessageBox: (o) => rec.dialogs.push(o), showSaveDialog: async () => ({ canceled: true }) },
  Notification: class { static isSupported() { return true; } constructor(o) { this.o = o; } show() { rec.notes.push(this.o); } },
};
const fakeChild = () => Object.assign(new EventEmitter(), { pid: 99999, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
// A gateway that answers /healthz with the identity shape isOurGateway() demands, so
// loadDashboard() really reaches its loadURL(dashboard) branch and dashboardReady flips.
const fakeHttp = {
  get: (_o, cb) => {
    const req = new EventEmitter(); req.destroy = () => {};
    setImmediate(() => {
      const res = new EventEmitter(); res.statusCode = 200; cb(res);
      res.emit('data', JSON.stringify({ ok: true, mode: 'test', auth_required: true, token_private: true, code_sha: 'abc123' }));
      res.emit('end');
    });
    return req;
  },
};
const stubs = {
  http: fakeHttp,
  electron,
  'electron-updater': { autoUpdater: { on() {}, checkForUpdates: async () => {} } },
  child_process: { spawn: fakeChild, spawnSync: () => ({ status: 0 }) },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) { return stubs[request] || origLoad.call(this, request, ...rest); };

// ---- account backends (shared module instance: same resolved path as main.js's require) ----
const account = require(path.join(R, 'src', 'account.js'));
const kt = (() => { const m = new Map(); return { m, setPassword: async (s, a, v) => m.set(s + '/' + a, v), getPassword: async (s, a) => m.get(s + '/' + a) || null, deletePassword: async (s, a) => m.delete(s + '/' + a) }; })();
let clock = Date.parse('2026-12-20T12:00:00Z');
const state = { subTier: 'free', devicePolls: 0, calls: [] };
const sessionBody = (tier) => ({ accountId: 'acct_9', email: 'me@example.com', tier, expiresAt: new Date(clock + 3600e3).toISOString(), refreshToken: 'RT-SECRET', accessToken: 'AT-SECRET' });
account.configure({
  keytar: kt, now: () => clock, env: { CHEAPER_PAID_TIER: '1' },
  fetch: async (url, init) => {
    const p = new URL(url).pathname; state.calls.push(p);
    const mk = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
    if (p === '/api/cheaper/device') return mk(200, { deviceCode: 'DC', userCode: 'WXYZ-1234', verificationUrl: 'https://ownasquare.com/cheaper/signin?c=1', interval: 5, expiresIn: 600 });
    if (p === '/api/cheaper/token') {
      const b = JSON.parse(init.body);
      if (b.grant_type === 'device_code') return ++state.devicePolls < 2 ? mk(428, {}) : mk(200, sessionBody('free'));
      return mk(200, sessionBody(state.subTier));
    }
    if (p === '/api/cheaper/subscription') return mk(200, { tier: state.subTier, status: 'active', priceMonthly: state.subTier === 'saver' ? 19 : 0 });
    throw new Error('unrouted ' + p);
  },
});

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  ✓ ' + name); }
  catch (e) { results.push(false); console.log('  ✗ ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
const H = (ch, ...a) => rec.handlers[ch](null, ...a);
const labels = () => (rec.menu || []).map((i) => i.label).filter(Boolean);
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };

(async () => {
  console.log('\n  main.js account glue (stubbed electron)');
  require(path.join(R, 'main.js'));
  assert.ok(readyCb, 'main.js registered a whenReady callback');
  readyCb(); await settle();

  await test('logged out: account:load says signed out, tray offers only Sign in…', async () => {
    const a = await H('account:load');
    assert.strictEqual(a.signedIn, false); assert.strictEqual(a.tier, 'free');
    assert.ok(labels().includes('Sign in…')); assert.ok(!labels().includes('Upgrade to Saver'));
  });

  await test('the Account rows sit ABOVE the gateway controls in the tray', async () => {
    const l = labels();
    assert.ok(l.indexOf('Sign in…') < l.indexOf('Open Cheaper…'), JSON.stringify(l));
    assert.ok(l.indexOf('Sign in…') < l.findIndex((x) => /Gateway:/.test(x)));
  });

  await test('upgrade while signed out is refused and opens nothing', async () => {
    const r = await H('account:upgrade');
    assert.deepStrictEqual(r, { ok: false, reason: 'signed-out' }); assert.strictEqual(rec.open.length, 0);
  });

  await test('sign-in opens the verification URL and the tray shows it is waiting', async () => {
    const r = await H('account:signin');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(rec.open, ['https://ownasquare.com/cheaper/signin?c=1']);
    assert.ok(labels().includes('Waiting for sign-in in your browser…'));
    assert.strictEqual((await H('account:load')).signInPending.userCode, 'WXYZ-1234');
  });

  await test('a second sign-in click while one is pending does not start another', async () => {
    const before = state.calls.filter((c) => c === '/api/cheaper/device').length;
    assert.strictEqual((await H('account:signin')).ok, false);
    assert.strictEqual(state.calls.filter((c) => c === '/api/cheaper/device').length, before);
  });

  await test('poll: pending first, then approved -> signed in, poll stopped, tray flips to Upgrade', async () => {
    const poll = liveTimers(5000)[0]; assert.ok(poll, 'a 5s sign-in poll is armed');
    await poll.fn(); await settle();
    assert.strictEqual((await H('account:load')).signedIn, false, 'still pending after the first poll');
    await poll.fn(); await settle();
    const a = await H('account:load');
    assert.strictEqual(a.signedIn, true); assert.strictEqual(a.email, 'me@example.com'); assert.strictEqual(a.signInPending, null);
    assert.strictEqual(poll.cleared, true, 'sign-in poll stopped');
    assert.ok(labels().includes('Upgrade to Saver') && labels().includes('Plan: Free') && labels().includes('me@example.com'));
    assert.ok(kt.m.has('cheaper-desktop/session'), 'session persisted to the keychain');
  });

  await test('NO handler ever returns a token (checked on every account channel)', async () => {
    for (const ch of ['account:load', 'account:refresh', 'account:subscription']) {
      const out = JSON.stringify(await H(ch, ch === 'account:subscription' ? { peek: { totals: { dollarsSaved: 40, downgradable: 50 }, sinceDays: 30 } } : undefined));
      assert.ok(!/SECRET|refreshToken|accessToken/.test(out), ch + ' leaked: ' + out);
    }
  });

  await test('upgrade opens the checkout URL carrying the accountId, then arms a 5s poll', async () => {
    const r = await H('account:upgrade');
    assert.strictEqual(r.ok, true);
    const u = new URL(rec.open[rec.open.length - 1]);
    assert.strictEqual(u.searchParams.get('accountId'), 'acct_9'); assert.strictEqual(u.searchParams.get('plan'), 'saver');
    assert.ok(!/SECRET/.test(u.toString()));
    assert.ok(liveTimers(5000).length >= 1);
  });

  await test('poll sees the new plan -> tier flips, celebration window, notification, tray swaps Upgrade for Account…', async () => {
    state.subTier = 'saver';
    const poll = liveTimers(5000).slice(-1)[0];
    await poll.fn(); await settle();
    const a = await H('account:load');
    assert.strictEqual(a.tier, 'saver');
    assert.ok(a.celebrateUntil > Date.now(), 'celebration window set');
    assert.strictEqual(rec.notes.length, 1); assert.ok(/Saver/.test(rec.notes[0].title));
    assert.ok(labels().includes('Plan: Saver') && labels().includes('Account…') && !labels().includes('Upgrade to Saver'));
    assert.strictEqual(poll.cleared, true, 'upgrade poll stopped');
    assert.strictEqual(JSON.parse(kt.m.get('cheaper-desktop/session')).tier, 'saver', 'new tier persisted');
    assert.ok(rec.sent.includes('cheaper:changed'), 'renderer was told to re-render');
  });

  await test('subscription IPC returns the savings-vs-fee comparison computed in main', async () => {
    const r = await H('account:subscription', { peek: { totals: { dollarsSaved: 100, downgradable: 80 }, sinceDays: 30 } });
    assert.strictEqual(r.comparison.state, 'net-positive'); assert.strictEqual(r.comparison.net, 81); assert.strictEqual(r.comparison.fee, 19);
    assert.strictEqual((await H('account:subscription', {})).comparison, null);
  });

  await test('an upgrade that never completes times out after 2 minutes and offers a manual refresh', async () => {
    await H('account:clear'); await settle();
    state.subTier = 'free'; state.devicePolls = 0; rec.open.length = 0;
    await H('account:signin'); const sp = liveTimers(5000).slice(-1)[0]; await sp.fn(); await settle(); await sp.fn(); await settle();
    assert.strictEqual((await H('account:load')).tier, 'free');
    await H('account:upgrade');
    const poll = liveTimers(5000).slice(-1)[0];
    await poll.fn(); await settle();
    assert.strictEqual((await H('account:load')).upgradePollTimedOut, false, 'not timed out yet');
    const realNow = Date.now; Date.now = () => realNow() + 121000;
    try { await poll.fn(); await settle(); } finally { Date.now = realNow; }
    assert.strictEqual((await H('account:load')).upgradePollTimedOut, true);
    assert.strictEqual(poll.cleared, true);
  });

  await test('sign out clears the keychain, the tray and any running poll', async () => {
    await H('account:upgrade'); const poll = liveTimers(5000).slice(-1)[0];
    const a = await H('account:clear'); await settle();
    assert.strictEqual(a.signedIn, false);
    assert.strictEqual(kt.m.size, 0, 'keychain emptied');
    assert.strictEqual(poll.cleared, true);
    assert.ok(labels().includes('Sign in…'));
  });

  await test('the window loads the GATEWAY dashboard URL, and never a local file', async () => {
    const urls = rec.loaded.filter((u) => !/^data:/.test(u));
    assert.ok(urls.length >= 1, 'the dashboard was loaded: ' + JSON.stringify(rec.loaded));
    assert.ok(urls.every((u) => /^http:\/\/localhost:8787\/dashboard/.test(u)), JSON.stringify(urls));
    assert.ok(!rec.loaded.some((u) => /^file:/.test(u)));
  });

  await test('signed-in paid user: tray Account… routes to the dashboard #account tab; Manage plan (IPC) opens the web page', async () => {
    state.subTier = 'saver'; state.devicePolls = 0; rec.open.length = 0;
    await H('account:signin'); const sp = liveTimers(5000).slice(-1)[0]; await sp.fn(); await settle(); await sp.fn(); await settle();
    await H('account:refresh'); await settle();
    assert.strictEqual((await H('account:load')).tier, 'saver');
    assert.ok(labels().includes('Account…') && !labels().includes('Manage plan…'));
    rec.open.length = 0;
    assert.deepStrictEqual(await H('account:manage'), { ok: true });
    assert.deepStrictEqual(rec.open, ['https://ownasquare.com/cheaper/account']);
    assert.deepStrictEqual(rec.open, ['https://ownasquare.com/cheaper/account']);
    // The tray row: through the SAME deep-link path as a cheaper://account click, into the
    // gateway dashboard's hash router -- no external browser, no local file.
    rec.open.length = 0; rec.js.length = 0;
    rec.menu.find((i) => i.label === 'Account…').click(); await settle();
    assert.deepStrictEqual(rec.js, ["location.hash = '#account'"]);
    assert.deepStrictEqual(rec.open, []);
  });

  await test('DEFAULT OFF: with no flag set there are no Account rows, no sign-in, no upgrade, no network', async () => {
    await H('account:clear'); await settle();
    account.configure({ env: {} });
    try {
      const before = state.calls.length;
      await H('account:clear'); await settle(); // forces a tray rebuild
      assert.ok(!labels().some((l) => /Sign in|Upgrade|Account…|Plan:/.test(l)), JSON.stringify(labels()));
      assert.ok(labels().includes('Open Cheaper…'), 'the rest of the tray is untouched');
      assert.deepStrictEqual(await H('account:signin'), { ok: false, reason: 'disabled' });
      assert.deepStrictEqual(await H('account:upgrade'), { ok: false, reason: 'disabled' });
      assert.deepStrictEqual(await H('account:manage'), { ok: false, reason: 'disabled' });
      assert.strictEqual((await H('account:load')).enabled, false);
      assert.strictEqual(state.calls.length, before, 'no request left the machine');
    } finally { account.configure({ env: { CHEAPER_PAID_TIER: '1' } }); }
  });

  await test('the 24h re-validation timer is armed', async () => {
    assert.ok(liveTimers(24 * 60 * 60 * 1000).length >= 1);
  });

  await test('an unknown account action never reaches a handler (preload table)', async () => {
    const stub = { contextBridge: { exposeInMainWorld: (n, api) => { stubs.__api = api; } }, ipcRenderer: { invoke: (ch) => Promise.resolve({ ch }), on() {} } };
    const prev = stubs.electron; stubs.electron = stub;
    delete require.cache[require.resolve(path.join(R, 'preload.js'))];
    require(path.join(R, 'preload.js')); stubs.electron = prev;
    assert.strictEqual(await stubs.__api.account('../../evil'), null);
    assert.strictEqual((await stubs.__api.account('signin')).ch, 'account:signin');
    assert.strictEqual((await stubs.__api.account()).ch, 'account:load');
  });

  global.setInterval = realSetInterval; global.clearInterval = realClearInterval;
  fs.rmSync(TMP, { recursive: true, force: true });
  const failed = results.filter((x) => !x).length;
  if (results.length < 17) { console.error(`\n  only ${results.length} tests ran; expected at least 17`); process.exit(1); }
  console.log(failed ? `\n  ${failed} of ${results.length} FAILED` : `\n  all ${results.length} main.js account tests passed`);
  process.exit(failed ? 1 : 0);
})();
