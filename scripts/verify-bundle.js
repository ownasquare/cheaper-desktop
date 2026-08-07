#!/usr/bin/env node
'use strict';
// Refuse to build a desktop artifact around a stale CLI.
//
// The desktop app ships `node_modules/cheaper` as extraResources, so whatever is
// vendored there IS what every user runs. That copy is invisible at build time and
// frozen for the life of the release, which makes it the worst place in the project
// for code to go stale: a wrong number in the CLI can be corrected the same day, but a
// wrong number inside a signed, notarised DMG is out there until the next release.
//
// This is not hypothetical. package.json declared `"cheaper": "^0.2.5"` while
// node_modules held 0.1.0 — because 0.2.5 had never been published, so npm silently
// resolved the newest thing the registry actually had. A DMG built in that state would
// have shipped `claude-opus-4 at $15/$75` against Opus 5 work: the exact 2.74x
// overstatement the whole pricing effort existed to remove, baked into the download.
//
// The dependency is now `file:../cheaper-app/cli`, so the bundle tracks the working
// tree. This script is the guard that keeps it that way: it fails the build if the
// vendored copy is not byte-identical to the repo it claims to ship.
//
//   node scripts/verify-bundle.js          fail on any drift
//   node scripts/verify-bundle.js --warn   report but do not fail (local iteration)

const fs = require('fs');
const path = require('path');

const DESKTOP = path.resolve(__dirname, '..');
const VENDORED = path.join(DESKTOP, 'node_modules', 'cheaper');
const REPO = path.resolve(DESKTOP, '..', 'cheaper-app', 'cli');
const warnOnly = process.argv.includes('--warn');

function fail(msg, hint) {
  console.error('\n  ✗ ' + msg);
  if (hint) console.error('    ' + hint);
  if (!warnOnly) {
    console.error('\n  Build refused. A stale bundle ships wrong numbers to every user,');
    console.error('  and a signed artifact cannot be corrected without a new release.\n');
    process.exit(1);
  }
  console.error('    (--warn: continuing anyway)\n');
  return false;
}

function ok(msg) { console.log('  ✓ ' + msg); return true; }

if (!fs.existsSync(VENDORED)) {
  fail('no cheaper CLI vendored at node_modules/cheaper', 'run: npm install');
}
if (!fs.existsSync(REPO)) {
  // A published-dependency build is legitimate for CI that has no sibling checkout,
  // but it must be a deliberate choice rather than an accident, so say so loudly.
  console.log('  ! no sibling repo at ' + REPO);
  console.log('    bundling the installed copy as-is; version fingerprint below.');
}

// Reuse the CLI's own fingerprint implementation, so "same" means exactly what it
// means everywhere else in the project rather than a second, subtly different rule.
let hashDir;
try {
  ({ hashDir } = require(path.join(VENDORED, 'src', 'freshness')));
} catch (e) {
  fail('vendored CLI has no src/freshness.js — it predates staleness detection',
       'the bundle is from an old release; run: npm install');
}

const vPkg = require(path.join(VENDORED, 'package.json'));
console.log('\n  desktop bundle verification');
console.log('  vendored cheaper: ' + vPkg.version + '  (' + (fs.lstatSync(VENDORED).isSymbolicLink()
  ? 'symlinked to the working tree' : 'materialised copy') + ')');

let bad = false;
if (fs.existsSync(REPO)) {
  const rPkg = require(path.join(REPO, 'package.json'));
  if (rPkg.version !== vPkg.version) {
    bad = !fail(`version mismatch: bundle ${vPkg.version} vs repo ${rPkg.version}`, 'run: npm install');
  } else {
    ok('version matches the repo (' + rPkg.version + ')');
  }

  // Compare the parts that actually decide what a user sees. Whole-tree comparison
  // would flag node_modules and build noise, so this names the code that matters.
  const SUBTREES = [
    ['src', 'CLI source (pricing, peek, tagline)'],
    ['assets/gateway', 'bundled gateway'],
    ['assets/plugin', 'bundled plugin/skill/hooks'],
    ['bin', 'CLI entrypoint'],
  ];
  for (const [rel, what] of SUBTREES) {
    const a = hashDir(path.join(REPO, rel));
    const b = hashDir(path.join(VENDORED, rel));
    if (a && a === b) ok(`${what} matches  (${a})`);
    else bad = !fail(`${what} differs — repo=${a || 'missing'} bundle=${b || 'missing'}`,
                     'run: npm install');
  }
}

// The price catalog is the single highest-consequence file in the bundle, so assert on
// its CONTENT, not just its hash: a fingerprint proves "same as the repo", which is
// worthless if the repo itself is carrying a stale catalog into a release.
try {
  const { CATALOG_AS_OF, resolveModel } = require(path.join(VENDORED, 'src', 'peek', 'models'));
  const ageDays = Math.floor((Date.now() - Date.parse(CATALOG_AS_OF + 'T00:00:00Z')) / 86400000);
  console.log('  price catalog as of ' + CATALOG_AS_OF + '  (' + ageDays + ' days old)');
  if (ageDays > 45) {
    fail(`price catalog is ${ageDays} days old`,
         're-verify provider pricing and bump CATALOG_AS_OF before releasing');
  }
  // Guard the specific regression that started all of this.
  const opus = resolveModel('claude-opus-5');
  if (!opus || opus.in !== 5 || opus.out !== 25) {
    bad = !fail('claude-opus-5 does not price at $5/$25 in the bundle',
                'this is the shape of the 2.74x overstatement — do not ship');
  } else {
    ok('claude-opus-5 prices at $5/$25 (the 2.74x regression is absent)');
  }
} catch (e) {
  fail('could not read the bundled price catalog: ' + e.message);
}

if (!bad) console.log('\n  bundle is current — safe to build\n');
