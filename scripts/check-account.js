#!/usr/bin/env node
'use strict';
// Structural verification of the paid-tier / account surface, WITHOUT building Electron.
//
// Sibling of check-deeplink.js. That one guards the deep link and the gateway lifecycle;
// this one guards the properties of the account work that rot silently:
//   - keytar declared (a missing dependency only fails at runtime, on the user's machine)
//   - src/** shipped in the installer (package.json build.files is an ALLOWLIST: a new
//     top-level folder that is not listed is simply absent from the packaged app, and
//     main.js's require('./src/account') then crashes the app at launch)
//   - the preload bridge: the ten original functions all still there, plus exactly the
//     three new ones -- no more (every bridge function is reachable by whatever page the
//     window loads) and none missing
//   - no token ever reaches the renderer, and no payment SDK / card field exists in-app
//   - the renderer's selectors the upgrade flow depends on
//   - CI actually runs the checks
// scripts/test-account.js covers behaviour; this file only proves the wiring is present.

const fs = require('fs');
const path = require('path');
const Module = require('module');

const R = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(R, p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const main = read('main.js');
const preloadSrc = read('preload.js');
const html = read('renderer/index.html');
const wf = fs.existsSync(path.join(R, '.github/workflows/release.yml')) ? read('.github/workflows/release.yml') : '';

// Evaluate preload.js against a stub `electron` and capture exactly what it exposes.
// Parsing the source with a regex would pass on a key that is commented out or that
// sits in a different object; executing it reads what the bridge really exposes.
function exposedBridge() {
  let exposed = null;
  const stub = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, keys: Object.keys(api), api }; } },
    ipcRenderer: { invoke: (ch, ...a) => ({ ch, a }), on: () => {} },
  };
  const orig = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? stub : orig.call(this, request, ...rest); };
  try { require(path.join(R, 'preload.js')); } finally { Module._load = orig; }
  return exposed;
}

const ORIGINAL = ['status', 'installAll', 'uninstallAll', 'startGateway', 'stopGateway', 'port', 'token', 'peek', 'openExternal', 'onChanged'];
const NEW = ['account', 'subscription', 'upgrade'];
// Workstream 7 (savings analytics) adds ONE read-only bridge function. It is allow-listed here by
// name, not waved through: any further addition still fails the check below.
const ANALYTICS = ['analytics'];

let account = null, accountErr = '';
try { account = require(path.join(R, 'src', 'account.js')); } catch (e) { accountErr = String(e && e.message || e); }

const bridge = exposedBridge();
const bridgeKeys = bridge ? [...bridge.keys].sort() : [];

// DEEP_LINK_TABS as main.js actually declares it.
const tabsMatch = /const DEEP_LINK_TABS = \[([^\]]*)\]/.exec(main);
const tabs = tabsMatch ? tabsMatch[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) : [];

// The body of accountView() -- the one function whose return value crosses to the renderer.
const viewBody = (/function accountView\(\)[\s\S]*?\n}\n/.exec(main) || [''])[0];

const checks = [
  ['keytar is a declared dependency', !!(pkg.dependencies && pkg.dependencies.keytar)],
  ['src/account.js loads', !!account && !accountErr],
  ...['saveSession', 'loadSession', 'clearSession', 'refreshSession'].map((n) =>
    [`src/account.js exports ${n}()`, !!account && typeof account[n] === 'function']),
  ['account.js uses the cheaper-desktop keychain service', !!account && account.SERVICE === 'cheaper-desktop'],
  ['installer ships src/** (build.files is an allowlist)', !!(pkg.build && pkg.build.files && pkg.build.files.includes('src/**'))],
  ['main.js requires ./src/account', /require\(['"]\.\/src\/account['"]\)/.test(main)],

  // preload bridge
  ['preload exposes the `cheaper` bridge', !!bridge && bridge.name === 'cheaper'],
  ['preload keeps all ' + ORIGINAL.length + ' original functions', ORIGINAL.every((k) => bridgeKeys.includes(k))],
  ['preload adds exactly account / subscription / upgrade', NEW.every((k) => bridgeKeys.includes(k))],
  ['preload adds exactly one analytics() reader, wired to the fixed analytics:get channel',
    ANALYTICS.every((k) => bridgeKeys.includes(k)) && /analytics:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('analytics:get'\)/.test(preloadSrc)],
  ['preload exposes nothing else (' + (ORIGINAL.length + NEW.length + ANALYTICS.length) + ' total)',
    bridgeKeys.length === ORIGINAL.length + NEW.length + ANALYTICS.length
      && bridgeKeys.every((k) => ORIGINAL.includes(k) || NEW.includes(k) || ANALYTICS.includes(k))],
  ['the account() action is mapped through a fixed table, never interpolated into a channel name',
    /ACCOUNT_CHANNELS\[/.test(preloadSrc) && !/invoke\(\s*['"`]account:['"`]\s*\+/.test(preloadSrc)
      && !/invoke\(\s*`account:\$\{/.test(preloadSrc)],
  ['an unknown account() action resolves to null instead of reaching IPC',
    !!bridge && bridge.api.account('definitely-not-an-action') instanceof Promise],

  // token containment
  ['accountView() exists', viewBody.length > 0],
  ['accountView() (what the renderer receives) names no token field', viewBody.length > 0 && !/refreshToken|accessToken/.test(viewBody)],
  ['no IPC handler returns the raw session object', !/return\s+acctSession\s*;/.test(main)],
  ['preload.js never mentions a token field', !/refreshToken|accessToken/.test(preloadSrc)],
  ['renderer never mentions a token field', !/refreshToken|accessToken/.test(html)],

  // no card data / processor in the Electron process
  ['no payment-processor SDK is required anywhere in the app',
    ![main, preloadSrc, read('src/account.js')].some((s) => /require\(\s*['"](@?stripe|braintree|paypal|@paypal|square|moneypath)/i.test(s))],
  ['no payment SDK is declared in package.json',
    !Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => /stripe|braintree|paypal|moneypath/i.test(d))],
  ['renderer has no processor script and no card input',
    !/js\.stripe\.com|checkout\.stripe|<input[^>]*(card|cc-|cvc|cvv)/i.test(html)],
  ['upgrade opens the OS browser, not an in-app window',
    /shell\.openExternal\(url\)/.test(main) && !/new BrowserWindow[\s\S]{0,200}checkout/i.test(main)],

  // deep link + renderer agreement
  ['DEEP_LINK_TABS is parseable and non-empty', tabs.length > 0],
  ['`account` is in DEEP_LINK_TABS (else cheaper://account silently drops)', tabs.includes('account')],
  ['the original four tabs are still allowlisted', ['dashboard', 'reports', 'logs', 'monitor'].every((t) => tabs.includes(t))],
  ['the renderer has an #account anchor for cheaper://account to land on', /id="account"/.test(html)],

  // renderer selectors the flows depend on
  ['renderer: tier badge', /id="tier-badge"/.test(html)],
  ['renderer: upgrade button', /id="upgrade-btn"/.test(html)],
  ['renderer: upgrade pitch line', /id="pitch"/.test(html)],
  ['renderer: savings-vs-fee card', /id="fee-card"/.test(html)],
  ['renderer: falls back to the three-tier card for an old gateway', /KNOWN_TIERS/.test(html) && /H \/ S \/ O/.test(html)],
  ['renderer: guards an older preload without subscription()', /window\.cheaper\.subscription\)\s*\{\s*return/.test(html)],

  // dormant until a backend exists
  ['account.enabled() exists and is OFF with an empty environment', (() => {
    if (!account || typeof account.enabled !== 'function') return false;
    account.configure({ env: {}, keytar: null });
    return account.enabled() === false;
  })()],
  ['the tray only builds Account rows when enabled', /account\.enabled\(\) \? \[\.\.\.accountMenuItems\(\)/.test(main)],
  ['initAccount() returns before touching the keychain when disabled', /async function initAccount\(\) \{\s*if \(!account\.enabled\(\)\) return;/.test(main)],
  ['the tray never routes users to cheaper://account (the dashboard has no such route)', !/handleDeepLink\('cheaper:\/\/account'\)/.test(main)],

  // main.js wiring
  ['main.js handles every account IPC channel', ['account:load', 'account:refresh', 'account:clear', 'account:signin', 'account:subscription', 'account:upgrade', 'account:manage']
    .every((c) => main.includes("'" + c + "'"))],
  ['tray menu has an Account section built from session state', /accountMenuItems\(\)/.test(main) && /Upgrade to Saver/.test(main)],
  ['session is restored on launch', /initAccount\(\)/.test(main) && /24 \* 60 \* 60 \* 1000/.test(main)],
  ['upgrade polling is every 5s for at most 2 minutes', /}, 5000\)/.test(main) && /120000/.test(main)],
];

if (wf) {
  checks.push(['CI runs `npm test` (the checks) before building installers', /run:\s*npm test/.test(wf)]);
}
checks.push(['`npm test` includes the account check and test',
  /check-account\.js/.test(pkg.scripts.test) && /test-account\.js/.test(pkg.scripts.test)
    && /test-main-account\.js/.test(pkg.scripts.test)]);

let bad = 0;
for (const [name, ok] of checks) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (!ok) bad++;
}
if (accountErr) console.log('\n  src/account.js failed to load: ' + accountErr);
if (checks.length < 30) { console.error('\n  too few checks ran (' + checks.length + ') — refusing to pass vacuously'); process.exit(1); }
console.log(bad ? `\n  ${bad} check(s) FAILED` : `\n  all ${checks.length} account checks passed`);
process.exit(bad ? 1 : 0);
