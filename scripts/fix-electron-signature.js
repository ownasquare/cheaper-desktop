#!/usr/bin/env node
'use strict';
// macOS-only self-heal for the dev Electron binary.
//
// Electron ships node_modules/electron/dist/Electron.app with a *linker-signed*
// ad-hoc signature (CodeDirectory flags 0x20002). Apple periodically REVOKES the
// notarization for older Electron releases, so on macOS 15+/26 Gatekeeper reports
// "notarization indicates this code has been revoked" and treats the app as malware
// — moving it to the Trash the moment you run `npm start`.
//
// Re-signing with a *plain* ad-hoc signature rebuilds the CodeDirectory (flags 0x2),
// producing a new cdhash that no longer matches the revoked entry. The app then
// launches for local development (Gatekeeper reports a benign "rejected", i.e. just
// "not for distribution" — expected for any locally-signed app).
//
// No-op on Windows/Linux, in CI without codesign, or when Electron isn't installed.
// Distribution builds are unaffected: electron-builder re-signs during `npm run dist`.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.platform !== 'darwin') process.exit(0);

const distApp = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'Electron.app');
if (!fs.existsSync(distApp)) process.exit(0); // installed with --ignore-scripts, etc.

function codesign(args) {
  return spawnSync('codesign', args, { encoding: 'utf8' });
}
function sign(target, deep) {
  const args = ['--force'];
  if (deep) args.push('--deep');
  args.push('--sign', '-', target);
  return codesign(args).status === 0;
}

try {
  // Sign inside-out: nested frameworks + helper apps first, then the outer bundle.
  const fw = path.join(distApp, 'Contents', 'Frameworks');
  if (fs.existsSync(fw)) {
    for (const entry of fs.readdirSync(fw)) {
      const p = path.join(fw, entry);
      if (entry.endsWith('.framework')) sign(p, false);
      else if (entry.endsWith('.app')) sign(p, true); // Electron Helper (*.app)
    }
  }
  const ok = sign(distApp, true);
  const verified = codesign(['--verify', '--deep', distApp]).status === 0;

  if (ok && verified) {
    console.log('[fix-electron-signature] re-signed Electron.app (ad-hoc) — cleared the revoked notarization so `npm start` works on macOS.');
  } else {
    console.warn('[fix-electron-signature] could not fully re-sign. If `npm start` is blocked as malware, run:\n' +
      '  codesign --force --deep --sign - "' + distApp + '"');
  }
} catch (e) {
  console.warn('[fix-electron-signature] skipped:', (e && e.message) || e);
}
