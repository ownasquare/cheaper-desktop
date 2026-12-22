#!/usr/bin/env node
'use strict';
// The vault (src/account/vault.js): the device token is only ever on disk as safeStorage ciphertext, and when the OS store cannot
// protect it the session is memory-only with persisted:false. The fake safeStorage here does REAL authenticated encryption
// (AES-256-GCM), so "the file holds no token or email in the clear" is a statement about real ciphertext, not about a stub.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { createVault, shaped } = require('../src/account/vault');

const WIN = process.platform === 'win32';
const results = [];
function test(name, fn) {
  try { fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-vault-'));
let n = 0; const fresh = () => path.join(root, 'd' + (++n), '.cheaper', 'account');
const KEY = crypto.randomBytes(32);
function realStore(over) {
  return Object.assign({
    isEncryptionAvailable: () => true,
    encryptString: (s) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const ct = Buffer.concat([c.update(s, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]); },
    decryptString: (b) => { const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); },
  }, over || {});
}
const TOKEN = 'chd_' + 'Tok3n'.repeat(8) + 'abc';
const session = () => ({ v: 1, token: TOKEN, accountId: 'acc_Q1w2E3r4', email: 'someone.private@example.com', emailVerified: true, deviceId: 'dev_Z9x8C7v6B5n4M3a2' });
const everywhere = (buf, s) => [Buffer.from(s), Buffer.from(Buffer.from(s).toString('base64')), Buffer.from(Buffer.from(s).toString('hex'))].some((p) => buf.includes(p));

console.log('\n  vault (src/account/vault.js)');

test('the shape check accepts a real session and refuses a token that is not a device token', () => {
  assert.ok(shaped(session()));
  assert.ok(TOKEN.length === 47 && /^chd_[A-Za-z0-9_-]{43}$/.test(TOKEN), 'the fixture token has the real shape');
  for (const bad of [{ token: 'x' }, { email: '' }, { deviceId: 'nope' }, { emailVerified: 'yes' }, { v: 2 }]) assert.ok(!shaped(Object.assign(session(), bad)), JSON.stringify(bad));
});
test('with an OS store: persisted, ciphertext on disk, and no token, email, account id or device id in the clear, in base64 or in hex', () => {
  const dir = fresh(); const v = createVault({ safeStorage: realStore(), fs, dir });
  assert.deepStrictEqual(v.save(session()), { persisted: true });
  assert.strictEqual(v.persisted(), true);
  const bytes = fs.readFileSync(path.join(dir, 'session.enc'));
  assert.ok(bytes.length > 60, 'the file really holds ciphertext');
  for (const secret of [TOKEN, 'someone.private@example.com', 'someone.private', 'acc_Q1w2E3r4', 'dev_Z9x8C7v6B5n4M3a2', 'chd_']) assert.ok(!everywhere(bytes, secret), 'found ' + secret);
  assert.ok(everywhere(Buffer.from('xx' + TOKEN + 'yy'), TOKEN), 'positive control: the scan can see a planted token');
  assert.deepStrictEqual(fs.readdirSync(dir), ['session.enc'], 'nothing else is written');
});
test('a new process (a fresh vault object) reads the session back from the ciphertext', () => {
  const dir = fresh(); const store = realStore();
  createVault({ safeStorage: store, fs, dir }).save(session());
  assert.deepStrictEqual(createVault({ safeStorage: store, fs, dir }).load(), session());
});
test('the file is 0600 and the directory 0700 (POSIX only)', () => {
  if (WIN) { console.log('      skipped on win32: POSIX modes do not apply'); return; }
  const dir = fresh(); createVault({ safeStorage: realStore(), fs, dir }).save(session());
  assert.strictEqual(fs.statSync(path.join(dir, 'session.enc')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
});
test('without an OS store the session is memory-only: persisted:false, readable in this process, and NO file is written', () => {
  const cases = { 'unavailable': realStore({ isEncryptionAvailable: () => false }), 'basic_text backend (Linux)': realStore({ getSelectedStorageBackend: () => 'basic_text' }),
    'backend not yet known': realStore({ getSelectedStorageBackend: () => 'unknown' }), 'no safeStorage at all': undefined,
    'no isEncryptionAvailable': {}, 'availability check throws': realStore({ isEncryptionAvailable: () => { throw new Error('boom'); } }) };
  assert.ok(Object.keys(cases).length >= 6, 'non-empty companion');
  for (const [name, store] of Object.entries(cases)) {
    const dir = fresh(); const v = createVault({ safeStorage: store, fs, dir });
    assert.deepStrictEqual(v.save(session()), { persisted: false }, name);
    assert.strictEqual(v.persisted(), false, name);
    assert.deepStrictEqual(v.load(), session(), name + ': this process still has it');
    assert.ok(!fs.existsSync(path.join(dir, 'session.enc')), name + ': no plaintext file');
    assert.deepStrictEqual(createVault({ safeStorage: store, fs, dir }).load(), null, name + ': gone after a restart');
  }
  assert.ok(createVault({ safeStorage: realStore({ getSelectedStorageBackend: () => 'gnome_libsecret' }), fs, dir: fresh() }).persisted(), 'a real Linux backend is accepted');
});
test('a memory-only session replaces and removes a stale ciphertext file', () => {
  const dir = fresh(); createVault({ safeStorage: realStore(), fs, dir }).save(session());
  assert.ok(fs.existsSync(path.join(dir, 'session.enc')));
  createVault({ safeStorage: realStore({ isEncryptionAvailable: () => false }), fs, dir }).save(session());
  assert.ok(!fs.existsSync(path.join(dir, 'session.enc')));
});
test('a tampered, truncated, foreign or malformed file reads as signed out and is deleted', () => {
  for (const mutate of [(b) => { b[b.length - 1] ^= 1; return b; }, (b) => b.subarray(0, 20), () => Buffer.from('not ciphertext'), () => Buffer.alloc(0)]) {
    const dir = fresh(); const store = realStore(); createVault({ safeStorage: store, fs, dir }).save(session());
    const f = path.join(dir, 'session.enc'); fs.writeFileSync(f, mutate(Buffer.from(fs.readFileSync(f))));
    assert.strictEqual(createVault({ safeStorage: store, fs, dir }).load(), null);
    assert.ok(!fs.existsSync(f), 'the unusable file is removed');
  }
  const dir = fresh(); const store = realStore(); const f = path.join(dir, 'session.enc'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, store.encryptString(JSON.stringify({ v: 1, token: 'chd_short' })));
  assert.strictEqual(createVault({ safeStorage: store, fs, dir }).load(), null, 'valid ciphertext of the wrong shape');
});
test('a session of the wrong shape is refused before anything is written', () => {
  const dir = fresh(); const v = createVault({ safeStorage: realStore(), fs, dir });
  assert.deepStrictEqual(v.save({ token: TOKEN }), { persisted: false, refused: true });
  assert.ok(!fs.existsSync(dir)); assert.strictEqual(v.load(), null);
});
test('clear removes the memory copy and the file, and is idempotent', () => {
  const dir = fresh(); const store = realStore(); const v = createVault({ safeStorage: store, fs, dir }); v.save(session());
  v.clear(); v.clear();
  assert.strictEqual(v.load(), null); assert.ok(!fs.existsSync(path.join(dir, 'session.enc')));
  assert.strictEqual(createVault({ safeStorage: store, fs, dir }).load(), null);
});
test('a write that fails (read-only disk) leaves no temp file, reports persisted:false, and keeps the session in memory', () => {
  const dir = fresh(); fs.mkdirSync(dir, { recursive: true });
  const f = Object.assign({}, fs, { renameSync: () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); } });
  const v = createVault({ safeStorage: realStore(), fs: f, dir });
  assert.deepStrictEqual(v.save(session()), { persisted: false });
  assert.deepStrictEqual(fs.readdirSync(dir), []); assert.deepStrictEqual(v.load(), session());
});
test('a symlink where the file should be is never written through (POSIX only)', () => {
  if (WIN) { console.log('      skipped on win32: symlinks need privileges there'); return; }
  const dir = fresh(); fs.mkdirSync(dir, { recursive: true });
  const target = path.join(root, 'victim.txt'); fs.writeFileSync(target, 'keep me');
  fs.symlinkSync(target, path.join(dir, 'session.enc'));
  const v = createVault({ safeStorage: realStore(), fs, dir });
  assert.deepStrictEqual(v.save(session()), { persisted: false });
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep me');
  assert.strictEqual(v.load().token, TOKEN, 'memory still works');
});
test('the module never logs and never reads the gateway token', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'account', 'vault.js'), 'utf8');
  assert.ok(src.length > 1500 && !/console\./.test(src) && !/dash\.token/.test(src));
  assert.ok(/console\./.test('console.log(1)'), 'positive control');
});

fs.rmSync(root, { recursive: true, force: true });
console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account vault tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
process.exit(results.every(Boolean) ? 0 : 1);
