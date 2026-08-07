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
  const ok = await waitForGateway();
  if (!win || win.isDestroyed()) return;
  if (ok) {
    win.loadURL(`http://localhost:${PORT}/dashboard`);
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
  win.on('closed', () => (win = null));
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
    { label: 'Open dashboard in browser', click: () => shell.openExternal(`http://localhost:${PORT}/dashboard`) },
    { type: 'separator' },
    { label: 'Quit Cheaper', click: () => app.quit() },
  ]));
}

// --- actions (shared by tray + renderer) -----------------------------------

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
  const iconPath = path.join(__dirname, 'assets', 'trayTemplate.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Cheaper — adaptive model routing');
  tray.on('click', showWindow);
  refreshMenu();
  startGateway();
  showWindow();
  refreshPeek();
  setInterval(refreshPeek, 180000);
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
});

app.on('window-all-closed', (e) => e.preventDefault()); // stay in the menu bar/tray
// Stop the gateway on EVERY quit path (Cmd+Q / app menu / OS shutdown), not just the
// tray item, so uvicorn isn't orphaned holding the port.
app.on('before-quit', () => stopGateway());
