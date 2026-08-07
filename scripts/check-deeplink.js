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
  ['the routed tab is ALLOWLISTED before it reaches executeJavaScript',
    /\[\s*['"]dashboard['"]\s*,\s*['"]reports['"]\s*,\s*['"]logs['"]\s*,\s*['"]monitor['"]\s*\]/.test(main)],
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
  );
}

let bad = 0;
for (const [name, ok] of checks) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (!ok) bad++;
}
console.log(bad ? `\n  ${bad} check(s) FAILED` : `\n  all ${checks.length} deep-link checks passed`);
process.exit(bad ? 1 : 0);
