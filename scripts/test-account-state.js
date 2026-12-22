#!/usr/bin/env node
'use strict';
// G1: the decision table of design 7.3, driven through the real src/account/state.js and config.js against real
// temp directories, with a failing fs injected for the rows a real disk cannot be made to produce on every OS.
// S5: any state-file failure means NO welcome. Unknown is silent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createState, valid, blank } = require('../src/account/state');
const config = require('../src/account/config');

const WIN = process.platform === 'win32';
const results = [];
function test(name, fn) {
  try { fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-state-'));
let n = 0;
const fresh = () => { const home = path.join(root, 'h' + (++n)); fs.mkdirSync(home, { recursive: true }); return { home, dir: config.accountDir(home) }; };
const withFs = (over) => Object.assign({}, fs, over);
const err = (code) => Object.assign(new Error(code), { code });
const FILE = (dir) => path.join(dir, 'state.json');
const good = () => { const s = blank(); s.welcome.shownAt = '2026-12-21T00:00:00.000Z'; return s; };

console.log('\n  G1 welcome decision table (state.js, config.js)');

test('absent file + writable directory: ask, shownAt written and read back', () => {
  const { dir } = fresh();
  const d = createState({ fs, dir }).decideWelcome();
  assert.strictEqual(d.action, 'ask');
  const s = JSON.parse(fs.readFileSync(FILE(dir), 'utf8'));
  assert.strictEqual(s.v, 1); assert.ok(typeof s.welcome.shownAt === 'string'); assert.strictEqual(s.welcome.outcome, null);
});
test('the file is written before the screen is shown (so a crash with the window open never re-asks)', () => {
  const { dir } = fresh();
  const order = [];
  const f = withFs({ renameSync: (a, b) => { order.push('rename'); return fs.renameSync(a, b); }, readFileSync: (p, e) => { order.push('read'); return fs.readFileSync(p, e); } });
  createState({ fs: f, dir }).decideWelcome();
  assert.deepStrictEqual(order, ['read', 'rename', 'read'], 'absent probe, atomic write, read-back');
});
test('second launch with the file present: skip, file untouched', () => {
  const { dir } = fresh(); const st = createState({ fs, dir });
  assert.strictEqual(st.decideWelcome().action, 'ask');
  const before = fs.readFileSync(FILE(dir), 'utf8');
  assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip');
  assert.strictEqual(fs.readFileSync(FILE(dir), 'utf8'), before);
});
test('every outcome (skipped, signed_in, closed) keeps the prompt from coming back', () => {
  for (const outcome of ['skipped', 'signed_in', 'closed']) {
    const { dir } = fresh(); const st = createState({ fs, dir });
    assert.strictEqual(st.decideWelcome().action, 'ask');
    assert.ok(st.markOutcome(outcome));
    assert.strictEqual(st.get().welcome.outcome, outcome);
    assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip', outcome);
  }
});
test('the first recorded outcome wins, except that signing in is always recorded', () => {
  const { dir } = fresh(); const st = createState({ fs, dir }); st.decideWelcome();
  st.markOutcome('skipped'); st.markOutcome('closed');
  assert.strictEqual(st.get().welcome.outcome, 'skipped');
  st.markOutcome('signed_in');
  assert.strictEqual(st.get().welcome.outcome, 'signed_in');
});
test('corrupt, truncated, empty and wrong-shape files all mean skip, and are never repaired', () => {
  const bodies = ['{not json', '', '{"v":1', '[]', 'null', '{"v":2,"welcome":{"shownAt":"x","outcome":null},"account":{"id":null,"deviceId":null},"sync":{"enabled":false,"accountId":null,"consentedAt":null,"consentVersion":null,"sinceDay":null}}',
    JSON.stringify(Object.assign(good(), { extra: 1 })), JSON.stringify(Object.assign(good(), { welcome: { shownAt: null, outcome: null } })),
    JSON.stringify(Object.assign(good(), { welcome: { shownAt: 'x', outcome: 'maybe' } })), JSON.stringify(Object.assign(good(), { account: { id: null, deviceId: 'not-a-device' } }))];
  assert.ok(bodies.length >= 10, 'non-empty companion');
  for (const body of bodies) {
    const { dir } = fresh(); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(FILE(dir), body);
    assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip', body.slice(0, 40));
    assert.strictEqual(fs.readFileSync(FILE(dir), 'utf8'), body, 'never repaired');
  }
});
test('a good file passes the validator (the validator can say yes as well as no)', () => {
  assert.ok(valid(good()));
  const s = good(); s.account.deviceId = 'dev_Z9x8C7v6B5n4M3a2'; s.sync.enabled = true; s.sync.accountId = 'acc_Q1w2E3r4'; s.sync.sinceDay = '2026-12-21';
  assert.ok(valid(s));
});
test('read errors other than "absent" mean skip: EACCES, EIO, EISDIR', () => {
  for (const code of ['EACCES', 'EIO', 'EISDIR', 'EPERM']) {
    const { dir } = fresh();
    const f = withFs({ readFileSync: () => { throw err(code); } });
    assert.strictEqual(createState({ fs: f, dir }).decideWelcome().action, 'skip', code);
    assert.ok(!fs.existsSync(FILE(dir)), 'nothing was written after ' + code);
  }
});
test('a failed write (read-only home, full disk) means skip and leaves nothing behind', () => {
  for (const code of ['EROFS', 'ENOSPC', 'EACCES']) {
    const { dir } = fresh();
    const f = withFs({ writeFileSync: () => { throw err(code); } });
    assert.strictEqual(createState({ fs: f, dir }).decideWelcome().action, 'skip', code);
    assert.ok(!fs.existsSync(FILE(dir)));
    assert.deepStrictEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], 'no temp file left');
  }
});
test('a failed directory creation means skip (~/.cheaper is a plain file)', () => {
  const { home, dir } = fresh();
  fs.writeFileSync(path.join(home, '.cheaper'), 'not a directory');
  assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip');
});
test('a read-back that does not return what was written means skip', () => {
  const { dir } = fresh(); let reads = 0;
  const f = withFs({ readFileSync: (p, e) => { reads++; if (reads === 1) throw err('ENOENT'); return JSON.stringify(Object.assign(good(), { welcome: { shownAt: 'other', outcome: null } })); } });
  assert.strictEqual(createState({ fs: f, dir }).decideWelcome().action, 'skip');
  const g = withFs({ readFileSync: (p, e) => { reads++; throw err('ENOENT'); } });
  assert.strictEqual(createState({ fs: g, dir: fresh().dir }).decideWelcome().action, 'skip', 'file vanished after the write');
});
test('a really read-only directory means skip (skipped on win32 and when running as root)', () => {
  if (WIN || (process.getuid && process.getuid() === 0)) { console.log('      skipped: ' + (WIN ? 'win32 has no POSIX modes' : 'root ignores directory modes')); return; }
  const { home, dir } = fresh();
  fs.mkdirSync(dir, { recursive: true }); fs.chmodSync(dir, 0o500);
  try { assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip'); assert.ok(!fs.existsSync(FILE(dir))); }
  finally { fs.chmodSync(dir, 0o700); }
});
test('the file is 0600 and the directory 0700 (POSIX only)', () => {
  if (WIN) { console.log('      skipped on win32: POSIX modes do not apply'); return; }
  const { dir } = fresh(); createState({ fs, dir }).decideWelcome();
  assert.strictEqual(fs.statSync(FILE(dir)).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
});
test('writes are atomic: a temp name then a rename, and no temp file remains', () => {
  const { dir } = fresh(); const seen = [];
  const f = withFs({ writeFileSync: (p, ...r) => { seen.push(p); return fs.writeFileSync(p, ...r); }, renameSync: (a, b) => { seen.push('->' + b); return fs.renameSync(a, b); } });
  createState({ fs: f, dir }).decideWelcome();
  assert.ok(/\.tmp$/.test(seen[0]) && seen[1] === '->' + FILE(dir), JSON.stringify(seen));
  assert.deepStrictEqual(fs.readdirSync(dir), ['state.json']);
});
test('the state file holds no email and no token field, only opaque ids', () => {
  const { dir } = fresh(); const st = createState({ fs, dir }); st.decideWelcome();
  st.mutate((s) => { s.account.id = 'acc_Q1w2E3r4'; s.account.deviceId = 'dev_Z9x8C7v6B5n4M3a2'; });
  const text = fs.readFileSync(FILE(dir), 'utf8');
  assert.ok(!/email|token|chd_|@/i.test(text), text);
  assert.ok(/dev_Z9x8C7v6B5n4M3a2/.test(text), 'positive control: the device id is there');
});
test('a corrupt file is never mutated by sign-in or consent bookkeeping either', () => {
  const { dir } = fresh(); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(FILE(dir), '{broken');
  assert.strictEqual(createState({ fs, dir }).mutate((s) => { s.sync.enabled = true; }), false);
  assert.strictEqual(fs.readFileSync(FILE(dir), 'utf8'), '{broken');
});
test('an account made from the dashboard (no welcome yet) creates the file already marked as shown', () => {
  const { dir } = fresh(); const st = createState({ fs, dir });
  assert.ok(st.mutate((s) => { s.account.id = 'acc_x1'; }));
  assert.strictEqual(st.get().welcome.outcome, 'signed_in');
  assert.strictEqual(createState({ fs, dir }).decideWelcome().action, 'skip');
});

console.log('\n  config: base, kill switches (design 7.2, errata A3)');

test('the packaged base is the empty string (S10)', () => assert.strictEqual(config.PACKAGED_BASE, ''));
test('a packaged build with no override resolves to the empty base: nothing account-related', () => {
  assert.strictEqual(config.resolveBase({ env: {}, isPackaged: true }), '');
  assert.strictEqual(config.resolveBase({ env: {}, isPackaged: false }), '');
});
test('a packaged build ignores CHEAPER_ACCOUNT_BASE entirely', () => {
  assert.strictEqual(config.resolveBase({ env: { CHEAPER_ACCOUNT_BASE: 'https://account.cheaper.app' }, isPackaged: true }), '');
  assert.strictEqual(config.resolveBase({ env: { CHEAPER_ACCOUNT_BASE: 'http://127.0.0.1:8123' }, isPackaged: true }), '');
});
test('an unpackaged build honours exactly the production origin and loopback origins', () => {
  for (const ok of ['https://account.cheaper.app', 'http://127.0.0.1:8123', 'http://localhost:65535', 'http://localhost:1']) {
    assert.strictEqual(config.resolveBase({ env: { CHEAPER_ACCOUNT_BASE: ok }, isPackaged: false }), ok, ok);
  }
});
test('hostile or malformed overrides are treated as empty', () => {
  const bad = ['https://account.cheaper.app.evil.test', 'https://x@account.cheaper.app', 'https://account.cheaper.app:444', 'https://account.cheaper.app/',
    'https://account.cheaper.app/path', 'https://account.cheaper.app?x=1', 'https://account.cheaper.app#f', 'http://account.cheaper.app',
    'https://evil.test', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:80/x', 'http://127.0.0.1@evil.test:80',
    'http://localhost.evil.test:80', 'ftp://localhost:21', 'javascript:alert(1)', '<img src=x onerror=1>', ' https://account.cheaper.app', 'HTTPS://ACCOUNT.CHEAPER.APP'];
  assert.ok(bad.length >= 15, 'non-empty companion');
  for (const b of bad) assert.strictEqual(config.resolveBase({ env: { CHEAPER_ACCOUNT_BASE: b }, isPackaged: false }), '', b);
  assert.strictEqual(config.resolveBase({ env: { CHEAPER_ACCOUNT_BASE: 12345 }, isPackaged: false }), '');
});
test('kill switches: CHEAPER_ACCOUNT=0 and the disabled file; CHEAPER_NO_WELCOME bypasses only the welcome', () => {
  const { dir } = fresh();
  assert.strictEqual(config.killSwitch({ env: {}, fs, dir }), false);
  assert.strictEqual(config.killSwitch({ env: { CHEAPER_ACCOUNT: '0' }, fs, dir }), true);
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'disabled'), '');
  assert.strictEqual(config.killSwitch({ env: {}, fs, dir }), true);
  assert.strictEqual(config.noWelcome({ CHEAPER_NO_WELCOME: '1' }), true);
  assert.strictEqual(config.noWelcome({}), false);
  assert.strictEqual(config.killSwitch({ env: { CHEAPER_NO_WELCOME: '1' }, fs, dir: fresh().dir }), false);
});
test('platform enum matches the contract list', () => {
  assert.deepStrictEqual(['darwin', 'win32', 'linux', 'freebsd', ''].map(config.platformEnum), ['darwin', 'win32', 'linux', 'other', 'other']);
});

fs.rmSync(root, { recursive: true, force: true });
console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account state tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
process.exit(results.every(Boolean) ? 0 : 1);
