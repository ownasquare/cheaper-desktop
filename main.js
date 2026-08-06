'use strict';
// Cheaper menu-bar app. One-click install/uninstall of adaptive model routing
// (skill + agents + hook + plugin + gateway + `cheaper` CLI) and a live monitor.
// Cross-platform (macOS menu bar / Windows & Linux tray). Build signed installers
// with `npm run dist` on each OS.
const { app, Tray, Menu, BrowserWindow, nativeImage, shell, ipcMain, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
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
// installed `cheaperapp` package there). Dev: the installed node_modules/cheaperapp.
function cliDir() {
  const packaged = path.join(process.resourcesPath || '', 'cli');
  if (fs.existsSync(path.join(packaged, 'bin', 'cheaper.js'))) return packaged;
  try { return path.dirname(require.resolve('cheaperapp/package.json')); }
  catch { return path.join(__dirname, 'node_modules', 'cheaperapp'); }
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

// --- window ----------------------------------------------------------------

function showWindow() {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 480, height: 720, resizable: true, title: 'Cheaper',
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.js') },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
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

app.whenReady().then(() => {
  fixPath();
  const iconPath = path.join(__dirname, 'assets', 'trayTemplate.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Cheaper — adaptive model routing');
  tray.on('click', showWindow);
  refreshMenu();
  showWindow();
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
});

app.on('window-all-closed', (e) => e.preventDefault()); // stay in the menu bar/tray
// Stop the gateway on EVERY quit path (Cmd+Q / app menu / OS shutdown), not just the
// tray item, so uvicorn isn't orphaned holding the port.
app.on('before-quit', () => stopGateway());
