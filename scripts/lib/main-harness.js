'use strict';
// Loads the REAL main.js under a recording stub of `electron`, `electron-updater` and `child_process`, the technique of
// scripts/test-main-analytics.js made reusable. Every call that matters is recorded in order: spawn, BrowserWindow, win.loadURL,
// webContents.loadURL, shell.openExternal, IPC handlers, will-navigate and before-input-event listeners, app events, tray menus.
// A scenario gets a fresh main.js (module cache cleared), its own HOME, its own environment, and puts everything back on cleanup().
//   root        the tree to load main.js from (a scratch copy for the removal test)
//   env         extra environment (CHEAPER_ACCOUNT_BASE, CHEAPER_NO_WELCOME, CHEAPER_ACCOUNT)
//   argv        extra process.argv entries (a cheaper:// link for a cold start)
//   accountWrap (deps) => deps: injected into src/account's create() (timers, timeouts, now, fs ...)
//   safeStorage / dialog   what the electron stub exposes
//   autoUpdater            the electron-updater stub (default: does nothing)
//   cheaperIsFile          make ~/.cheaper a plain file (an unusable home), for the blackhole test

const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');
const { EventEmitter } = require('events');

const R = path.resolve(__dirname, '..', '..');
const GATEWAY_OK = { ok: true, mode: 'test', auth_required: true, token_private: true, code_sha: 'abc123' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A gateway stand-in that passes isOurGateway, so loadDashboard() really reaches the dashboard.
function startGateway(respond) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, token: req.headers['x-cheaper-token'] || null });
    const r = req.url === '/healthz' ? { status: 200, body: GATEWAY_OK } : (respond ? respond(req) : { status: 404, body: {} });
    res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(r.raw !== undefined ? r.raw : JSON.stringify(r.body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, hits, close: () => new Promise((r) => { try { server.closeAllConnections(); } catch { /* old node */ } server.close(() => r()); }),
  })));
}

// Deterministic timers for the account layer: nothing fires until the test says so.
function makeTimers() {
  const list = [];
  return {
    setTimeout(fn, ms) { const t = { fn, ms, cleared: false, fired: false, unref() { return t; } }; list.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    armed: () => list.filter((t) => !t.cleared && !t.fired),
    fire(pred) { const t = list.find((x) => !x.cleared && !x.fired && (!pred || pred(x))); if (!t) throw new Error('no such armed timer'); t.fired = true; return t.fn(); },
    all: list,
  };
}

async function loadMain(o) {
  const root = o.root || R;
  const mainPath = path.join(root, 'main.js');
  const saved = { env: {}, argv: process.argv.slice(), setInterval: global.setInterval, load: Module._load };
  for (const k of ['HOME', 'USERPROFILE', 'CHEAPER_PORT', 'CHEAPER_ACCOUNT_BASE', 'CHEAPER_NO_WELCOME', 'CHEAPER_ACCOUNT']) saved.env[k] = process.env[k];
  process.env.HOME = o.home; process.env.USERPROFILE = o.home; process.env.CHEAPER_PORT = String(o.port);
  for (const k of ['CHEAPER_ACCOUNT_BASE', 'CHEAPER_NO_WELCOME', 'CHEAPER_ACCOUNT']) delete process.env[k];
  Object.assign(process.env, o.env || {});
  if (o.argv) process.argv = process.argv.slice(0, 2).concat(o.argv);
  if (o.cheaperIsFile) fs.writeFileSync(path.join(o.home, '.cheaper'), 'not a directory');
  else { fs.mkdirSync(path.join(o.home, '.cheaper'), { recursive: true }); fs.writeFileSync(path.join(o.home, '.cheaper', 'dash.token'), 'TESTTOKEN-0123456789abcdef'); }

  const rec = { events: [], loads: [], opened: [], ipc: {}, appOn: {}, trays: [], wins: [], js: [], dialogs: [], electronNet: [], rejectLoads: 0, rejectWith: null };
  let readyCb = null;
  const nextLoad = () => { if (rec.rejectLoads > 0) { rec.rejectLoads--; return Promise.reject(rec.rejectWith || new Error('load failed')); } return Promise.resolve(); };
  class BW {
    constructor() {
      const self = this; self.destroyed = false; self.winOn = {}; self.wcOn = {}; self._url = '';
      rec.events.push(['BrowserWindow']);
      self.webContents = {
        setWindowOpenHandler() {}, on: (ev, fn) => { (self.wcOn[ev] = self.wcOn[ev] || []).push(fn); },
        loadURL: (url, opts) => { rec.loads.push({ kind: 'wc', url, header: !!(opts && opts.extraHeaders) }); self._url = url; return nextLoad(); },
        getURL: () => self._url, send() {},
        executeJavaScript: (js) => { rec.js.push(js); return o.exec ? o.exec(js) : Promise.resolve('none'); },
      };
      rec.wins.push(self);
    }
    loadURL(url) { rec.loads.push({ kind: 'win', url }); this._url = url; return nextLoad(); }
    show() { rec.events.push(['show']); } focus() {} isDestroyed() { return this.destroyed; } on(ev, fn) { this.winOn[ev] = fn; }
  }
  const fakeChild = () => Object.assign(new EventEmitter(), { pid: 99999, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const electron = {
    app: { requestSingleInstanceLock: () => true, on(ev, fn) { (rec.appOn[ev] = rec.appOn[ev] || []).push(fn); }, quit() {}, isPackaged: !!o.isPackaged, dock: null,
      setAsDefaultProtocolClient() {}, getVersion: () => '0.0.0-test', getPath: () => o.home, whenReady: () => ({ then: (cb) => { readyCb = cb; } }) },
    Tray: class { constructor() { this.handlers = {}; rec.trays.push(this); } setToolTip() {} on(ev, fn) { this.handlers[ev] = fn; } setContextMenu(m) { this.menu = m; } setTitle() {} },
    Menu: { buildFromTemplate: (t) => t }, BrowserWindow: BW,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({}) },
    shell: { openExternal: (u) => { rec.opened.push(u); return Promise.resolve(); }, showItemInFolder() {} },
    ipcMain: { handle: (ch, fn) => { rec.ipc[ch] = fn; } },
    dialog: o.dialog || { showMessageBox: async () => ({ response: 1 }), showSaveDialog: async () => ({ canceled: true }) },
    Notification: class { static isSupported() { return false; } show() {} },
    safeStorage: o.safeStorage, net: { request: (...a) => { rec.electronNet.push(a); throw new Error('electron net must not be used'); } },
    session: { defaultSession: { fetch: (...a) => { rec.electronNet.push(a); throw new Error('electron session must not be used'); } } },
  };
  const stubs = { electron, 'electron-updater': { autoUpdater: o.autoUpdater || { on() {}, checkForUpdates: async () => {} } },
    child_process: { spawn: (...a) => { rec.events.push(['spawn', a[1] && a[1][0]]); return fakeChild(); }, spawnSync: () => ({ status: 0 }) } };
  const origLoad = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if ((o.accountWrap || o.accountPatch) && request === './src/account' && parent && parent.filename === mainPath) {
      const real = origLoad.call(this, request, parent, ...rest);
      return Object.assign({}, real, { create: (d) => { const a = real.create(o.accountWrap ? o.accountWrap(d) : d); return o.accountPatch ? o.accountPatch(a) : a; } });
    }
    return origLoad.call(this, request, parent, ...rest);
  };
  global.setInterval = () => { const t = saved.setInterval(() => {}, 2 ** 30); t.unref && t.unref(); return t; }; // main.js arms intervals; none may keep this process alive
  const clear = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(root + path.sep) && !k.includes('node_modules')) delete require.cache[k]; };
  clear();
  require(mainPath);
  if (!readyCb) throw new Error('main.js did not register a whenReady callback');

  const settle = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  async function waitFor(cond, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(15); } return cond(); }
  const win = () => rec.wins[rec.wins.length - 1];
  const dashUrl = 'http://localhost:' + o.port + '/dashboard';
  const h = {
    rec, port: o.port, home: o.home, win, settle, waitFor, sleep, dashUrl,
    ready: async () => { readyCb(); await settle(); },
    nav(url, extra) { let prevented = false; for (const fn of win().wcOn['will-navigate'] || []) fn(Object.assign({ preventDefault() { prevented = true; }, isMainFrame: true }, extra || {}), url); return { prevented }; },
    key(input) { let prevented = false; for (const fn of win().wcOn['before-input-event'] || []) fn({ preventDefault() { prevented = true; } }, Object.assign({ type: 'keyDown' }, input)); return { prevented }; },
    failLoad(code, isMainFrame = true) { for (const fn of win().wcOn['did-fail-load'] || []) fn({}, code, 'x', 'u', isMainFrame); },
    closeWindow() { const w = win(); w.destroyed = true; if (w.winOn.closed) w.winOn.closed(); },
    appEmit(name, ...a) { for (const fn of rec.appOn[name] || []) fn({ preventDefault() {} }, ...a); },
    dashEvent: () => ({ sender: win().webContents, senderFrame: { parent: null, url: dashUrl + '#account' } }),
    pageEvent: (extra) => Object.assign({ sender: win().webContents, senderFrame: { parent: null, url: win()._url } }, extra || {}),
    invoke: (ch, ev, ...a) => rec.ipc[ch](ev, ...a),
    menu: () => (rec.trays[0] && rec.trays[0].menu) || [],
    clickMenu(label) { const m = h.menu().find((x) => x.label === label); if (!m || !m.click) throw new Error('no menu item ' + label); return m.click(); },
    cleanup() {
      Module._load = saved.load; global.setInterval = saved.setInterval; process.argv = saved.argv;
      for (const [k, v] of Object.entries(saved.env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      clear();
    },
  };
  return h;
}

module.exports = { loadMain, startGateway, makeTimers, sleep, R, GATEWAY_OK };
