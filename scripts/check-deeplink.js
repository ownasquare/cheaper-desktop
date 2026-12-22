#!/usr/bin/env node
'use strict';
// Structural verification of the `cheaper://` deep link, the token coupling and the
// 3-OS release matrix — WITHOUT building Electron.
//
// A full `npm run dist` is a multi-hundred-MB signed build, so it cannot run on every
// change. These checks cover the parts that silently rot instead: a missing
// single-instance lock (a second `cheaper://` click spawns a second gateway on the same
// port), an `open-url` handler registered inside `whenReady` (on macOS it fires BEFORE
// ready on a cold start, so the first link is lost), an un-allowlisted tab name reaching
// `executeJavaScript`, and a dashboard URL that forgot the gateway's local token.

const fs = require('fs');
const path = require('path');

const R = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(R, p), 'utf8');

const pkg = JSON.parse(read('package.json'));
const main = read('main.js');
const wf = fs.existsSync(path.join(R, '.github/workflows/release.yml'))
  ? read('.github/workflows/release.yml') : '';

const checks = [
  ['package.json build.protocols registers the `cheaper` scheme',
    !!(pkg.build && pkg.build.protocols && pkg.build.protocols[0]
       && pkg.build.protocols[0].schemes.includes('cheaper'))],
  ['app.requestSingleInstanceLock() — else a 2nd link spawns a 2nd gateway',
    /requestSingleInstanceLock\(\)/.test(main)],
  ['second-instance handler (Windows/Linux deep-link path)',
    /app\.on\(\s*['"]second-instance['"]/.test(main)],
  ['open-url handler (macOS; must be at module scope, before whenReady)',
    /app\.on\(\s*['"]open-url['"]/.test(main)],
  ['setAsDefaultProtocolClient("cheaper")',
    /setAsDefaultProtocolClient\(\s*['"]cheaper['"]/.test(main)],
  ['cold-start process.argv scan', /process\.argv[\s\S]{0,300}cheaper:\/\//.test(main)],
  ['the routed tab is ALLOWLISTED before it reaches executeJavaScript (exactly these five tabs, `features` included)',
    /\[\s*['"]dashboard['"]\s*,\s*['"]reports['"]\s*,\s*['"]logs['"]\s*,\s*['"]monitor['"]\s*,\s*['"]features['"]\s*\]/.test(main)],
  ['handleDeepLink() routes a tab only when DEEP_LINK_TABS contains it (the guard that makes `cheaper://nope` a no-op)',
    /if \(!DEEP_LINK_TABS\.includes\(tab\)\) return;/.test(main)],
  ['the tray has a "Feature evidence…" row that goes through the same handleDeepLink as View logs… and View reports…',
    /label: 'Feature evidence…', click: \(\) => handleDeepLink\('cheaper:\/\/features'\)/.test(main)],
  ['a pendingDeepLink queue covers the cold-start race',
    /pendingDeepLink/.test(main)],
  ['the dashboard URL carries the gateway token from ~/.cheaper/dash.token',
    /dash\.token/.test(main) && /token=/.test(main)],
  ['/healthz is polled WITHOUT a token (it gates gateway start-up)',
    !/healthz[^\n]*token=/.test(main)],
];

if (wf) {
  checks.push(
    ['CI builds macOS', /macos-latest/.test(wf)],
    ['CI builds Linux', /ubuntu-latest/.test(wf)],
    ['CI still builds Windows', /windows-latest/.test(wf)],
    ['the mac job survives absent signing credentials',
      /CSC_IDENTITY_AUTO_DISCOVERY/.test(wf)],
    // Update-metadata artifacts. electron-updater's checkForUpdates() reads
    // latest.yml/latest-mac.yml/latest-linux.yml from the GitHub Release; the
    // installer-only glob (*.exe/*.dmg/*.deb/*.rpm/*.AppImage) silently drops
    // them, which leaves the client half wired for nothing.
    ['CI uploads Windows update metadata (latest.yml)',
      /dist\/latest\.yml/.test(wf)],
    ['CI uploads macOS update metadata (latest-mac.yml)',
      /dist\/latest-mac\.yml/.test(wf)],
    ['CI uploads Linux update metadata (latest-linux.yml)',
      /dist\/latest-linux\.yml/.test(wf)],
  );
}

// --- the allowlist as DATA: a positive and a negative case read from the real array (the behaviour of the real handler is run in
// scripts/test-deeplink-features.js against the real main.js).
let tabs = [];
try { tabs = JSON.parse(/const DEEP_LINK_TABS = (\[[^\]]*\]);/.exec(main)[1].replace(/'/g, '"')); } catch { /* an unparseable literal fails both checks below */ }
checks.push(
  ['positive: cheaper://features is accepted (the array carries `features`; only plain lowercase words can ever reach executeJavaScript)',
    tabs.includes('features') && tabs.length >= 5 && tabs.every((t) => /^[a-z]+$/.test(t))],
  ['negative: cheaper://nope stays ignored (not in the array), and the array is exactly the five known tabs',
    !tabs.includes('nope') && JSON.stringify(tabs) === JSON.stringify(['dashboard', 'reports', 'logs', 'monitor', 'features'])],
);

// --- navigation guard (preload.js unconditionally exposes `cheaper` to
// whatever main.js's single BrowserWindow has loaded; these checks are the
// only thing stopping that from following an untrusted top-level navigation).
checks.push(
  ['will-navigate is intercepted (not just cheaper-retry://)',
    /will-navigate['"][\s\S]{0,400}isAllowedNavigation/.test(main)],
  ['will-redirect is ALSO gated, not just will-navigate',
    /will-redirect['"][\s\S]{0,200}isAllowedNavigation/.test(main)],
  ['the allowlist is scoped to our own localhost origin, not a bare "http" prefix',
    /http:\/\/localhost:\$\{PORT\}\//.test(main)],
);

// --- gateway identity verification (a PORT SQUAT -- another local process
// bound to PORT before we started -- must not be mistaken for our gateway
// just because SOMETHING answered 200 on /healthz).
checks.push(
  ['gateway identity is checked past a bare 200 (code_sha/auth_required shape)',
    /code_sha/.test(main) && /auth_required/.test(main) && /isOurGateway/.test(main)],
  ['waitForGateway() actually calls the identity check, not just statusCode',
    /function waitForGateway[\s\S]{0,400}probeOwnGateway/.test(main)],
);

// --- orphaned-gateway recovery (before-quit is the only cleanup on an exit
// path; a crash/SIGKILL/force-quit leaves uvicorn holding PORT with nothing
// in memory to say so on the next launch).
checks.push(
  ['a PID file records the gateway we spawned', /PID_FILE/.test(main)],
  ['startGateway() checks for + can adopt a still-alive prior PID',
    /function startGateway[\s\S]{0,400}readPidFile/.test(main)],
  ['adoption is verified against gateway identity, not a bare "PID exists"',
    /adopting = probeOwnGateway/.test(main)],
  ['stopGateway() can terminate an ADOPTED pid too, not only a ChildProcess we spawned',
    /function stopGateway[\s\S]{0,400}adoptedPid/.test(main)],
);

// --- token-in-URL exposure (shell.openExternal(dashUrl()) put the live
// dash.token in a URL that lands in browser history + the gateway access log;
// the renderer's own /metrics fetch already used the x-cheaper-token header).
checks.push(
  ['internal loadURL() calls send the token via header, not the URL',
    /extraHeaders/.test(main) && /x-cheaper-token/.test(main)],
  ['the internal dashboard load goes through the header-carrying helper',
    /loadURLWithToken\(win\.webContents/.test(main)],
  ['the PDF report load ALSO goes through the header-carrying helper',
    /loadURLWithToken\(w\.webContents/.test(main)],
  ['dashUrl() only puts the token in the URL when explicitly bound for an external browser',
    /forExternal/.test(main)],
);

// --- auto-update wiring (zero autoUpdater references + no publish block was
// the finding; a client that's wired but has nothing to publish to is still
// broken, so both halves are checked).
checks.push(
  ['electron-updater is required and wired to autoUpdater', /require\(['"]electron-updater['"]\)/.test(main) && /autoUpdater/.test(main)],
  ['a real update check is gated on app.isPackaged (no app-update.yml in dev)',
    /app\.isPackaged/.test(main)],
  ['package.json declares a build.publish provider for electron-builder to target',
    !!(pkg.build && pkg.build.publish && pkg.build.publish[0] && pkg.build.publish[0].provider)],
  ['electron-updater is an installed dependency (not just referenced)',
    !!(pkg.dependencies && pkg.dependencies['electron-updater'])],
);

// --- window reasons and the optional account layer (src/account). The account layer is optional and removable, so the checks
// that need its files apply only while they exist; the reason rule applies either way (it is what keeps Skip from dead-ending).
const code = main.replace(/^\s*\/\/.*$/gm, '');
checks.push(
  ["showWindow() takes a reason and defaults to 'silent'; only whenReady's launchReason can say 'normal'",
    /function showWindow\(reason = 'silent'\)/.test(code) && (code.match(/'normal'/g) || []).length === 1],
  ['no showWindow() call omits its reason and no bare showWindow reference is handed to Electron as a callback',
    !/showWindow\s*\(\s*\)/.test(code) && !/showWindow\b(?!\s*\()/.test(code.replace(/function showWindow/, ''))],
);
const accountWelcome = path.join(R, 'src', 'account', 'welcome.js');
if (fs.existsSync(accountWelcome)) {
  const W = require(accountWelcome);
  const pages = W.buildPages({ host: 'account.cheaper.app' }).all.map((u) => decodeURIComponent(u.slice('data:text/html,'.length)));
  checks.push(
    ['will-navigate hands cheaper-welcome:// to the account layer through a null-safe guard, inside the same handler',
      /will-navigate['"][\s\S]{0,400}account && account\.navigate\([\s\S]{0,200}isAllowedNavigation/.test(main)],
    ['every account page main.js can load is in trustedDataPages by exact string', /for \(const p of account\.trustedPages\(\)\) trustedDataPages\.add\(p\)/.test(main)],
    ['the welcome pages carry exactly ONE inline script, allowed by its sha256 hash, and no external script (10+ pages checked)',
      pages.length >= 10 && pages.every((p) => (p.match(/<script/g) || []).length === 1 && !/<script[^>]*\bsrc\b/i.test(p) && p.includes("script-src '" + W.SCRIPT_HASH + "'"))],
  );
}

let bad = 0;
for (const [name, ok] of checks) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (!ok) bad++;
}
console.log(bad ? `\n  ${bad} check(s) FAILED` : `\n  all ${checks.length} deep-link checks passed`);
process.exit(bad ? 1 : 0);
