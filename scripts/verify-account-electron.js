#!/usr/bin/env node
'use strict';
// MANUAL end-to-end proof, in REAL Electron, that the gateway dashboard is the account
// surface. Not part of `npm test` (it needs the Electron binary, a Python with the gateway's
// dependencies, and the sibling cheaper-app checkout) -- run it when the bridge, the tray,
// or the dashboard's Account tab changes:
//
//   CHEAPER_APP_DIR=<path to a cheaper-app checkout> \
//     node_modules/.bin/electron scripts/verify-account-electron.js
//
// What it proves that the unit tests cannot:
//   1. the preload bridge (window.cheaper.account/subscription/upgrade) really exists on the
//      page the window loads from the GATEWAY (a remote-origin page), not only in theory;
//   2. the real dashboard.html mounts the Account tab, tier badge, Upgrade button and fee card
//      from that bridge, and #account routes to it through the real `cheaper://account` path;
//   3. clicking Upgrade reaches the real main-process handler and the checkout URL it opens.
//
// THE STUBS LIVE HERE, never in production code: the keychain (a free-tier session returned
// from keytar.getPassword) and the Own a Square network (subscription/token answers) are
// replaced through account.configure(). Everything else -- main.js, preload.js, the gateway
// process, dashboard.html -- is the real thing.
//
// Isolation: HOME is a temp dir (so ~/.cheaper, the PID file and the dash token are not the
// developer's), the gateway runs on its own port, the cheaper:// protocol registration is
// stubbed out (it would otherwise re-point the OS handler at this dev Electron), and
// shell.openExternal is recorded instead of opening a browser.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync, spawn: realSpawn } = require('child_process');
const cp = require('child_process');
const electron = require('electron');
const { app, BrowserWindow } = electron;

const DESK = path.resolve(__dirname, '..');
const APP_DIR = path.resolve(process.env.CHEAPER_APP_DIR || path.join(DESK, '..', 'cheaper-app'));
const OUT = process.env.VERIFY_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-verify-out-'));
const PORT = process.env.VERIFY_PORT || '8791';
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-verify-home-'));
const results = { checks: [], out: OUT };
// A breadcrumb trail that survives a hang: when a step never returns, the last line of this
// file names it. (A GUI Electron started from a detached session can stall silently.)
function trace(msg) { try { fs.appendFileSync(path.join(OUT, 'progress.log'), new Date().toISOString().slice(11, 23) + ' ' + msg + '\n'); } catch { /* best effort */ } }
trace('script start');

function check(name, ok, detail) { results.checks.push({ name, ok: !!ok, detail: detail === undefined ? null : detail }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) { try { const v = await fn(); if (v) return v; } catch { /* keep trying */ } if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(300); }
}

// ---- real Python user-site, resolved BEFORE HOME is redirected (as playwright.config.js does)
let PYPATH = '';
try {
  PYPATH = execFileSync('python3', ['-c', 'import site,sys;print(site.getusersitepackages());print("\\n".join(sys.path))'],
    { encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(Boolean).join(':');
} catch { /* the gateway will fail to start and the run says so */ }

// A gateway left over from an earlier run (app.exit() skips 'before-quit', so the child it
// spawned can outlive it) would answer /healthz with a valid identity, main.js would adopt
// it, and this script would then test a STALE dashboard with a token that is not its own --
// which looks exactly like "the Account tab never appeared". Refuse to run beside one.
try {
  const busy = execFileSync('lsof', ['-nP', '-iTCP:' + PORT, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).trim();
  if (busy) { console.error('  port ' + PORT + ' is already bound (pid ' + busy.split('\n')[0] + '); set VERIFY_PORT or stop that process'); process.exit(2); }
} catch { /* lsof exits 1 when nothing listens: the port is free */ }

process.env.HOME = HOME; process.env.USERPROFILE = HOME;
process.env.CHEAPER_PORT = PORT;
app.setPath('userData', path.join(HOME, 'userData'));
app.setAsDefaultProtocolClient = () => true;
const opened = [];
electron.shell.openExternal = async (u) => { opened.push(u); };

// ---- the sibling CLI is whichever cheaper-app checkout CHEAPER_APP_DIR names (default: the
// sibling), not whatever node_modules/cheaper happens to link to.
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'cheaper/package.json') return path.join(APP_DIR, 'cli', 'package.json');
  return origResolve.call(this, req, ...rest);
};

// ---- no pip run; give the gateway its Python packages and the isolated HOME
const origSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  if (Array.isArray(args) && args.includes('pip')) return origSpawn(process.execPath, ['-e', ''], { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  if (Array.isArray(args) && args.includes('uvicorn')) {
    return origSpawn(cmd, args, { ...(opts || {}), env: { ...process.env, HOME, PYTHONPATH: PYPATH } });
  }
  return origSpawn(cmd, args, opts);
};

// ---- the stubs: keychain + Own a Square
const account = require(path.join(DESK, 'src', 'account.js'));
const SESSION = { accountId: 'acct_e2e', email: 'e2e@example.com', tier: 'free', expiresAt: new Date(Date.now() + 3600e3).toISOString(), refreshToken: 'RT-STUB', accessToken: 'AT-STUB' };
account.configure({
  env: { CHEAPER_PAID_TIER: '1' },
  keytar: { getPassword: async () => JSON.stringify(SESSION), setPassword: async () => {}, deletePassword: async () => {} },
  fetch: async (url) => {
    const p = new URL(url).pathname;
    if (p === '/api/cheaper/subscription') return { status: 200, ok: true, json: async () => ({ tier: 'free', status: 'active', priceMonthly: 0 }) };
    return { status: 404, ok: false, json: async () => ({}) };
  },
});
let realKeytar = null;
try { const k = require('keytar'); realKeytar = typeof k.getPassword === 'function' && typeof k.setPassword === 'function'; } catch (e) { realKeytar = 'load failed: ' + e.message; }
check('the real native keytar module loads inside Electron (not exercised against the keychain)', realKeytar === true, realKeytar);

require(path.join(DESK, 'main.js'));

async function ev(win, code) { return win.webContents.executeJavaScript(code, true); }
async function shot(win, name) {
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT, name), img.toPNG());
}

async function run() {
  trace('run(): waiting for the window');
  const win = await until(() => BrowserWindow.getAllWindows()[0], 30000, 'the window');
  trace('window exists');
  // Everything the page logs, in the breadcrumb file: a thrown script error here is the
  // difference between "the bridge is missing" and "the page died before using it".
  win.webContents.on('console-message', (_e, level, message, line, src) => trace('page console[' + level + '] ' + String(message).slice(0, 300) + ' @' + String(src).split('/').pop() + ':' + line));
  win.webContents.on('did-start-navigation', (_e, url, inPlace, isMain) => { if (isMain) trace('navigate ' + String(url).replace(/token=[^&#]*/, 'token=…')); });
  await until(() => win.webContents.getURL().startsWith(`http://localhost:${PORT}/dashboard`), 90000, 'the gateway dashboard to load in the window');
  await until(async () => (await ev(win, 'document.readyState')) === 'complete', 20000, 'document complete');
  trace('dashboard loaded');
  results.url = win.webContents.getURL();
  check('the window shows the GATEWAY dashboard (http://localhost:PORT/dashboard), not a local file', /^http:\/\/localhost:\d+\/dashboard/.test(results.url), results.url);

  const bridge = await ev(win, `({ has: typeof window.cheaper, keys: window.cheaper ? Object.keys(window.cheaper).sort() : [], origin: location.origin })`);
  check('window.cheaper exists on the remote gateway page', bridge.has === 'object', bridge);
  // 10 original + account/subscription/upgrade (paid tier) + analytics (Workstream 7, a
  // separate change on this branch). A new function belongs in this list on purpose.
  const EXPECTED = ['account', 'analytics', 'installAll', 'onChanged', 'openExternal', 'peek', 'port', 'startGateway',
    'status', 'stopGateway', 'subscription', 'token', 'uninstallAll', 'upgrade'];
  check('the bridge exposes exactly the expected ' + EXPECTED.length + ' functions',
    JSON.stringify(bridge.keys) === JSON.stringify(EXPECTED), bridge.keys);

  // The bridge never returns a secret, called for real through the real IPC.
  const raw = await ev(win, `window.cheaper.subscription({}).then(r => JSON.stringify(r))`);
  check('subscription() over real IPC returns no token', !/RT-STUB|AT-STUB|refreshToken|accessToken/.test(raw), raw);

  // Let the dashboard's own account code run (it polls on load and after peek).
  try {
    await until(async () => (await ev(win, `!document.getElementById('accountTab').hidden`)), 20000, 'the Account tab to be revealed');
  } catch (e) {
    const diag = await ev(win, `window.cheaper.subscription({}).then(function(r){ return JSON.stringify({ enabled: r.account && r.account.enabled, signedIn: r.account && r.account.signedIn, tier: r.account && r.account.tier,
      tabHidden: document.getElementById('accountTab').hidden, hash: location.hash, url: location.pathname }); }, function(err){ return 'subscription() rejected: ' + err; })`);
    trace('DIAG ' + diag);
    results.diag = diag;
    throw e;
  }

  // The REAL deep-link path: macOS open-url -> handleDeepLink -> location.hash.
  app.emit('open-url', { preventDefault() {} }, 'cheaper://account');
  await until(async () => (await ev(win, `location.hash`)) === '#account', 10000, '#account hash');
  await sleep(600);
  const view = await ev(win, `({
    paneActive: document.getElementById('tab-account').classList.contains('active'),
    tabActive: document.querySelector('#tabNav a[data-tab="account"]').classList.contains('active'),
    badge: document.getElementById('tierBadge').hidden ? null : document.getElementById('tierBadge').textContent,
    upgradeVisible: !document.getElementById('upgradeBtn').hidden,
    body: document.getElementById('accountBody').innerText,
    actions: Array.from(document.querySelectorAll('#accountActions button')).map(b => b.textContent),
    fee: document.getElementById('feeCard').innerText,
    pitch: document.getElementById('pitchLine').hidden ? null : document.getElementById('pitchLine').textContent,
    bad: /NaN|undefined|\\[object Object\\]/.test(document.getElementById('tab-account').innerText),
  })`);
  results.view = view;
  check('cheaper://account activates the Account pane and tab in the gateway dashboard', view.paneActive && view.tabActive, view);
  check('the tier badge reads Free', view.badge === 'Free', view.badge);
  check('the account body shows the stubbed email and plan', /e2e@example\.com/.test(view.body) && /Free/.test(view.body), view.body);
  check('Upgrade is offered (header button and Account tab)', view.upgradeVisible && view.actions.includes('Upgrade to Saver'), view.actions);
  check('no NaN / undefined / [object Object] in the Account pane', !view.bad);
  await shot(win, '01-account-zero-savings.png');

  // Scenario 2: the desktop's peek.json carries real savings, as refreshPeek() would write it.
  const peekFile = path.join(HOME, '.cheaper', 'peek.json');
  fs.mkdirSync(path.dirname(peekFile), { recursive: true });
  fs.writeFileSync(peekFile, JSON.stringify({ available: true, totals: { dollarsSaved: 62.5, annualizedSaved: 480, savedPct: 60, downgradable: 80, calls: 130 }, harnesses: [] }));
  await ev(win, 'location.reload()');
  await until(async () => (await ev(win, `document.readyState`)) === 'complete', 20000, 'reload');
  await ev(win, `location.hash = '#account'`);
  await until(async () => /\$40\.00/.test(await ev(win, `document.getElementById('feeCard').innerText`)), 30000, 'the fee card to show $40.00 a month');
  const view2 = await ev(win, `({ fee: document.getElementById('feeCard').innerText, pitch: document.getElementById('pitchLine').hidden ? null : document.getElementById('pitchLine').textContent })`);
  results.view2 = view2;
  check('with $480/yr measured, the fee card shows $40.00/month and the honest pitch',
    /\$40\.00/.test(view2.fee) && /could have saved you \$40\.00 a month/.test(view2.fee) && /Saver plan would have paid for itself/.test(view2.fee), view2.fee);
  check('the header pitch line shows the same sentence', !!view2.pitch && /\$40\.00 a month/.test(view2.pitch), view2.pitch);
  await shot(win, '02-account-with-savings.png');

  // Upgrade: a real click on the real button -> preload -> ipcMain -> beginUpgrade().
  opened.length = 0;
  await ev(win, `document.querySelector('#accountActions button[data-act="upgrade"]').click()`);
  await until(() => opened.length > 0, 10000, 'the checkout URL to be opened');
  const u = new URL(opened[0]);
  check('Upgrade opens the Own a Square checkout in the OS browser with the accountId',
    u.protocol === 'https:' && u.pathname === '/cheaper/checkout' && u.searchParams.get('accountId') === 'acct_e2e' && u.searchParams.get('plan') === 'saver', opened[0]);
  check('the checkout URL carries no token', !/RT-STUB|AT-STUB/.test(opened[0]));

  // Print never includes the account pane.
  const printHidden = await ev(win, `getComputedStyle(document.getElementById('tab-account')).display`);
  results.printNote = 'screen display=' + printHidden;
}

app.whenReady().then(async () => {
  trace('app ready');
  let code = 0;
  try { await run(); } catch (e) { check('run completed', false, String(e && e.message || e)); }
  if (results.checks.some((c) => !c.ok)) code = 1;
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(results, null, 2));
  for (const c of results.checks) console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + (c.ok ? '' : '  -> ' + JSON.stringify(c.detail)));
  console.log(code ? '\n  FAILED (details in ' + OUT + ')' : '\n  all ' + results.checks.length + ' real-Electron checks passed (screenshots in ' + OUT + ')');
  trace('exiting ' + code);
  // main.js stops the gateway it spawned on 'before-quit'; app.exit() does not emit it.
  try { app.emit('before-quit'); } catch { /* best effort */ }
  app.exit(code);
  // app.exit() has been seen to leave the process alive under a detached session; do not
  // let a finished verification sit there holding a runner slot.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 4000).unref();
});
