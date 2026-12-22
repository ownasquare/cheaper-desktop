'use strict';
// Plain-node tests for src/peek-disk.js and the main.js lines that use it (readiness gap G07, second
// half): ~/.cheaper/peek.json must keep no prompt text. The terminal view and this window print example
// snippets from the live scan; the file the gateway reads never did need them.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { forDisk, writeReport, PROMPT_KEYS } = require('../src/peek-disk');

let failed = 0;
const pending = [];
function t(name, a, b) {
  const opts = typeof a === 'function' ? {} : a;
  const fn = typeof a === 'function' ? a : b;
  pending.push((async () => {
    if (opts.skip) { console.log('skip ' + name); return; }
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
  })());
}
const posix = process.platform !== 'win32';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-peekdisk-'));
process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });

const CANARY = 'ZEBRAQUILL';
const report = () => ({
  totals: { calls: 2, dollarsSaved: 153 },
  harnesses: [{
    key: 'claude-code',
    examples: [{ from: 'opus', to: 'haiku', saved: 87, source: 'user', reason: 'simple/short request', text: `rename foo to bar ${CANARY}` }],
    examplesUnroutable: [{ saved: 0, text: CANARY }],
  }],
  nested: { deeper: [{ prompt: CANARY, kept: 1 }, { snippet: CANARY }] },
});

t('the instrument: the live report really carries the canary', () => {
  assert.ok(JSON.stringify(report()).includes(CANARY));
});

t('forDisk drops the prompt keys at any depth, keeps every other value, and never mutates its input', () => {
  const input = report();
  const before = JSON.stringify(input);
  const out = forDisk(input);
  assert.strictEqual(JSON.stringify(input), before, 'the live report was mutated: the window prints from it afterwards');
  assert.ok(!JSON.stringify(out).includes(CANARY), JSON.stringify(out));
  assert.deepStrictEqual(out, {
    totals: { calls: 2, dollarsSaved: 153 },
    harnesses: [{
      key: 'claude-code',
      examples: [{ from: 'opus', to: 'haiku', saved: 87, source: 'user', reason: 'simple/short request' }],
      examplesUnroutable: [{ saved: 0 }],
    }],
    nested: { deeper: [{ kept: 1 }, {}] },
  });
  assert.deepStrictEqual(forDisk({ a: 0, b: '', c: null, d: [1, 'x'] }), { a: 0, b: '', c: null, d: [1, 'x'] });
});

t('the forbidden key names are the ones cheaper-app refuses to send to analytics', () => {
  assert.deepStrictEqual(PROMPT_KEYS.slice().sort(), ['prompt', 'snippet', 'text']);
});

t('writeReport leaves no prompt word in the file, creates the folder, and keeps the other fields', () => {
  const file = path.join(scratch, 'a', 'b', 'peek.json');
  writeReport(file, report());
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes(CANARY), 'prompt text reached peek.json');
  const j = JSON.parse(raw);
  assert.strictEqual(j.totals.calls, 2);
  assert.strictEqual(j.harnesses[0].examples[0].saved, 87);
  assert.ok(!('text' in j.harnesses[0].examples[0]));
});

t('writeReport is 0600, replaces an older 0644 copy, and leaves no temp file behind', { skip: !posix }, () => {
  const dir = path.join(scratch, 'perm');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'peek.json');
  fs.writeFileSync(file, `{"text":"${CANARY}"}`, { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  writeReport(file, report());
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(CANARY), 'the older copy was not replaced');
  assert.deepStrictEqual(fs.readdirSync(dir), ['peek.json'], 'a temp file was left behind');
});

t('a failed write removes its temp file and rethrows', () => {
  const dir = path.join(scratch, 'fail');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'peek.json');
  fs.mkdirSync(target);                       // renaming a file over a directory fails on every platform
  assert.throws(() => writeReport(target, report()));
  assert.deepStrictEqual(fs.readdirSync(dir), ['peek.json'], 'the temp file was left behind');
});

// ---- main.js -----------------------------------------------------------------------------------
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const body = (() => {
  const a = main.indexOf('function refreshPeek()');
  const b = main.indexOf('app.whenReady()', a);
  return a >= 0 && b > a ? main.slice(a, b) : '';
})();

t('main.js refreshPeek writes the report through peek-disk, and never serialises the live report itself', () => {
  assert.ok(body.length > 100, 'could not find refreshPeek: this test would pass over nothing');
  assert.ok(/require\('\.\/src\/peek-disk'\)/.test(main), 'main.js does not load src/peek-disk');
  assert.ok(/peekDisk\.writeReport\(/.test(body), 'refreshPeek does not call peekDisk.writeReport');
  assert.ok(!/JSON\.stringify\(\s*report\s*\)/.test(body), 'refreshPeek still serialises the live report');
  assert.ok(!/writeFileSync\(/.test(body), 'refreshPeek still writes the file itself');
});

Promise.all(pending).then(() => {
  if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
  console.log('\nall peek-disk tests passed');
});
