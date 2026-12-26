#!/usr/bin/env node
'use strict';
// Plain-node tests of the Electron support gate (spec 009 T044 = 005 T029). No Electron, no install, no network.
// They test the gate's logic on made-up dates and on the saved schedule; they do NOT assert which version this repository pins
// (the gate itself, run in the release workflow, does that).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const C = require('./check-electron-support');
const schedule = JSON.parse(fs.readFileSync(path.join(__dirname, 'electron-support-schedule.json'), 'utf8'));
const root = path.join(__dirname, '..');

let failed = 0;
function t(name, fn) { try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); } }
const TODAY = '2026-12-26';

t('the saved schedule is well formed and names three stable majors with end dates', () => {
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(schedule.fetched));
  const latest = schedule.latestStableMajor;
  assert.ok(Number.isInteger(latest));
  for (const k of [latest, latest - 1, latest - 2]) assert.ok(schedule.majors[String(k)] && /^\d{4}-\d{2}-\d{2}$/.test(schedule.majors[String(k)].eol), 'end date for ' + k);
  assert.ok(schedule.latestStable.startsWith(latest + '.'));
});

t('31 fails (the version that was pinned), as a version and as a range', () => {
  for (const v of ['31.7.7', '^31.0.0', '31.0.0']) {
    const r = C.evaluate(v, schedule, TODAY);
    assert.strictEqual(r.ok, false, v);
    assert.ok(/not one of the latest three/.test(r.reasons.join(' ')), v + ': ' + r.reasons.join(' | '));
  }
});

t('the latest three stable majors pass while in support; the newest stable release is accepted', () => {
  for (const v of ['45.8.2', '^45.0.0', '44.13.3', '43.10.1']) assert.strictEqual(C.evaluate(v, schedule, TODAY).ok, true, v);
});

t('a version past its end date fails, the day after and not before', () => {
  assert.strictEqual(C.evaluate('43.10.1', schedule, '2027-01-05').ok, true, 'the end day itself is still supported');
  const late = C.evaluate('43.10.1', schedule, '2027-01-06');
  // the fixed schedule is also older than its limit by then only if the date is far; check the end-date reason by itself
  assert.strictEqual(late.ok, false);
  assert.ok(late.reasons.some((x) => /end of support on 2027-01-05/.test(x)), late.reasons.join(' | '));
  const own = Object.assign({}, schedule, { fetched: '2027-01-01' });
  assert.ok(C.evaluate('43.10.1', own, '2027-01-06').reasons.some((x) => /end of support/.test(x)));
});

t('a pre-release, a major newer than the saved schedule, an old major and garbage all fail', () => {
  assert.strictEqual(C.evaluate('46.0.0-beta.7', schedule, TODAY).ok, false);
  assert.strictEqual(C.evaluate('46.0.0', schedule, TODAY).ok, false);
  assert.ok(/newer than the latest stable/.test(C.evaluate('46.0.0', schedule, TODAY).reasons.join(' ')));
  assert.strictEqual(C.evaluate('42.11.18', schedule, TODAY).ok, false);
  for (const bad of ['', undefined, null, 'latest', '45', 'x.y.z', {}, [], 45]) assert.strictEqual(C.evaluate(bad, schedule, TODAY).ok, false, String(bad));
});

t('a schedule copy that is too old, empty or damaged makes the gate fail closed', () => {
  assert.strictEqual(C.evaluate('45.8.2', schedule, '2027-04-01').ok, true, 'positive control: 96 days old is still inside the 100-day limit');
  assert.strictEqual(C.evaluate('45.8.2', schedule, '2027-04-10').ok, false);
  assert.ok(/105 days old/.test(C.evaluate('45.8.2', schedule, '2027-04-10').reasons.join(' ')));
  for (const bad of [undefined, null, {}, [], 'x', { latestStableMajor: 45 }, { fetched: TODAY }, { fetched: TODAY, latestStableMajor: 46, majors: schedule.majors },
    { fetched: 'soon', latestStableMajor: 45, majors: schedule.majors }]) assert.strictEqual(C.evaluate('45.8.2', bad, TODAY).ok, false, JSON.stringify(bad));
  assert.strictEqual(C.evaluate('45.8.2', schedule, 'tomorrow').ok, false);
});

t('the command line exits 1 for 31 and 0 for a supported version, and says why', () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, 'check-electron-support.js'), ...a], { encoding: 'utf8' });
  const bad = run('--version', '31.7.7', '--today', TODAY);
  assert.strictEqual(bad.status, 1);
  assert.ok(/FAILED/.test(bad.stderr) && /31\.7\.7/.test(bad.stderr) && /latest three/.test(bad.stderr), bad.stderr);
  const good = run('--version', '45.8.2', '--today', TODAY);
  assert.strictEqual(good.status, 0, good.stderr);
  assert.ok(/OK/.test(good.stdout));
});

t('readPinned finds what this repository would install, and the release workflow runs the gate before any build', () => {
  const p = C.readPinned(root);
  assert.ok(typeof p.value === 'string' && /\d+\.\d+/.test(p.value), 'a version or range was found in ' + p.from);
  assert.ok(!p.from.startsWith('nothing'), p.from);
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  const gate = wf.indexOf('node scripts/check-electron-support.js');
  assert.ok(wf.indexOf('npm install') > 0, 'positive control: the install step was found');
  assert.ok(gate > wf.indexOf('npm install'), 'the gate runs after the install');
  assert.ok(gate < wf.indexOf('npm run ${{ matrix.script }}'), 'and before the first build');
});

t('this repository pins a supported Electron major, its lock agrees, and the mac minimum is macOS 13 (Electron 45 runs on Ventura and up)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const range = pkg.devDependencies.electron;
  assert.ok(C.evaluate(range, schedule, schedule.fetched).ok, 'package.json pin ' + range + ' is supported on the day the schedule was copied');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const locked = lock.packages['node_modules/electron'].version;
  assert.strictEqual(locked.split('.')[0], String(/(\d+)\./.exec(range)[1]), 'the lock resolves the same major as package.json');
  assert.ok(C.evaluate(locked, schedule, schedule.fetched).ok, 'locked ' + locked);
  const min = pkg.build.mac.minimumSystemVersion;
  assert.ok(/^\d+\.\d+(\.\d+)?$/.test(min) && Number(min.split('.')[0]) >= 13, 'mac minimumSystemVersion ' + min);
});

if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all electron-support tests passed');
