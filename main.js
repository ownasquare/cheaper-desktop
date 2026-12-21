'use strict';
// Cheaper menu-bar app. One-click install/uninstall of adaptive model routing
// (skill + agents + hook + plugin + gateway + `cheaper` CLI) and a live monitor.
// Cross-platform (macOS menu bar / Windows & Linux tray). Build signed installers
// with `npm run dist` on each OS.
const { app, Tray, Menu, BrowserWindow, nativeImage, shell, ipcMain, dialog, Notification } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
// electron-updater reads the `app-update.yml` electron-builder embeds in the
// packaged app FROM package.json's build.publish config at build time. In dev
// (npm start / electron .) there is no packaged resources dir and no
// app-update.yml, so every autoUpdater call below is gated on app.isPackaged.
const { autoUpdater } = require('electron-updater');
// Account session + subscription client (keytar-backed; see src/account.js).
const account = require('./src/account');
// Savings-analytics view-models (Workstream 7): fetch /analytics/v1, validate, cache.
const analytics = require('./src/analytics');

const PORT = process.env.CHEAPER_PORT || '8787';
let tray = null;
let win = null;
let gateway = null;
// PID of a gateway process this launch found ALREADY bound to PORT and adopted
// instead of spawning a second one on top of it. This happens when a prior run
// was killed hard enough (crash/SIGKILL/force-quit) that its 'before-quit'
// handler never fired, so uvicorn outlived the app that started it. We have no
// ChildProcess object for an adopted process -- only its PID -- so it needs its
// own bookkeeping distinct from `gateway` (see PID_FILE below).
let adoptedPid = null;
let adoptedWatchdog = null;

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
const DEEP_LINK_TABS = ['dashboard', 'reports', 'logs', 'monitor', 'account'];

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
    return { ...s, cli: fs.existsSync(require(path.join(CLI, 'src', 'clilink.js')).launcherPath()), gatewayRunning: isGatewayUp() };
  } catch (e) {
    return { error: String(e && e.message || e), gatewayRunning: isGatewayUp() };
  }
}

function notifyChanged() { if (win && !win.isDestroyed()) win.webContents.send('cheaper:changed'); refreshMenu(); }

// --- gateway ---------------------------------------------------------------

// Where we record the PID of a gateway WE spawned, so the NEXT launch (after a
// crash/SIGKILL/force-quit that skipped 'before-quit') can tell "orphaned copy
// of our own gateway, still healthy, adopt it" apart from "nothing there,
// spawn fresh" apart from "something unrelated squatting on the port, don't
// touch it". Kept next to dash.token, in the same directory the gateway itself
// already owns.
const PID_FILE = path.join(os.homedir(), '.cheaper', 'desktop-gateway.pid');

function writePidFile(pid) {
  try { fs.mkdirSync(path.dirname(PID_FILE), { recursive: true }); fs.writeFileSync(PID_FILE, String(pid)); }
  catch { /* best effort -- worst case the next launch re-spawns instead of adopting */ }
}
function clearPidFile() { try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ } }
function readPidFile() {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}
// signal 0 sends nothing; it only probes whether the PID exists and is ours to
// signal, which is exactly "is this still alive" without side effects.
function isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function isGatewayUp() { return !!gateway || !!adoptedPid; }

// Poll the adopted (not-our-child) process for as long as it's adopted, so a
// gateway that dies on its own (killed externally, crashes) is noticed instead
// of the tray showing "running" forever against a PID that no longer exists.
function watchAdopted() {
  if (adoptedWatchdog) return;
  adoptedWatchdog = setInterval(() => {
    if (adoptedPid && !isPidAlive(adoptedPid)) {
      adoptedPid = null; clearPidFile(); notifyChanged();
    }
    if (!adoptedPid) { clearInterval(adoptedWatchdog); adoptedWatchdog = null; }
  }, 5000);
}

// Same identity contract the gateway's own /healthz documents (see
// cheaper-app/cli/assets/gateway/app/app.py): {ok:true, mode, upstream, models,
// code_sha, auth_required, token_private}. Checked here so "something answered
// 200 on /healthz" (any process bound to PORT, including an unrelated app that
// squatted on it before we started) can't be mistaken for "the Cheaper gateway
// answered its /healthz". A port squat won't produce this exact shape.
function isOurGateway(rawBody) {
  let j;
  try { j = JSON.parse(rawBody); } catch { return false; }
  return !!j && j.ok === true
    && typeof j.mode === 'string'
    && typeof j.auth_required === 'boolean'
    && typeof j.token_private === 'boolean'
    && typeof j.code_sha === 'string' && j.code_sha.length > 0;
}

// One-shot GET /healthz, resolved true only if it both answers and passes
// isOurGateway(). Shared by waitForGateway() (startup gate) and the orphan
// adoption check in startGateway() below.
function probeOwnGateway(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: 'localhost', port: PORT, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve(!!res.statusCode && res.statusCode < 500 && isOurGateway(body)));
      res.on('error', () => resolve(false));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

let starting = null; // the pip child while preparing (so a first-run download can't freeze the UI)
let adopting = null;  // in-flight orphan-adoption probe, so overlapping calls don't double-spawn
function startGateway() {
  if (gateway || starting || adoptedPid || adopting) return;
  const priorPid = readPidFile();
  if (priorPid && isPidAlive(priorPid)) {
    // A PID file survives our own crash; the process it names might still be
    // OUR gateway (adopt it -- do not spawn a second one on the same port), or
    // it might be a stale PID number reused by an unrelated process since (do
    // not adopt that; fall through to a normal spawn, which will itself fail
    // loudly if the port is genuinely held by someone else).
    adopting = probeOwnGateway().then((isOurs) => {
      adopting = null;
      if (isOurs) {
        adoptedPid = priorPid;
        watchAdopted();
        notifyChanged();
      } else {
        clearPidFile();
        spawnGatewayProcess();
      }
    });
    return;
  }
  spawnGatewayProcess();
}
function spawnGatewayProcess() {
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
    writePidFile(gateway.pid);
    // A missing python (ENOENT) emits an async 'error'; without this listener Node
    // would rethrow it as an uncaughtException and crash the whole app.
    gateway.on('error', () => { gateway = null; clearPidFile(); notifyChanged(); });
    gateway.on('exit', () => { gateway = null; clearPidFile(); notifyChanged(); });
    notifyChanged();
  });
  notifyChanged();
}
function stopGateway() {
  if (starting) { try { starting.kill(); } catch { /* already gone */ } starting = null; }
  if (gateway) { gateway.kill(); gateway = null; }
  else if (adoptedPid) {
    // Not our ChildProcess -- there's nothing to call .kill() on -- so signal
    // the PID directly. process.kill() maps this to TerminateProcess on
    // Windows, matching what ChildProcess#kill() does there too.
    try { process.kill(adoptedPid, 'SIGTERM'); } catch { /* already gone */ }
    adoptedPid = null;
  }
  clearPidFile();
  notifyChanged();
}

// Poll http://localhost:<PORT>/healthz until it answers ok AND passes
// isOurGateway() (see above), or give up after timeoutMs. Used to gate the
// window's loadURL(dashboard) so we never race uvicorn's startup (which itself
// waits behind the first-run pip install) -- and so a PORT SQUAT (another
// local process that happened to bind PORT before we started) can't be
// mistaken for a healthy gateway just because it answers 200 on some route.
function waitForGateway(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = async () => {
      if (await probeOwnGateway(2000)) { resolve(true); return; }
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
// By default the token travels as the x-cheaper-token HEADER (via
// loadURLWithToken() below), never in the URL: a URL-embedded token lands in
// Electron's own navigation state and, if it ever reached a real browser,
// history/logs. Pass forExternal:true only for a URL that is about to be
// handed to shell.openExternal() — the OS browser has no way to receive a
// custom header, so that ONE path still needs the token in the query string.
// (dash.token itself never rotates; a proper fix for the external-browser case
// is a short-lived, single-use handoff token minted by the gateway itself —
// see the comment at the 'Open dashboard in browser' menu item. That requires
// a gateway-side endpoint and the gateway lives in cheaper-app, out of scope
// for this repo.)
function dashUrl(tab, { forExternal = false } = {}) {
  const t = forExternal ? dashToken() : '';
  return `http://localhost:${PORT}/dashboard` + (t ? `?token=${encodeURIComponent(t)}` : '') + (tab ? `#${tab}` : '');
}
// Same rule for the other gated routes (/report, /metrics, /logs, /peek,
// /api/**). /healthz is the only route that must stay unauthenticated.
function tokenUrl(routePath, { forExternal = false } = {}) {
  const t = forExternal ? dashToken() : '';
  return `http://localhost:${PORT}${routePath}` + (t ? `?token=${encodeURIComponent(t)}` : '');
}
// Electron's loadURL() accepts extraHeaders as a "Key: value\n"-separated
// string. Read fresh every call — same reason as dashToken() above: the
// gateway may mint the token AFTER we've already launched it.
function tokenHeaders() {
  const t = dashToken();
  return t ? `x-cheaper-token: ${t}\n` : '';
}
// win.loadURL(dashUrl(...)) / w.loadURL(tokenUrl(...)) both need this same
// header attached; named so the pairing (URL without a token + header with
// one) can't drift apart at a call site.
function loadURLWithToken(webContents, url) {
  return webContents.loadURL(url, { extraHeaders: tokenHeaders() });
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
    loadURLWithToken(win.webContents, dashUrl(tab));
    dashboardReady = true;
    // A deep link that arrived while we were mid-load (waitForGateway can take
    // several seconds on a cold gateway) is already baked into the URL above via
    // the hash, so no separate executeJavaScript replay is needed here.
  } else {
    win.loadURL(errorPageHtml('The routing gateway did not respond in time.'));
  }
}

// Every page this window is ever DELIBERATELY navigated to by main.js, checked
// by exact string. Kept as a Set (not a prefix rule) for the two generated
// data: pages, precisely so a compromised/XSS'd dashboard page cannot pivot
// this window to an ARBITRARY attacker-chosen data: URL just by guessing a
// prefix -- it would have to reproduce one of these exact, main-process-only
// strings, which it cannot influence. http://localhost:<PORT>/ is allowed by
// prefix because the dashboard's own in-app links (tabs, hash routing) and
// its own <a> targets legitimately stay same-origin.
const TRUSTED_LOCAL_ORIGIN = `http://localhost:${PORT}/`;
function isAllowedNavigation(url) {
  if (url.startsWith(TRUSTED_LOCAL_ORIGIN)) return true;
  return trustedDataPages.has(url);
}
const trustedDataPages = new Set([SPLASH_HTML]);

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
  // NAVIGATION GUARD: preload.js unconditionally exposes the `cheaper` bridge
  // (status/installAll/uninstallAll/peek/token/...) to whatever this window
  // has loaded, with no per-origin check of its own. Without this guard,
  // ANY top-level navigation away from our own content -- a link, a redirect,
  // window.location set by injected/compromised page script -- would carry
  // that bridge along to the new, untrusted origin. will-navigate covers
  // content-initiated navigation (including the Retry button's fake-scheme
  // "navigation", handled first below); will-redirect covers a same-origin
  // response that 30x's us somewhere else. Only http://localhost:<PORT>/* and
  // our own two generated data: pages are allowed through.
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('cheaper-retry://')) { e.preventDefault(); loadDashboard(); return; }
    if (!isAllowedNavigation(url)) e.preventDefault();
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (!isAllowedNavigation(url)) e.preventDefault();
  });
  // Splash first so the window is never blank while the gateway (and, on first
  // run, its pip install) comes up.
  win.loadURL(SPLASH_HTML);
  loadDashboard();
  win.on('closed', () => { win = null; dashboardReady = false; });
}

// --- auto-update -------------------------------------------------------------
//
// package.json's build.publish (github: ownasquare/cheaper-desktop) makes
// electron-builder embed an app-update.yml resource electron-updater reads at
// runtime; CI must also upload the sibling latest.yml / latest-mac.yml /
// latest-linux.yml electron-builder generates next to each installer, or this
// side has nothing to compare its version against (see .github/workflows/release.yml).
let updateState = { status: app.isPackaged ? 'idle' : 'dev-build' };
function setUpdateState(status, extra) { updateState = { status, ...(extra || {}) }; refreshMenu(); }

function initAutoUpdater() {
  if (!app.isPackaged) return; // no app-update.yml outside a real build; checkForUpdates() would just throw
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpdateState('checking'));
  autoUpdater.on('update-available', (info) => setUpdateState('available', { version: info.version }));
  autoUpdater.on('update-not-available', () => setUpdateState('not-available'));
  autoUpdater.on('error', (err) => setUpdateState('error', { message: String(err && err.message || err) }));
  autoUpdater.on('download-progress', (p) => setUpdateState('downloading', { percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => setUpdateState('downloaded', { version: info.version }));
  checkForUpdates();
}
function checkForUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.checkForUpdates().catch((e) => setUpdateState('error', { message: String(e && e.message || e) }));
}

// One menu row reflecting updateState; null (and omitted entirely) on a dev
// build, where there is nothing to check against.
function updateMenuItem() {
  switch (updateState.status) {
    case 'dev-build': return null;
    case 'checking': return { label: 'Checking for updates…', enabled: false };
    case 'available': return { label: `Update ${updateState.version} available — downloading…`, enabled: false };
    case 'downloading': return { label: `Downloading update… ${updateState.percent || 0}%`, enabled: false };
    case 'downloaded': return { label: `Restart to install ${updateState.version}…`, click: () => autoUpdater.quitAndInstall() };
    case 'error': return { label: 'Update check failed — retry', click: checkForUpdates };
    default: return { label: 'Check for updates…', click: checkForUpdates };
  }
}

function refreshMenu() {
  if (!tray) return;
  const up = isGatewayUp();
  const updateItem = updateMenuItem();
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(account.enabled() ? [...accountMenuItems(), { type: 'separator' }] : []),
    { label: up ? 'Gateway: running' : 'Gateway: stopped', enabled: false },
    { type: 'separator' },
    { label: 'Open Cheaper…', click: showWindow },
    { label: 'Install everything', click: () => doInstall() },
    { label: 'Uninstall everything…', click: () => doUninstall() },
    { type: 'separator' },
    { label: up ? 'Stop gateway' : 'Start gateway', click: () => (up ? stopGateway() : startGateway()) },
    // shell.openExternal hands the URL (unavoidably including the token — see
    // dashUrl()'s `forExternal` note) to the OS browser, which cannot receive a
    // custom header, so this is the one navigation that still puts the token in
    // a URL rather than the x-cheaper-token header.
    { label: 'Open dashboard in browser', click: () => shell.openExternal(dashUrl(undefined, { forExternal: true })) },
    // Dogfood the same deep-link path a `cheaper://logs` / `cheaper://reports`
    // click would take, so the routing/allowlist/token logic only exists once.
    { label: 'View logs…', click: () => handleDeepLink('cheaper://logs') },
    { label: 'View reports…', click: () => handleDeepLink('cheaper://reports') },
    { label: 'Save savings report as PDF…', enabled: up, click: () => savePdfReport() },
    { type: 'separator' },
    ...(updateItem ? [updateItem, { type: 'separator' }] : []),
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
  if (!isGatewayUp()) {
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
      loadURLWithToken(w.webContents, tokenUrl('/report'));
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

// --- account / subscription -------------------------------------------------
//
// The keychain-backed session and every network call live in src/account.js. This
// block is only the main-process glue: the in-memory copy of the session, the tray
// rows, the sign-in and upgrade polls, and the IPC handlers below. The renderer
// only ever receives accountView() -- never a token.
let acctSession = null;         // full session (tokens included); main process ONLY
let acctInfo = { subscription: null, celebrateUntil: 0, upgradePollTimedOut: false, signInPending: null };
let upgradePoll = null;         // { timer, deadline }
let signInPoll = null;
let acctRevalidate = null;

function accountView() {
  const v = account.publicView(acctSession);
  return {
    enabled: account.enabled(),
    signedIn: !!v,
    ...(v || {}),
    tier: v ? v.tier : 'free',
    persisted: account.isPersisted(),
    celebrateUntil: acctInfo.celebrateUntil,
    upgradePollTimedOut: acctInfo.upgradePollTimedOut,
    signInPending: acctInfo.signInPending,
    subscription: acctInfo.subscription,
  };
}

function setSession(s) { acctSession = s || null; if (!s) acctInfo.subscription = null; notifyChanged(); }

const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

// Tray rows. Signed out: one way in. Signed in: who, which plan, and -- on the free
// plan only -- the upgrade. Free gets "Upgrade to Saver"; paid tiers manage on the web.
function accountMenuItems() {
  if (!acctSession) {
    return [
      { label: acctInfo.signInPending ? 'Waiting for sign-in in your browser…' : 'Sign in…', enabled: !acctInfo.signInPending, click: () => beginSignIn() },
    ];
  }
  const tier = acctSession.tier;
  const items = [
    { label: acctSession.email, enabled: false },
    { label: tier === 'free' ? 'Plan: Free' : `Plan: ${cap(tier)}`, enabled: false },
  ];
  if (tier === 'free') items.push({ label: 'Upgrade to Saver', click: () => beginUpgrade() });
  // The account surface is the Account tab of the gateway dashboard this window already
  // loads (cheaper-app dashboard.html). Plan changes themselves happen on the Own a Square
  // web page, reached from that tab's "Manage plan" button via account('manage').
  items.push({ label: 'Account…', click: () => handleDeepLink('cheaper://account') });
  items.push({ label: 'Sign out', click: () => signOut() });
  return items;
}

function openExternalHttps(url) {
  // account.js already restricts what it builds; this is the last gate before the OS.
  if (typeof url === 'string' && (/^https:\/\//.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(url))) shell.openExternal(url);
}

async function signOut() {
  stopPolls();
  await account.clearSession();
  acctInfo = { subscription: null, celebrateUntil: 0, upgradePollTimedOut: false, signInPending: null };
  setSession(null);
}

function stopPolls() {
  if (upgradePoll) { clearInterval(upgradePoll.timer); upgradePoll = null; }
  if (signInPoll) { clearInterval(signInPoll); signInPoll = null; }
  acctInfo.signInPending = null;
}

function notify(title, body) {
  try { if (Notification.isSupported()) new Notification({ title, body }).show(); } catch { /* cosmetic */ }
}

function beginManage() {
  if (!account.enabled()) return { ok: false, reason: 'disabled' };
  try { openExternalHttps(account.buildManageUrl()); return { ok: true }; }
  catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
}

// Device-code sign-in: open the verification page, poll until approved/denied/expired.
async function beginSignIn() {
  if (!account.enabled()) return { ok: false, reason: 'disabled' };
  if (signInPoll || acctInfo.signInPending) return { ok: false, reason: 'in-progress' };
  const d = await account.startDeviceSignIn();
  if (d.error) {
    dialog.showMessageBox({ type: 'info', message: 'Could not start sign-in', detail: 'Cheaper could not reach the account service (' + d.error + '). Try again in a moment.' });
    return { ok: false, reason: d.error };
  }
  acctInfo.signInPending = { userCode: d.userCode || null };
  notifyChanged();
  openExternalHttps(d.verificationUrl);
  const deadline = Date.now() + d.expiresIn * 1000;
  let busy = false;
  signInPoll = setInterval(async () => {
    if (busy) return; busy = true;
    try {
      const r = await account.pollDeviceSignIn(d.deviceCode);
      if (r.status === 'approved') { stopPolls(); setSession(r.session); refreshSubscription(); return; }
      if (r.status === 'denied' || Date.now() >= deadline) { stopPolls(); notifyChanged(); }
    } finally { busy = false; }
  }, d.interval * 1000);
  return { ok: true };
}

async function refreshSubscription() {
  const r = await account.fetchSubscription();
  if (r.error === 'unauthorized') {
    const rr = await account.refreshSession(acctSession);
    if (rr.cleared) { setSession(null); return r; }
    if (rr.session) acctSession = rr.session;
    return r;
  }
  if (r.subscription && acctSession) {
    acctInfo.subscription = r.subscription;
    if (r.subscription.tier !== acctSession.tier) {
      const next = { ...acctSession, tier: r.subscription.tier };
      await account.saveSession(next);
      acctSession = next;
    }
    notifyChanged();
  }
  return r;
}

// Upgrade: open the Own a Square checkout in the OS browser (no card data ever
// renders in Electron), then poll the subscription read-only every 5s for up to 2
// minutes. We cannot observe the external browser closing, so polling starts on click.
function beginUpgrade() {
  if (!account.enabled()) return { ok: false, reason: 'disabled' };
  if (!acctSession) return { ok: false, reason: 'signed-out' };
  let url;
  try { url = account.buildCheckoutUrl(acctSession.accountId, 'saver'); }
  catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  openExternalHttps(url);
  startUpgradePoll();
  return { ok: true };
}

function startUpgradePoll() {
  if (upgradePoll) { clearInterval(upgradePoll.timer); upgradePoll = null; }
  acctInfo.upgradePollTimedOut = false;
  const startTier = acctSession ? acctSession.tier : 'free';
  const deadline = Date.now() + 120000;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return; busy = true;
    try {
      const r = await refreshSubscription();
      if (!acctSession) { stopPolls(); return; }
      if (r && r.subscription && r.subscription.tier !== startTier && r.subscription.tier !== 'free') {
        clearInterval(timer); upgradePoll = null;
        acctInfo.celebrateUntil = Date.now() + 10000;
        notify('Cheaper ' + cap(acctSession.tier) + ' is active', 'Your plan was upgraded.');
        notifyChanged();
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(timer); upgradePoll = null;
        acctInfo.upgradePollTimedOut = true;
        notifyChanged();
      }
    } finally { busy = false; }
  }, 5000);
  upgradePoll = { timer, deadline };
}

// App launch: restore the keychain session; refresh it if it expired; then
// re-validate every 24h. A definitive rejection logs the user out (account.js clears
// the keychain entry); a transient failure keeps the stored login.
async function initAccount() {
  if (!account.enabled()) return; // dormant: no keychain access, no timers, no network
  try {
    const s = await account.freshSession();
    if (s) { acctSession = s; notifyChanged(); refreshSubscription(); }
  } catch { /* a keychain problem must never stop the app starting */ }
  acctRevalidate = setInterval(async () => {
    try {
      const r = await account.refreshSession(acctSession);
      if (r.cleared) setSession(null);
      else if (r.session) { acctSession = r.session; refreshSubscription(); }
    } catch { /* retry in 24h */ }
  }, 24 * 60 * 60 * 1000);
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

// Account IPC. Every handler returns accountView() or a plain result object; the
// renderer never receives a token, and an unknown action does nothing.
ipcMain.handle('account:load', () => accountView());
ipcMain.handle('account:refresh', async () => {
  if (!acctSession) return accountView();
  const r = await account.refreshSession(acctSession);
  if (r.cleared) setSession(null); else if (r.session) { acctSession = r.session; notifyChanged(); }
  return accountView();
});
ipcMain.handle('account:clear', async () => { await signOut(); return accountView(); });
ipcMain.handle('account:signin', () => beginSignIn());
ipcMain.handle('account:subscription', async (_e, opts) => {
  const o = opts || {};
  if (o.refresh && acctSession) await refreshSubscription();
  const sub = acctInfo.subscription;
  const comparison = o.peek
    ? account.computeComparison({
        totals: o.peek.totals, sinceDays: o.peek.sinceDays,
        tier: acctSession ? acctSession.tier : 'free', feeOverride: sub ? sub.priceMonthly : null,
      })
    : null;
  return { account: accountView(), subscription: sub, comparison };
});
ipcMain.handle('account:upgrade', () => beginUpgrade());
ipcMain.handle('account:manage', () => beginManage());

// Savings peek: the self-contained peek engine ships inside the bundled CLI, so
// it runs in-process here (read-only, fast) and returns the same report the
// `cheaper peek` command prints.
ipcMain.handle('peek:scan', (_e, opts) => {
  try {
    const dir = path.join(CLI, 'src', 'peek');
    delete require.cache[require.resolve(path.join(dir, 'scan.js'))];
    const report = require(dir).scan(opts || {});
    // Additive: the original report is untouched; `view` carries the mini-bar geometry.
    let view = null;
    try { view = analytics.peekView(report); } catch { /* the renderer falls back to the plain rows */ }
    return view ? { ...report, view } : report;
  } catch (e) { return { error: String((e && e.message) || e), harnesses: [], totals: {} }; }
});
ipcMain.handle('open:external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
});

// --- savings analytics (Workstream 7) ---------------------------------------
//
// One cached client for the gateway's /analytics/v1. The renderer polls every 3s; the
// first call waits for one (2.5s-limited) fetch and every later call is answered from
// the cached copy while a refresh runs in the background, so a slow or dead gateway can
// never stall the dashboard. The token travels as a header, never in the URL.
function gatewayGetJson(routePath, token) {
  return new Promise((resolve) => {
    const fail = () => resolve({ status: 0, body: null });
    const req = http.get({
      host: 'localhost', port: PORT, path: routePath, timeout: 2500,
      headers: token ? { 'x-cheaper-token': token } : {},
    }, (res) => {
      let body = '', size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > 1048576) { req.destroy(); fail(); return; } // a runaway response is a failure, not a parse
        body += d;
      });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* status alone still tells the story */ }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.on('timeout', () => { req.destroy(); fail(); });
  });
}
// Paid-only cards (tier readiness) ask this. The account/subscription layer owns the real
// answer; until it is present this is false, so nothing paid is ever unlocked by accident.
function isPaidTier() {
  try { return typeof accountView === 'function' && accountView().tier !== 'free'; } catch { return false; }
}
const analyticsClient = analytics.createClient({ get: gatewayGetJson, token: dashToken, paid: isPaidTier });
ipcMain.handle('analytics:get', async () => {
  try { return await analyticsClient.snapshot(); }
  catch (e) { return { state: 'gateway-down', message: 'Analytics are unavailable right now.', stale: false }; }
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
  initAccount();
  initAutoUpdater();
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
});

app.on('window-all-closed', (e) => e.preventDefault()); // stay in the menu bar/tray
// Stop the gateway on EVERY quit path (Cmd+Q / app menu / OS shutdown), not just the
// tray item, so uvicorn isn't orphaned holding the port.
app.on('before-quit', () => { stopPolls(); if (acctRevalidate) clearInterval(acctRevalidate); stopGateway(); });
