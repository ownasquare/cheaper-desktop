'use strict';
// Cheaper menu-bar app. One-click install/uninstall of adaptive model routing
// (skill + agents + hook + plugin + gateway + `cheaper` CLI) and a live monitor.
// Cross-platform (macOS menu bar / Windows & Linux tray). Build signed installers
// with `npm run dist` on each OS.
const { app, Tray, Menu, BrowserWindow, nativeImage, shell, ipcMain, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const PORT = process.env.CHEAPER_PORT || '8787';
let tray = null;
let win = null;
let gateway = null;

// A second `cheaper://` click (or a second app launch) must not spawn a second
// gateway trying to bind the same port. Ask for the single-instance lock before
// anything else; if we don't get it, another instance already owns it — quit and
// let the 'second-instance' handler on the FIRST instance take the deep link.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Windows/Linux: a `cheaper://` link launches a brand-new process, which
  // immediately loses the lock race above and forwards its argv here instead.
  app.on('second-instance', (_e, argv) => {
    const link = argv.find((a) => a && a.startsWith('cheaper://'));
    if (link) handleDeepLink(link);
    showWindow();
  });
}

// macOS: a `cheaper://` link fires 'open-url' on the app instance, and on a cold
// start it can fire BEFORE app.whenReady() resolves — so this must be registered
// at module scope, not inside the whenReady() callback below, or the very first
// click after install is silently dropped.
app.on('open-url', (e, url) => {
  e.preventDefault();
  handleDeepLink(url);
});

// Cold start (any platform): the OS may launch us with the link as an argv entry
// instead of (or in addition to) the events above.
const coldStartLink = process.argv.find((a) => a && a.startsWith('cheaper://'));

// A deep link that arrives before the dashboard has finished loading (window not
// yet created, or still on the gateway health-gate) is queued here and replayed
// once loadDashboard() resolves. This is the main cold-start failure mode: a link
// clicked while the app is closed must still land on the right tab.
let pendingDeepLink = null;
// True once loadDashboard() has actually landed the window on the live
// gateway-served /dashboard page (not the splash screen, not the error page).
let dashboardReady = false;
const DEEP_LINK_TABS = ['dashboard', 'reports', 'logs', 'monitor'];

// Parse + allowlist a `cheaper://<tab>` URL and route it via the dashboard's own
// hash router. Never interpolate anything but the allowlisted tab name into
// executeJavaScript -- anything not in DEEP_LINK_TABS is silently ignored.
function handleDeepLink(url) {
  if (!url) return;
  let tab;
  try { tab = new URL(url).hostname; } catch { return; }
  if (!DEEP_LINK_TABS.includes(tab)) return;
  showWindow();
  if (!dashboardReady) {
    // Window/gateway not ready yet (cold start) — queue it, loadDashboard()
    // will replay it the moment the dashboard finishes loading.
    pendingDeepLink = tab;
    return;
  }
  win.webContents.executeJavaScript("location.hash = '#" + tab + "'").catch(() => {});
}

// GUI apps launched from Finder/Explorer inherit a minimal PATH, so `claude`,
// `node`, and `python3` may be invisible. Prepend the usual locations before we
// shell out to any of them. (The plugin install still works without `claude` via
// the direct-registry fallback; this just lets the CLI branch be preferred.)
function fixPath() {
  if (process.platform === 'win32') return;
  const home = os.homedir();
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.local/bin'),
    path.join(home, '.volta/bin'), '/usr/bin', '/bin'];
  const cur = (process.env.PATH || '').split(path.delimiter);
  process.env.PATH = [...new Set([...cur, ...extra])].filter(Boolean).join(path.delimiter);
}

// Resolve the bundled CLI. Packaged: <resources>/cli (electron-builder copies the
// installed `cheaper` package there). Dev: the installed node_modules/cheaper.
function cliDir() {
  const packaged = path.join(process.resourcesPath || '', 'cli');
  if (fs.existsSync(path.join(packaged, 'bin', 'cheaper.js'))) return packaged;
  try { return path.dirname(require.resolve('cheaper/package.json')); }
  catch { return path.join(__dirname, 'node_modules', 'cheaper'); }
}
const CLI = cliDir();

function gatewayDir() {
  const packaged = path.join(CLI, 'assets', 'gateway');
  if (fs.existsSync(path.join(packaged, 'app', 'app.py'))) return packaged;
  return path.join(os.homedir(), '.cheaper', 'gateway');
}

function py() {
  for (const cand of ['python3', 'python']) {
    try { if (spawnSync(cand, ['--version']).status === 0) return cand; } catch { /* keep looking */ }
  }
  return 'python3';
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// Run the bundled CLI out-of-process using Electron-as-Node, so a slow install
// (which may shell out to `claude`/`pip`) never freezes the UI thread.
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(CLI, 'bin', 'cheaper.js'), ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out: stripAnsi(out) }));
    child.on('error', (e) => resolve({ code: 1, out: String(e && e.message || e) }));
  });
}

// Read-only status is cheap and safe to require in-process.
function readStatus() {
  try {
    delete require.cache[require.resolve(path.join(CLI, 'src', 'install.js'))];
    const s = require(path.join(CLI, 'src', 'install.js')).status();
    return { ...s, cli: fs.existsSync(require(path.join(CLI, 'src', 'clilink.js')).launcherPath()), gatewayRunning: !!gateway };
  } catch (e) {
    return { error: String(e && e.message || e), gatewayRunning: !!gateway };
  }
}

function notifyChanged() { if (win && !win.isDestroyed()) win.webContents.send('cheaper:changed'); refreshMenu(); }

// --- gateway ---------------------------------------------------------------

let starting = null; // the pip child while preparing (so a first-run download can't freeze the UI)
function startGateway() {
  if (gateway || starting) return;
  const dir = gatewayDir();
  const python = py();
  // Install deps OFF the main thread — a first-run pip download must never block
  // the UI/IPC/tray. When it finishes, spawn uvicorn.
  const pip = starting = spawn(python, ['-m', 'pip', 'install', '-r',
    path.join(dir, 'requirements.txt'), '--quiet', '--break-system-packages'], { stdio: 'ignore' });
  pip.on('error', () => {}); // pip/python missing is non-fatal here; the uvicorn spawn reports it
  pip.on('close', () => {
    if (starting !== pip) return; // superseded or cancelled by stopGateway()
    starting = null;
    gateway = spawn(python, ['-m', 'uvicorn', '--app-dir', path.join(dir, 'app'),
      'app:app', '--port', PORT], { stdio: 'ignore' });
    // A missing python (ENOENT) emits an async 'error'; without this listener Node
    // would rethrow it as an uncaughtException and crash the whole app.
    gateway.on('error', () => { gateway = null; notifyChanged(); });
    gateway.on('exit', () => { gateway = null; notifyChanged(); });
    notifyChanged();
  });
  notifyChanged();
}
function stopGateway() {
  if (starting) { try { starting.kill(); } catch { /* already gone */ } starting = null; }
  if (gateway) { gateway.kill(); gateway = null; }
  notifyChanged();
}

// Poll http://localhost:<PORT>/healthz until it answers ok, or give up after
// timeoutMs. Used to gate the window's loadURL(dashboard) so we never race
// uvicorn's startup (which itself waits behind the first-run pip install).
function waitForGateway(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get({ host: 'localhost', port: PORT, path: '/healthz', timeout: 2000 }, (res) => {
        res.resume(); // drain
        if (res.statusCode && res.statusCode < 500) { resolve(true); return; }
        retry();
      });
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() >= deadline) { resolve(false); return; }
      setTimeout(attempt, 400);
    };
    attempt();
  });
}

// --- token-gated URLs --------------------------------------------------------

// The gateway mints a 64-hex-char secret at ~/.cheaper/dash.token (mode 0600) and
// requires it on every /dashboard, /metrics, /peek, /logs, /report, and /api/**
// route (as ?token=... or the x-cheaper-token header). /healthz needs none.
// Read fresh every call: the token may be minted by the gateway AFTER we've
// already launched it (first-run pip install can outlast our own startup).
function dashToken() {
  try { return fs.readFileSync(path.join(os.homedir(), '.cheaper', 'dash.token'), 'utf8').trim(); }
  catch { return ''; }
}
function dashUrl(tab) {
  const t = dashToken();
  return `http://localhost:${PORT}/dashboard` + (t ? `?token=${encodeURIComponent(t)}` : '') + (tab ? `#${tab}` : '');
}
// Same token-append rule for the other gated routes (/report, /metrics, /logs,
// /peek, /api/**). /healthz is the only route that must stay unauthenticated.
function tokenUrl(routePath) {
  const t = dashToken();
  return `http://localhost:${PORT}${routePath}` + (t ? `?token=${encodeURIComponent(t)}` : '');
}

// --- window ----------------------------------------------------------------

const SPLASH_HTML = `data:text/html,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:#0b0b0d;color:#ececf0;
font:14px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
.dot{width:8px;height:8px;border-radius:50%;background:#ff8a34;display:inline-block;margin-right:8px;
animation:pulse 1.2s ease-in-out infinite}@keyframes pulse{0%,100%{opacity:.3}50%{opacity:1}}</style>
</head><body><div><span class="dot"></span>Starting Cheaper…</div></body></html>`)}`;

function errorPageHtml(msg) {
  return `data:text/html,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:#0b0b0d;color:#ececf0;
font:14px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
.card{text-align:center;max-width:320px}.mut{color:#8a8a94;font-size:12px;margin-top:6px}
button{margin-top:14px;border:1px solid #26262c;background:#1c1c22;color:#ececf0;border-radius:9px;
padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer}
</style></head><body><div class="card"><div>Cheaper couldn't reach the gateway</div>
<div class="mut">${msg}</div><button onclick="location.href='cheaper-retry://retry'">Retry</button></div></body></html>`)}`;
}

// Load the dashboard once the gateway answers healthy; fall back to an inline
// error page (with a retry link) if it never comes up in time.
async function loadDashboard() {
  dashboardReady = false;
  const ok = await waitForGateway();
  if (!win || win.isDestroyed()) return;
  if (ok) {
    const tab = pendingDeepLink;
    pendingDeepLink = null;
    win.loadURL(dashUrl(tab));
    dashboardReady = true;
    // A deep link that arrived while we were mid-load (waitForGateway can take
    // several seconds on a cold gateway) is already baked into the URL above via
    // the hash, so no separate executeJavaScript replay is needed here.
  } else {
    win.loadURL(errorPageHtml('The routing gateway did not respond in time.'));
  }
}

function showWindow() {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 940, height: 760, resizable: true, title: 'Cheaper',
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.js') },
  });
  // External links in the dashboard (GitHub, Sponsor, the /love page) must open in
  // the user's real browser, not a bare Electron window. Deny the in-app open and
  // hand http(s) URLs to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Splash first so the window is never blank while the gateway (and, on first
  // run, its pip install) comes up.
  win.loadURL(SPLASH_HTML);
  // The error page's Retry button "navigates" to a fake scheme; intercept it
  // (there's no handler registered for it, so the real navigation must never
  // proceed) and re-run the health-gated load instead.
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('cheaper-retry://')) { e.preventDefault(); loadDashboard(); }
  });
  loadDashboard();
  win.on('closed', () => { win = null; dashboardReady = false; });
}

function refreshMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: gateway ? 'Gateway: running' : 'Gateway: stopped', enabled: false },
    { type: 'separator' },
    { label: 'Open Cheaper…', click: showWindow },
    { label: 'Install everything', click: () => doInstall() },
    { label: 'Uninstall everything…', click: () => doUninstall() },
    { type: 'separator' },
    { label: gateway ? 'Stop gateway' : 'Start gateway', click: () => (gateway ? stopGateway() : startGateway()) },
    { label: 'Open dashboard in browser', click: () => shell.openExternal(dashUrl()) },
    // Dogfood the same deep-link path a `cheaper://logs` / `cheaper://reports`
    // click would take, so the routing/allowlist/token logic only exists once.
    { label: 'View logs…', click: () => handleDeepLink('cheaper://logs') },
    { label: 'View reports…', click: () => handleDeepLink('cheaper://reports') },
    { label: 'Save savings report as PDF…', enabled: !!gateway, click: () => savePdfReport() },
    { type: 'separator' },
    { label: 'Quit Cheaper', click: () => app.quit() },
  ]));
}

// --- actions (shared by tray + renderer) -----------------------------------

// Save the gateway's /report page as a PDF, using Electron's own printToPDF.
//
// No PDF library and no headless-browser dependency: Chromium is already here, and
// pulling in reportlab (Pillow wheels) or Puppeteer (a second signed browser binary)
// would land a native/binary dependency inside a hardened-runtime, notarised,
// cross-built app — the same packaging failure class that ruled out better-sqlite3.
//
// /report embeds its data server-side rather than fetching it, so there is nothing to
// race: whatever printToPDF captures is the complete document. We still wait for
// did-finish-load before printing, because capturing a page that has not finished
// laying out yields a blank or half-drawn PDF.
async function savePdfReport() {
  if (!gateway) {
    dialog.showMessageBox({
      type: 'info', message: 'Start the gateway first',
      detail: 'The report is rendered by the local gateway, which is not running.',
    });
    return { ok: false, reason: 'gateway-stopped' };
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Save savings report',
    defaultPath: `cheaper-savings-${stamp}.pdf`,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, reason: 'canceled' };

  // An offscreen window leaks if anything below throws, so it is destroyed in finally.
  let w = null;
  try {
    w = new BrowserWindow({
      show: false,
      webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true },
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('report did not load in time')), 20000);
      w.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
      w.webContents.once('did-fail-load', (_e, code, desc) => {
        clearTimeout(timer); reject(new Error(`report failed to load: ${desc} (${code})`));
      });
      w.loadURL(tokenUrl('/report'));
    });

    const pdf = await w.webContents.printToPDF({
      pageSize: 'Letter',
      printBackground: true,          // the KPI panels and rules are backgrounds
      margins: { marginType: 'default' },
      // A multi-page audit document without page numbers is not something anyone can
      // cite, so the running header/footer stays on.
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="font-size:8px;width:100%;padding:0 12mm;color:#666;'
        + 'display:flex;justify-content:space-between">'
        + '<span>Cheaper — model-routing savings report</span>'
        + '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>'
        + '</div>',
    });
    fs.writeFileSync(filePath, pdf);
    shell.showItemInFolder(filePath);
    return { ok: true, path: filePath };
  } catch (e) {
    dialog.showMessageBox({ type: 'error', message: 'Could not save the report', detail: String(e && e.message || e) });
    return { ok: false, reason: String(e && e.message || e) };
  } finally {
    if (w && !w.isDestroyed()) w.destroy();
  }
}

async function doInstall() {
  const r = await runCli(['install', 'cli', 'plugin', 'gateway']);
  notifyChanged();
  return r;
}
async function doUninstall() {
  const r = await runCli(['uninstall']);
  notifyChanged();
  return r;
}

// --- IPC -------------------------------------------------------------------

ipcMain.handle('cheaper:status', () => readStatus());
ipcMain.handle('cheaper:install-all', () => doInstall());
ipcMain.handle('cheaper:uninstall-all', () => doUninstall());
ipcMain.handle('cheaper:gateway-start', () => { startGateway(); return true; });
ipcMain.handle('cheaper:gateway-stop', () => { stopGateway(); return true; });
ipcMain.handle('cheaper:port', () => PORT);
// Read fresh on every call (see dashToken() above) — the local renderer polls
// /metrics itself over fetch() and needs the current token for the
// x-cheaper-token header, since /metrics is one of the gated routes.
ipcMain.handle('cheaper:token', () => dashToken());
ipcMain.handle('cheaper:save-pdf', () => savePdfReport());

// Savings peek: the self-contained peek engine ships inside the bundled CLI, so
// it runs in-process here (read-only, fast) and returns the same report the
// `cheaper peek` command prints.
ipcMain.handle('peek:scan', (_e, opts) => {
  try {
    const dir = path.join(CLI, 'src', 'peek');
    delete require.cache[require.resolve(path.join(dir, 'scan.js'))];
    return require(dir).scan(opts || {});
  } catch (e) { return { error: String((e && e.message) || e), harnesses: [], totals: {} }; }
});
ipcMain.handle('open:external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
});

// --- lifecycle -------------------------------------------------------------

// Refresh ~/.cheaper/peek.json so the gateway-served /dashboard (which fetches
// /peek server-side) has current savings data. The remotely-loaded dashboard
// page can't reach the preload bridge's peek:scan IPC, so the MAIN process
// runs the same in-process scan the IPC handler above uses (same CLI-path
// resolution: path.join(CLI, 'src', 'peek'), where CLI = cliDir()) and writes
// the result to disk for the gateway to read.
function refreshPeek() {
  try {
    const dir = path.join(CLI, 'src', 'peek');
    delete require.cache[require.resolve(path.join(dir, 'scan.js'))];
    const report = require(dir).scan({});
    const outDir = path.join(os.homedir(), '.cheaper');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'peek.json'), JSON.stringify(report));
  } catch { /* never let a peek failure crash or interrupt the app */ }
}

app.whenReady().then(() => {
  fixPath();
  // Register as the cheaper:// handler. On Windows, when running unpackaged
  // (`electron .` in dev), Electron itself is the "exe" the OS would launch, so
  // it needs the script path re-added as an explicit arg or the OS reopens plain
  // electron.exe with no way to find main.js; a packaged build doesn't need that.
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('cheaper', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('cheaper');
  }
  const iconPath = path.join(__dirname, 'assets', 'trayTemplate.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Cheaper — adaptive model routing');
  tray.on('click', showWindow);
  refreshMenu();
  startGateway();
  showWindow();
  if (coldStartLink) handleDeepLink(coldStartLink);
  refreshPeek();
  setInterval(refreshPeek, 180000);
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
});

app.on('window-all-closed', (e) => e.preventDefault()); // stay in the menu bar/tray
// Stop the gateway on EVERY quit path (Cmd+Q / app menu / OS shutdown), not just the
// tray item, so uvicorn isn't orphaned holding the port.
app.on('before-quit', () => stopGateway());
