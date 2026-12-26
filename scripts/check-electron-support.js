#!/usr/bin/env node
'use strict';
// Release gate: refuse an Electron that its makers no longer support (spec 009 T044 = spec 005 T029, FR-040).
//
// Why: the pinned 31.x was reported by macOS as having a revoked notarization, and 31 is out of support. The rule is Electron's own:
// the latest three stable majors are supported. The schedule lives in scripts/electron-support-schedule.json with the date it was
// copied; a copy older than maxAgeDays is refused, so this check cannot pass on stale facts.
//
// The check reads what would be installed: node_modules/electron when present (GitHub's runner after `npm install`), else the lock file's
// resolved version, else package.json's range. It never starts or installs Electron.
//   node scripts/check-electron-support.js                       check this repository
//   node scripts/check-electron-support.js --version 31.7.7      check one version (tests; --today YYYY-MM-DD fixes the date)

const fs = require('fs');
const path = require('path');

const DAY = 86400000;
const toMs = (iso) => Date.parse(iso + 'T00:00:00Z');

// -> { ok, reasons: [..], major }
function evaluate(version, schedule, today) {
  const reasons = [];
  const m = /^[\^~>=<\s]*v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(String(version === undefined || version === null ? '' : version).trim());
  if (!m) return { ok: false, reasons: ['"' + version + '" is not a version number'], major: null };
  const major = Number(m[1]);
  if (m[4]) reasons.push('a pre-release (' + m[4].slice(1) + ') is not a supported stable release');
  const s = schedule && typeof schedule === 'object' ? schedule : {};
  const majors = s.majors && typeof s.majors === 'object' ? s.majors : {};
  const latest = Number(s.latestStableMajor);
  const nowMs = toMs(today);
  const fetchedMs = toMs(s.fetched);
  if (!Number.isFinite(nowMs)) return { ok: false, reasons: ['today is not a date'], major };
  if (!Number.isFinite(fetchedMs)) return { ok: false, reasons: ['the saved schedule has no valid fetched date'], major };
  if (!Number.isInteger(latest)) return { ok: false, reasons: ['the saved schedule has no latestStableMajor'], major };
  const maxAge = Number.isFinite(s.maxAgeDays) ? s.maxAgeDays : 100;
  const age = Math.floor((nowMs - fetchedMs) / DAY);
  if (age > maxAge) reasons.push('the saved schedule is ' + age + ' days old (limit ' + maxAge + '); refresh scripts/electron-support-schedule.json from ' + (s.source || 'the Electron release schedule'));
  const supported = [latest, latest - 1, latest - 2];
  for (const k of supported) if (!majors[String(k)] || !majors[String(k)].eol) reasons.push('the saved schedule lacks an end date for major ' + k);
  if (major > latest) reasons.push('major ' + major + ' is newer than the latest stable major in the saved schedule (' + latest + ')');
  else if (!supported.includes(major)) reasons.push('major ' + major + ' is not one of the latest three stable majors (' + supported.slice().reverse().join(', ') + ')');
  else if (majors[String(major)] && majors[String(major)].eol) {
    const eolMs = toMs(majors[String(major)].eol);
    if (!Number.isFinite(eolMs)) reasons.push('the end date of major ' + major + ' is not a date');
    else if (nowMs > eolMs) reasons.push('major ' + major + ' reached its end of support on ' + majors[String(major)].eol);
  }
  return { ok: reasons.length === 0, reasons, major };
}

// What this repository would install: { value, from }
function readPinned(root) {
  const tryJson = (p) => { try { return JSON.parse(fs.readFileSync(path.join(root, p), 'utf8')); } catch { return null; } };
  const installed = tryJson('node_modules/electron/package.json');
  if (installed && installed.version) return { value: installed.version, from: 'node_modules/electron/package.json' };
  const lock = tryJson('package-lock.json');
  const fromLock = lock && lock.packages && lock.packages['node_modules/electron'] && lock.packages['node_modules/electron'].version;
  if (fromLock) return { value: fromLock, from: 'package-lock.json' };
  const pkg = tryJson('package.json');
  const range = pkg && pkg.devDependencies && pkg.devDependencies.electron;
  return range ? { value: range, from: 'package.json (a range: the lock file is missing)' } : { value: '', from: 'nothing found' };
}

function main(argv) {
  const root = path.resolve(__dirname, '..');
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const schedule = JSON.parse(fs.readFileSync(path.join(__dirname, 'electron-support-schedule.json'), 'utf8'));
  const today = arg('--today') || new Date().toISOString().slice(0, 10);
  const pinned = arg('--version') !== undefined ? { value: arg('--version'), from: '--version' } : readPinned(root);
  const r = evaluate(pinned.value, schedule, today);
  if (r.ok) { console.log('check-electron-support: OK - Electron ' + pinned.value + ' (from ' + pinned.from + ') is supported on ' + today + '.'); return 0; }
  console.error('check-electron-support: FAILED - Electron ' + pinned.value + ' (from ' + pinned.from + ') on ' + today + ':');
  for (const x of r.reasons) console.error('  - ' + x);
  console.error('  Latest stable in the saved schedule: ' + schedule.latestStable + '. See docs/desktop/electron-upgrade.md.');
  return 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { evaluate, readPinned, main };
