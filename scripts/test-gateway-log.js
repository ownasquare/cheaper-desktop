'use strict';
// Plain-node tests for src/gateway-log.js and the main.js lines that use it (readiness gap G38): the
// desktop-started gateway used to run with stdio ignored, so a failed start left no diagnostics.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openGatewayLog, stdioFor } = require('../src/gateway-log');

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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-gwlog-'));
process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });

t('the log is created under a missing folder, opened for append, and written through the descriptor', () => {
  const file = path.join(scratch, 'a', 'b', 'desktop-gateway.log');
  const fd = openGatewayLog(file);
  assert.strictEqual(typeof fd, 'number');
  fs.writeSync(fd, 'one\n');
  fs.closeSync(fd);
  const fd2 = openGatewayLog(file);
  fs.writeSync(fd2, 'two\n');
  fs.closeSync(fd2);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'one\ntwo\n', 'reopening must append, never truncate');
});

t('the file is 0600 when created and an older 0644 copy is tightened', { skip: !posix }, () => {
  const file = path.join(scratch, 'old.log');
  fs.writeFileSync(file, 'previous\n', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  fs.closeSync(openGatewayLog(file));
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const fresh = path.join(scratch, 'fresh.log');
  fs.closeSync(openGatewayLog(fresh));
  assert.strictEqual(fs.statSync(fresh).mode & 0o777, 0o600);
});

t('a log that cannot be opened is "ignore", the old behaviour, and never throws', () => {
  const blocker = path.join(scratch, 'blocker');
  fs.writeFileSync(blocker, 'a file where a folder is needed');
  assert.strictEqual(openGatewayLog(path.join(blocker, 'x.log')), 'ignore');
  const s = stdioFor(path.join(blocker, 'x.log'));
  assert.strictEqual(s.stdio, 'ignore');
  assert.doesNotThrow(() => s.release());
});

t('stdioFor gives stdout and stderr the same descriptor, and release closes the parent\'s copy', () => {
  const file = path.join(scratch, 'stdio.log');
  const s = stdioFor(file);
  assert.ok(Array.isArray(s.stdio) && s.stdio[0] === 'ignore');
  assert.strictEqual(typeof s.stdio[1], 'number');
  assert.strictEqual(s.stdio[1], s.stdio[2]);
  const fd = s.stdio[1];
  fs.writeSync(fd, 'x');
  s.release();
  assert.throws(() => fs.writeSync(fd, 'y'), /EBADF|bad file descriptor/i, 'the descriptor must be closed after the spawn');
  assert.doesNotThrow(() => s.release(), 'a second release is harmless');
});

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
t('main.js sends the gateway output to desktop-gateway.log and turns the access log off', () => {
  assert.ok(/desktop-gateway\.log/.test(main), 'the log file is not named in main.js');
  const i = main.indexOf("'uvicorn'");
  assert.ok(i > 0);
  const near = main.slice(i - 80, i + 320);
  assert.ok(/'--no-access-log'/.test(near), 'uvicorn would log the dashboard token from the query string');
  assert.ok(/stdio:\s*gwLog\.stdio/.test(near), 'uvicorn is still spawned with stdio ignored');
  assert.ok(/gwLog\.release\(\)/.test(main), 'the parent keeps the log descriptor open');
});

Promise.all(pending).then(() => { if (failed) { console.log(failed + ' failed'); process.exit(1); } console.log('all ok'); });
