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
const net = require('net');
const { spawn, spawnSync } = require('child_process');
// electron-updater reads the `app-update.yml` electron-builder embeds in the
// packaged app FROM package.json's build.publish config at build time. In dev
// (npm start / electron .) there is no packaged resources dir and no
// app-update.yml, so every autoUpdater call below is gated on app.isPackaged.
const { autoUpdater } = require('electron-updater');
// No lasting install id on the update check (docs/privacy/2026-12-24-update-check-id.md).
const { anonymizeUpdater } = require('./src/updater-privacy');
// Savings-analytics view-models (Workstream 7): fetch /analytics/v1, validate, cache.
const analytics = require('./src/analytics');
// Feature toggles: the gateway's GET/PUT /api/v1/features, validated and cached in src/features.js.
const features = require('./src/features');
// Python dependency preparation for the gateway: probe first, plain pip second, the PEP 668 override last.
const { ensureDeps } = require('./src/gateway-deps');
// Brand registry shipped inside the bundled CLI: where the CLI is, the registry, and the splash and error pages built from it.
const brand = require('./src/brand');
const startError = require('./src/start-error');
// The desktop-started gateway's log file (opened 0600, append).
const gatewayLog = require('./src/gateway-log');
const peekDisk = require('./src/peek-disk');
const { fetchFigure, windowSize } = require('./src/tray-savings');
// A Cheaper gateway this app did not start (the CLI's login item) is adopted, not raced (readiness gap G25).
const { createExternalGateway } = require('./src/gateway-external');
// The peek scan runs in its own process, one at a time, with a deadline (readiness gap G36).
const { createPeekRefresher } = require('./src/peek-refresh');

// Port and login-item come from `cheaper desktop`: src/desktop-launch.js.
const { resolvePort, loginItemFromArgv } = require('./src/desktop-launch');
const PORT = resolvePort();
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

// --- optional account layer (src/account) -------------------------------------------------------
// Dormant unless a valid account base is configured (the packaged base is empty), and REMOVABLE: delete src/account/, the block
// between the ACCOUNT markers and the marked lines in preload.js, and the app behaves exactly as it did before. Every other
// reference to `account` in this file is null-safe. `accountView` is the seam isPaidTier() reads; it never carries `paid`.
let accountView;
let account = null;
// ACCOUNT-BEGIN guarded require
try {
  account = require('./src/account').create({
    electron: { shell, dialog, safeStorage: require('electron').safeStorage },
    isPackaged: app.isPackaged, platform: process.platform, version: app.getVersion(),
    // history sync reads the LOCAL gateway through this closure (30 s, token as a header); src/account never touches dash.token
    gatewayGet: (route) => gatewayGetJson(route, dashToken(), 30000),
    ui: {
      // every way out of the welcome ends in the same two calls the app has always made
      finish: () => { if (win && !win.isDestroyed()) { win.loadURL(SPLASH_HTML); loadDashboard(); } },
      showPage: (u) => {
        if (!win || win.isDestroyed()) return;
        Promise.resolve(win.loadURL(u)).catch((e) => { if (!(e && (e.code === 'ERR_ABORTED' || e.errno === -3)) && account) account.interrupt(); });
      },
      changed: () => notifyChanged(),
    },
  });
  accountView = () => account.accountView();
} catch { account = null; accountView = undefined; }
// ACCOUNT-END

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
    if (link) { launchReason = 'deeplink'; handleDeepLink(link); }
    showWindow('user');
  });
}

// macOS: a `cheaper://` link fires 'open-url' on the app instance, and on a cold
// start it can fire BEFORE app.whenReady() resolves — so this must be registered
// at module scope, not inside the whenReady() callback below, or the very first
// click after install is silently dropped.
app.on('open-url', (e, url) => {
  e.preventDefault();
  launchReason = 'deeplink'; // a macOS open-url can arrive before whenReady: such a launch must not show the welcome
  handleDeepLink(url);
});

// Cold start (any platform): the OS may launch us with the link as an argv entry
// instead of (or in addition to) the events above.
const coldStartLink = process.argv.find((a) => a && a.startsWith('cheaper://'));
// Why the window is first shown. Only a plain launch ('normal') may show the first-run welcome; the default reason is 'silent'.
let launchReason = coldStartLink ? 'deeplink' : 'normal';

// A deep link that arrives before the dashboard has finished loading (window not
// yet created, or still on the gateway health-gate) is queued here and replayed
// once loadDashboard() resolves. This is the main cold-start failure mode: a link
// clicked while the app is closed must still land on the right tab.
let pendingDeepLink = null;
// True once loadDashboard() has actually landed the window on the live
// gateway-served /dashboard page (not the splash screen, not the error page).
let dashboardReady = false;
// `features` is the dashboard's existing Features tab (per-feature on/shadow/off switches and, from the feature-evidence build,
// the evidence strip under each row). Tab names are the dashboard's own TABS, matched exactly against location.hash.
const DEEP_LINK_TABS = ['dashboard', 'reports', 'logs', 'monitor', 'features'];

// Parse + allowlist a `cheaper://<tab>` URL and route it via the dashboard's own
// hash router. Never interpolate anything but the allowlisted tab name into
// executeJavaScript -- anything not in DEEP_LINK_TABS is silently ignored.
function handleDeepLink(url) {
  if (!url) return;
  let tab;
  try { tab = new URL(url).hostname; } catch { return; }
  if (!DEEP_LINK_TABS.includes(tab)) return;
  showWindow('deeplink');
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
// The lookup lives in src/brand.js (the registry is read from the same folder) and has no environment override.
const CLI = brand.cliDir({ resourcesPath: process.resourcesPath, root: __dirname });
// The brand registry inside it, read once (null if unreadable; the generated pages then fall back to their old text).
const BRAND = brand.load(CLI);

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
const GATEWAY_LOG = path.join(os.homedir(), '.cheaper', 'desktop-gateway.log');
// What the app itself saw while starting the gateway. The error page names its cause from these facts only (src/start-error.js);
// the log file is never read for it.
const startFacts = { pythonMissing: false, depsFailed: false, exitedEarly: false };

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

// A Cheaper gateway answering on PORT that this app did NOT start: the CLI's login item, or a hand-run
// `cheaper gateway start`. It is used as it is and never signalled; when it has gone for two probes in a
// row the app starts its own (readiness gap G25). `startGateway` is a hoisted declaration below.
const externalGw = createExternalGateway({
  probe: () => probeOwnGateway(2000),
  onChange: () => notifyChanged(),
  onLost: () => startGateway(),
});

function isGatewayUp() { return !!gateway || !!adoptedPid || externalGw.isUp(); }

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
  if (gateway || starting || adoptedPid || adopting || externalGw.isUp()) return;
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
  startFacts.pythonMissing = false; startFacts.depsFailed = false; startFacts.exitedEarly = false;
  const dir = gatewayDir();
  const python = py();
  // Prepare deps OFF the main thread — a first-run pip download must never block the UI/IPC/tray.
  // `ensureDeps` runs NOTHING when the gateway's imports already resolve (the normal case after the
  // first launch; this used to run pip with the PEP 668 override forced on every start), tries a plain
  // install first and only then the PEP 668 override. When it finishes, spawn uvicorn.
  const pip = starting = ensureDeps({ python, requirementsFile: path.join(dir, 'requirements.txt') });
  pip.promise.then((deps) => {
    if (deps && deps.error) { startFacts.depsFailed = true; console.error('[cheaper] gateway dependencies: ' + deps.error); } // not fatal: uvicorn reports what is missing
    if (starting !== pip) return; // superseded or cancelled by stopGateway()
    starting = null;
    // The gateway's output goes to ~/.cheaper/desktop-gateway.log (0600) instead of nowhere, so a
    // failed start leaves a reason (readiness gap G38). `--no-access-log` is a SECURITY flag, not a
    // tidiness one: uvicorn's access log prints the query string and the dashboard is opened as
    // /dashboard?token=<secret>, exactly as cheaper-app/cli/src/gateway.js documents for its own start.
    const gwLog = gatewayLog.stdioFor(GATEWAY_LOG);
    gateway = spawn(python, ['-m', 'uvicorn', '--no-access-log', '--app-dir', path.join(dir, 'app'),
      'app:app', '--port', PORT], { stdio: gwLog.stdio });
    gwLog.release();
    writePidFile(gateway.pid);
    // A missing python (ENOENT) emits an async 'error'; without this listener Node
    // would rethrow it as an uncaughtException and crash the whole app.
    gateway.on('error', (err) => { if (err && err.code === 'ENOENT') startFacts.pythonMissing = true; gateway = null; clearPidFile(); notifyChanged(); });
    gateway.on('exit', () => {
      startFacts.exitedEarly = true;
      gateway = null; clearPidFile(); notifyChanged();
      // The usual reason a gateway this app just started exits at once is that the CLI's login item (or a
      // hand-run `cheaper gateway start`) already holds PORT. If a Cheaper gateway answers there, it is in
      // use and the tray says so, instead of "stopped" beside a healthy gateway (readiness gap G25). The
      // spawn stays first on purpose: the account layer pins "the gateway starts before the window".
      externalGw.claim().catch(() => {});
    });
    notifyChanged();
  });
  notifyChanged();
}
function stopGateway() {
  // A gateway this app did not start is not this app's to stop: the CLI's login item would only restart it,
  // and other tools are using it. (The tray disables its Stop item for the same reason.)
  if (externalGw.isUp() && !gateway && !adoptedPid && !starting) return;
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

// Both pages come from the brand registry (wordmark, name, accent per theme, themed by prefers-color-scheme) through
// src/brand.js, and fall back to the text the app has always shown if the registry cannot be read. The splash is built ONCE,
// here, so it stays the module constant the exact-string Set below matches. No brand colour is written in this file.
const SPLASH_HTML = brand.splashUrl(BRAND);

function errorPageHtml(msg, extra) {
  return brand.errorUrl(BRAND, msg, extra);
}

// True when something answers on the gateway's port while no gateway of ours is running or starting: another program holds it.
function portHeldByOther() {
  if (gateway || starting || adoptedPid) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.connect({ host: 'localhost', port: Number(PORT) });
    const done = (v) => { try { sock.destroy(); } catch { /* already closed */ } resolve(v); };
    sock.setTimeout(800, () => done(false));
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
  });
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
    // One cause in plain words, from what the app saw (never from the log), a next step, and the log's place behind an info icon.
    const facts = Object.assign({}, startFacts, { portBusy: await portHeldByOther() });
    if (!win || win.isDestroyed()) return;
    const why = startError.describe(facts, { home: os.homedir(), logPath: GATEWAY_LOG });
    win.loadURL(errorPageHtml(why.sentence, { next: why.next, logPath: why.logPath }));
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
if (account) for (const p of account.trustedPages()) trustedDataPages.add(p); // the account layer's own generated pages, by exact string

// `reason` says why the window is shown: only a plain launch ('normal', passed by whenReady alone) may show the first-run welcome;
// 'user', 'deeplink' and the default 'silent' never do. A welcome still on screen is resolved (skipped) by any later request to show
// the window, so nothing a person does can leave them on it.
function showWindow(reason = 'silent') {
  if (win && !win.isDestroyed()) {
    if (account) account.interrupt();
    win.show(); win.focus(); return;
  }
  win = new BrowserWindow({
    ...windowSize(require('electron').screen?.getPrimaryDisplay().workAreaSize),
    resizable: true, title: 'Cheaper',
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
    if (account && account.navigate(e, url, win.webContents)) return; // cheaper-welcome:// (src/account)
    if (!isAllowedNavigation(url)) e.preventDefault();
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (!isAllowedNavigation(url)) e.preventDefault();
  });
  if (account) {
    // Enter and Escape on the welcome are handled here, with no page cooperation; a failed load of it falls through to the dashboard.
    win.webContents.on('before-input-event', (e, input) => account.input(e, input, win.webContents));
    win.webContents.on('did-fail-load', (_e, code, _d, _u, isMainFrame) => account.loadFailed(code, isMainFrame));
  }
  // First run only: the welcome. Anything that goes wrong falls through to the same two calls below.
  let welcomeUp = false;
  try {
    if (account && account.beginWelcome(reason)) {
      welcomeUp = true;
      Promise.resolve(win.loadURL(account.welcomeUrl())).catch((e) => { if (!(e && (e.code === 'ERR_ABORTED' || e.errno === -3))) account.interrupt(); });
    }
  } catch { welcomeUp = false; if (account && account.welcomeActive()) { account.interrupt(); welcomeUp = true; } }
  if (!welcomeUp) {
    // Splash first so the window is never blank while the gateway (and, on first
    // run, its pip install) comes up.
    win.loadURL(SPLASH_HTML);
    loadDashboard();
  }
  win.on('closed', () => { if (account) account.windowClosed(); win = null; dashboardReady = false; });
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
  anonymizeUpdater(autoUpdater, app.getPath('userData')); // before the first check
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

let savings = { title: '$—', detail: 'Reading savings…' };
async function refreshFigure() {
  if (!tray) return;
  const next = await fetchFigure(PORT);
  const changed = next.title !== savings.title || next.detail !== savings.detail;
  savings = next;
  if (tray.setTitle) tray.setTitle(savings.title); // macOS only; other systems get the tooltip
  tray.setToolTip('Cheaper — ' + savings.detail);
  if (changed) refreshMenu();
}

function refreshMenu() {
  if (!tray) return;
  const up = isGatewayUp();
  const ext = externalGw.isUp();
  const updateItem = updateMenuItem();
  const accountItems = account ? account.trayItems() : []; // [] unless the account layer is active
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: savings.detail, enabled: false },
    { label: up ? (ext ? 'Gateway: running (started outside this app)' : 'Gateway: running') : 'Gateway: stopped', enabled: false },
    { type: 'separator' },
    { label: 'Open Cheaper…', click: () => showWindow('user') },
    { label: 'Install everything', click: () => doInstall() },
    { label: 'Uninstall everything…', click: () => doUninstall() },
    { type: 'separator' },
    { label: up ? 'Stop gateway' : 'Start gateway', enabled: !ext, click: () => (up ? stopGateway() : startGateway()) },
    // shell.openExternal hands the URL (unavoidably including the token — see
    // dashUrl()'s `forExternal` note) to the OS browser, which cannot receive a
    // custom header, so this is the one navigation that still puts the token in
    // a URL rather than the x-cheaper-token header.
    { label: 'Open dashboard in browser', click: () => shell.openExternal(dashUrl(undefined, { forExternal: true })) },
    // Dogfood the same deep-link path a `cheaper://logs` / `cheaper://reports`
    // click would take, so the routing/allowlist/token logic only exists once.
    { label: 'View logs…', click: () => handleDeepLink('cheaper://logs') },
    { label: 'View reports…', click: () => handleDeepLink('cheaper://reports') },
    { label: 'Feature evidence…', click: () => handleDeepLink('cheaper://features') },
    { label: 'Save savings report as PDF…', enabled: up, click: () => savePdfReport() },
    ...(accountItems.length ? [{ type: 'separator' }, ...accountItems] : []),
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
    // Spec 009 FR-090: no dialog (and no value handed to the window) carries the text of an exception.
    dialog.showMessageBox({
      type: 'error', message: 'Could not save the report',
      detail: 'Choose another folder and try again. If the gateway is stopped, start it first.',
    });
    return { ok: false, reason: 'save-failed' };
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
function gatewayGetJson(routePath, token, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const fail = () => resolve({ status: 0, body: null });
    const req = http.get({
      host: 'localhost', port: PORT, path: routePath, timeout: timeoutMs,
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
// Paid-only cards (tier readiness) ask this. A POSITIVE match that defaults to false: only an account view that says `paid === true`
// unlocks anything. The account layer in src/account never produces `paid` (billing belongs to cheaper-web, board rule 3), and an
// absent, partial, throwing or unexpected view is false, so nothing paid is ever unlocked by accident.
function isPaidTier() {
  try { return typeof accountView === 'function' && accountView().paid === true; } catch { return false; }
}
const analyticsClient = analytics.createClient({ get: gatewayGetJson, token: dashToken, paid: isPaidTier });
ipcMain.handle('analytics:get', async () => {
  try { return await analyticsClient.snapshot(); }
  catch (e) { return { state: 'gateway-down', message: 'Analytics are unavailable right now.', stale: false }; }
});

// --- feature toggles ----------------------------------------------------------
//
// The gateway lists every token-saving feature and layer at GET /api/v1/features and changes one with
// PUT /api/v1/features/<id>. The PUT needs the header x-cheaper-admin: 1 (its CSRF guard) plus the dashboard
// token; both travel as headers, never in the URL. Nothing is hard-coded here: a layer the gateway adds shows
// up in the Features panel with its own switch.
function gatewayPutJson(routePath, token, bodyObj) {
  return new Promise((resolve) => {
    const fail = () => resolve({ status: 0, body: null });
    const payload = JSON.stringify(bodyObj);
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-cheaper-admin': '1' };
    if (token) headers['x-cheaper-token'] = token;
    const req = http.request({ host: 'localhost', port: PORT, path: routePath, method: 'PUT', timeout: 4000, headers }, (res) => {
      let body = '', size = 0;
      res.on('data', (d) => { size += d.length; if (size > 65536) { req.destroy(); fail(); return; } body += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* the status alone still tells the story */ }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.on('timeout', () => { req.destroy(); fail(); });
    req.end(payload);
  });
}
const featuresClient = features.createClient({ get: gatewayGetJson, put: gatewayPutJson, token: dashToken });
ipcMain.handle('features:get', async () => {
  try { return await featuresClient.snapshot(); }
  catch (e) { return { state: 'gateway-down', message: 'Features are unavailable right now.', stale: false }; }
});
ipcMain.handle('features:set', async (_e, id, state) => {
  try { return await featuresClient.set(id, state); }
  catch (e) { return { ok: false, message: 'The change did not apply.', view: null }; }
});

// --- optional account IPC -----------------------------------------------------------------------
// The preload attaches the whole bridge to every page this window loads, so every account handler checks WHO is calling:
// the main window's own webContents, the main frame, and (for the dashboard calls) a page under http://localhost:<PORT>/ or
// (for the welcome call) the exact current welcome page. Anything else gets the inert answer and has no effect.
if (account) {
  const mainFrameOf = (e) => !!(win && !win.isDestroyed() && e && e.sender === win.webContents && e.senderFrame && !e.senderFrame.parent);
  const fromDashboard = (e) => { try { return mainFrameOf(e) && typeof e.senderFrame.url === 'string' && e.senderFrame.url.startsWith(TRUSTED_LOCAL_ORIGIN); } catch { return false; } };
  ipcMain.handle('account:act', (e, action) => (fromDashboard(e) ? account.bridge.act(String(action)) : { enabled: false }));
  ipcMain.handle('account:sub', (e, opts) => (fromDashboard(e) ? account.bridge.sub(opts) : { account: { enabled: false }, comparison: null }));
  ipcMain.handle('account:upgrade', (e) => (fromDashboard(e) ? account.bridge.upgrade() : { ok: false, reason: 'not_available' }));
  ipcMain.handle('account:welcome', (e, choice) => {
    try { return mainFrameOf(e) && typeof choice === 'string' && account.isFlowPage(win.webContents.getURL()) ? account.bridgeWelcome(choice) : false; } catch { return false; }
  });
}

// --- lifecycle -------------------------------------------------------------

// Refresh ~/.cheaper/peek.json so the gateway-served /dashboard (which fetches
// /peek server-side) has current savings data. The remotely-loaded dashboard
// page can't reach the preload bridge's peek:scan IPC, so the app runs the
// same scan the IPC handler above uses (same CLI-path resolution:
// path.join(CLI, 'src', 'peek'), where CLI = cliDir()) and writes the result
// to disk for the gateway to read. The scan itself runs in a child process
// (src/peek-refresh.js): it reads up to 300 transcripts per harness, and done on
// this thread every 180 s it stalled the tray, the IPC and the gateway health
// poll (readiness gap G36). refreshPeekInProcess is the old behaviour, kept as
// the fallback for a machine where the child cannot run.
function refreshPeek() {
  try { peekRefresher.run(); } catch { /* never let a peek failure crash or interrupt the app */ }
}
function refreshPeekInProcess() {
  try {
    const dir = path.join(CLI, 'src', 'peek');
    delete require.cache[require.resolve(path.join(dir, 'scan.js'))];
    const report = require(dir).scan({});
    const outDir = path.join(os.homedir(), '.cheaper');
    fs.mkdirSync(outDir, { recursive: true });
    // The live report carries snippets of the user's own prompts; the copy on disk keeps none and is
    // private to the user (readiness gap G07). peekDisk drops every prompt-bearing key and writes a
    // 0600 temp file that is renamed into place, which also replaces an older 0644 copy.
    peekDisk.writeReport(path.join(outDir, 'peek.json'), report);
  } catch { /* never let a peek failure crash or interrupt the app */ }
}
const peekRefresher = createPeekRefresher({
  spawnFn: spawn,
  execPath: process.execPath,
  childScript: path.join(__dirname, 'src', 'peek-refresh-child.js'),
  cliDir: CLI,
  outFile: path.join(os.homedir(), '.cheaper', 'peek.json'),
  inProcess: refreshPeekInProcess,
  setPriorityFn: (pid, n) => os.setPriority(pid, n),
  log: (m) => console.error('[cheaper] ' + m),
});

app.whenReady().then(() => {
  fixPath();
  // `cheaper desktop --autostart` / `--no-autostart` pass this through.
  const loginItem = loginItemFromArgv(process.argv);
  if (loginItem !== null && (process.platform === 'darwin' || process.platform === 'win32')) {
    app.setLoginItemSettings({ openAtLogin: loginItem, openAsHidden: true });
  }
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
  tray.on('click', () => showWindow('user'));
  refreshMenu();
  startGateway();
  showWindow(launchReason);
  if (coldStartLink) handleDeepLink(coldStartLink);
  if (account) account.start(); // signed in only: one GET /api/v1/me; a signed-out or skipped install makes no account request
  refreshPeek();
  setInterval(refreshPeek, 180000);
  refreshFigure();
  setInterval(refreshFigure, 30000);
  initAutoUpdater();
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
});

app.on('window-all-closed', (e) => e.preventDefault()); // stay in the menu bar/tray
// Stop the gateway on EVERY quit path (Cmd+Q / app menu / OS shutdown), not just the
// tray item, so uvicorn isn't orphaned holding the port.
app.on('before-quit', () => { if (account) account.shutdown(); stopGateway(); });
