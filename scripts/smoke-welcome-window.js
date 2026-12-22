'use strict';
// REAL-WINDOW smoke test of the welcome (not part of `npm test`: it needs an Electron binary). Run it with Electron 31:
//   <path-to-Electron-31>/Electron.app/Contents/MacOS/Electron scripts/smoke-welcome-window.js
// It uses the REAL preload.js, the REAL src/account (pages, controller) and the same will-navigate, before-input-event and IPC wiring as main.js
// (the IPC handler below is a copy of main.js's account:welcome handler), against hidden windows, with a loopback base and a recording shell. It answers
// the questions a stubbed electron cannot: does a click on a data: page reach the bridge or will-navigate, does getURL() equal the exact string, what
// does senderFrame look like, do Enter and Escape reach before-input-event, and does autofocus land on Skip. It does not touch safeStorage or the keychain.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { app, BrowserWindow, ipcMain } = require('electron');
const R = path.resolve(__dirname, '..');
const account = require(path.join(R, 'src', 'account'));
const { buildPages } = require(path.join(R, 'src', 'account', 'welcome'));

const BASE = 'http://127.0.0.1:9';
const pages = buildPages({ host: '127.0.0.1:9' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const note = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
async function until(fn, ms = 4000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(25); } return !!fn(); }
let ctx = null;

// A copy of main.js's account:welcome handler, plus a record of what Electron actually hands it.
ipcMain.handle('account:welcome', (e, choice) => {
  const c = ctx; if (!c) return false;
  const f = e.senderFrame;
  c.log.ipc.push({ senderIsWindow: e.sender === c.wc, hasFrame: !!f, parent: f ? (f.parent === null ? 'null' : typeof f.parent) : 'none', urlHead: f && typeof f.url === 'string' ? f.url.slice(0, 15) : null });
  try { return !!(e.sender === c.wc && f && !f.parent && typeof choice === 'string' && c.acct.isFlowPage(c.wc.getURL()) ? c.acct.bridgeWelcome(choice) : false); } catch { return false; }
});

async function makeApp({ preload = true, show = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-smoke-home-'));
  const log = { navs: [], keys: [], ipc: [], opened: [], finished: 0, shown: [] };
  const win = new BrowserWindow({ show, width: 700, height: 500, webPreferences: Object.assign({ contextIsolation: true }, preload ? { preload: path.join(R, 'preload.js') } : {}) });
  const wc = win.webContents;
  const acct = account.create({
    env: { CHEAPER_ACCOUNT_BASE: BASE }, home, isPackaged: false, electron: { shell: { openExternal: (u) => { log.opened.push(u); return Promise.resolve(); } } },
    ui: { finish: () => { log.finished++; }, showPage: (u) => { log.shown.push(u); win.loadURL(u).catch(() => {}); }, changed() {} },
  });
  wc.on('will-navigate', (e, url) => { log.navs.push(url); acct.navigate(e, url, wc); });
  wc.on('before-input-event', (e, input) => { log.keys.push(input.key + ':' + input.type); acct.input(e, input, wc); });
  ctx = { log, wc, acct, win, home };
  const asked = acct.beginWelcome('normal');
  await win.loadURL(acct.welcomeUrl());
  await sleep(150);
  return { log, wc, acct, win, home, asked };
}
const rectOf = (wc, c) => wc.executeJavaScript(`(function(){var b=document.querySelector('button[data-c=${c}]');var r=b.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),focused:document.activeElement===b};})()`);
async function click(wc, c) { const r = await rectOf(wc, c); wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 }); wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 }); return r; }
const done = (a) => { try { a.win.destroy(); } catch { /* gone */ } };

app.whenReady().then(async () => {
  const watchdog = setTimeout(() => { console.log('FAIL smoke watchdog: 90 s'); app.exit(2); }, 90000);
  if (app.dock) app.dock.hide();
  console.log('electron ' + process.versions.electron + ', chrome ' + process.versions.chrome + ', ' + process.platform + ' ' + process.arch);
  try {
    // 1. the page loads, the bridge is exposed, getURL() equals the exact string, Skip has autofocus
    let a = await makeApp();
    note('welcome asked on a fresh home and loaded as a data: page', a.asked === true);
    const url = a.wc.getURL();
    note('webContents.getURL() equals the exact welcome string main.js compares against', url === pages.welcome, url === pages.welcome ? '' : 'lengths ' + url.length + ' vs ' + pages.welcome.length);
    note('the preload bridge exposes accountWelcome to the data: page', await a.wc.executeJavaScript('typeof window.cheaper === "object" && typeof window.cheaper.accountWelcome === "function"'));
    const r = await rectOf(a.wc, 'skip');
    note('autofocus lands on the Skip button (so Enter and the probe see it)', r.focused === true);
    // 2. a real mouse click on Skip: page script -> preload -> ipc -> handler (sender, main frame, exact page) -> resolved
    await click(a.wc, 'skip');
    note('a real mouse click on Skip resolves the welcome through the bridge', await until(() => a.log.finished === 1), JSON.stringify(a.log.ipc[0] || null));
    note('senderFrame is the main frame: parent is null, url starts with data:', a.log.ipc[0] && a.log.ipc[0].senderIsWindow && a.log.ipc[0].hasFrame && a.log.ipc[0].parent === 'null' && /^data:text\/html/.test(a.log.ipc[0].urlHead || ''));
    done(a);

    // 3. no bridge (no preload): the same click is a form submission to cheaper-welcome://, seen by will-navigate
    a = await makeApp({ preload: false });
    await click(a.wc, 'create');
    note('with no bridge, a click on Create reaches will-navigate as cheaper-welcome://create (formaction route)', await until(() => a.log.navs.some((u) => u.startsWith('cheaper-welcome://create'))), a.log.navs.join(' '));
    note('...and starts the sign-in: the browser was opened on the account base and the waiting screen shown', await until(() => a.log.opened.length === 1 && a.log.shown.length >= 1), a.log.opened[0] ? new URL(a.log.opened[0]).origin : 'not opened');
    a.acct.interrupt(); done(a);

    // 4. keys: Escape and Enter reach before-input-event and skip
    a = await makeApp(); a.wc.focus();
    a.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); a.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    note('Escape reaches before-input-event and skips', await until(() => a.log.finished === 1), a.log.keys.join(' '));
    done(a);
    a = await makeApp(); a.wc.focus();
    for (const t of ['keyDown', 'char', 'keyUp']) a.wc.sendInputEvent({ type: t, keyCode: t === 'char' ? '\r' : 'Enter' });
    note('Enter with Skip focused skips (natively, or by main after its probe)', await until(() => a.log.finished === 1, 5000), a.log.keys.join(' ') + ' navs=' + a.log.navs.join(','));
    done(a);

    // 5. a page that is NOT the welcome (a dashboard-origin page) cannot trigger accountWelcome
    const srv = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>x</title><script>window.cheaper.accountWelcome("skip").then(function(v){document.title="r="+v});</script>'); });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    a = await makeApp(); await a.win.loadURL('http://127.0.0.1:' + srv.address().port + '/dashboard');
    note('a dashboard-origin page calling accountWelcome gets false and nothing happens', await until(() => a.wc.getTitle() === 'r=false') && a.log.finished === 0, a.wc.getTitle());
    done(a); srv.close();
  } catch (e) { note('smoke aborted', false, String(e && e.stack || e).split('\n')[0]); }
  clearTimeout(watchdog);
  const bad = results.filter((x) => !x.ok).length;
  console.log('\n' + (bad ? bad + ' FAILED of ' + results.length : 'all ' + results.length + ' real-window checks passed'));
  app.exit(bad ? 1 : 0);
});
