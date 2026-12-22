'use strict';
// Plain-node tests for src/gateway-deps.js and the two main.js lines it replaced (readiness gaps G06
// and G07): no Electron, no network, no pip. Every child process is a fake that records its argv.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ensureDeps, IMPORT_CHECK } = require('../src/gateway-deps');

let failed = 0;
const pending = [];
function t(name, fn) {
  pending.push((async () => {
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
  })());
}

// A fake `spawn`: `script` maps a call (by its argv) to {status, stderr}; unmatched calls exit 0.
function fakeSpawn(calls, script) {
  return (cmd, args) => {
    calls.push({ cmd, args });
    const ch = new EventEmitter();
    ch.stderr = new EventEmitter();
    ch.killed = false;
    ch.kill = () => { ch.killed = true; };
    const r = script(cmd, args) || { status: 0, stderr: '' };
    if (!r.hang) {
      setImmediate(() => {
        if (r.stderr) ch.stderr.emit('data', Buffer.from(r.stderr));
        if (r.spawnError) ch.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        else ch.emit('close', r.status, null);
      });
    }
    return ch;
  };
}
const isProbe = (args) => args[0] === '-c';
const isPip = (args) => args.includes('pip');
const REQ = '/x/requirements.txt';

t('when the gateway imports already resolve, pip is NEVER run, however many times it starts', async () => {
  const calls = [];
  for (let i = 0; i < 3; i++) {
    const r = await ensureDeps({ python: 'python3', requirementsFile: REQ, spawnFn: fakeSpawn(calls, () => ({ status: 0 })) }).promise;
    assert.strictEqual(r.satisfied, true);
    assert.strictEqual(r.installed, false);
  }
  assert.strictEqual(calls.length, 3, 'one probe per start and nothing else');
  assert.ok(calls.every((c) => isProbe(c.args) && c.args[1] === IMPORT_CHECK));
  assert.ok(!calls.some((c) => isPip(c.args)), 'pip ran although the imports resolved');
});

t('a missing dependency gets a PLAIN pip install first, with no --break-system-packages', async () => {
  const calls = [];
  const r = await ensureDeps({ python: 'python3', requirementsFile: REQ,
    spawnFn: fakeSpawn(calls, (cmd, args) => (isProbe(args) ? { status: 1 } : { status: 0 })) }).promise;
  assert.strictEqual(r.installed, true);
  assert.strictEqual(r.usedBreakSystemPackages, false);
  const pips = calls.filter((c) => isPip(c.args));
  assert.strictEqual(pips.length, 1);
  assert.deepStrictEqual(pips[0].args, ['-m', 'pip', 'install', '-r', REQ, '--quiet']);
});

t('only when the plain install fails is the PEP 668 override tried, and the result says so', async () => {
  const calls = [];
  const r = await ensureDeps({ python: 'python3', requirementsFile: REQ,
    spawnFn: fakeSpawn(calls, (cmd, args) => {
      if (isProbe(args)) return { status: 1 };
      return args.includes('--break-system-packages') ? { status: 0 } : { status: 1, stderr: 'error: externally-managed-environment' };
    }) }).promise;
  assert.strictEqual(r.installed, true);
  assert.strictEqual(r.usedBreakSystemPackages, true);
  assert.strictEqual(calls.filter((c) => isPip(c.args)).length, 2);
});

t('when neither install works the result carries the tail of pip\'s own message, truncated, and nothing throws', async () => {
  const r = await ensureDeps({ python: 'python3', requirementsFile: REQ,
    spawnFn: fakeSpawn([], (cmd, args) => (isProbe(args) ? { status: 1 } : { status: 1, stderr: 'ERROR: no network '.repeat(100) })) }).promise;
  assert.strictEqual(r.installed, false);
  assert.match(r.error, /pip install failed \(exit 1\)/);
  assert.ok(r.error.length <= 300, 'the message must be bounded: ' + r.error.length);
});

t('a python that cannot run is reported once and pip is not attempted', async () => {
  const calls = [];
  const r = await ensureDeps({ python: 'python3', requirementsFile: REQ,
    spawnFn: fakeSpawn(calls, () => ({ spawnError: true })) }).promise;
  assert.match(r.error, /could not run python3/);
  assert.strictEqual(calls.length, 1);
});

t('kill() stops the running child and every later step', async () => {
  const calls = [];
  let child = null;
  const spawnFn = (cmd, args) => {
    calls.push({ cmd, args });
    child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null, 'SIGTERM')); };
    return child;                    // never exits by itself
  };
  const h = ensureDeps({ python: 'python3', requirementsFile: REQ, spawnFn });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(calls.length, 1);
  h.kill();
  const r = await h.promise;
  assert.strictEqual(r.cancelled, true);
  assert.strictEqual(child.killed, true);
  assert.strictEqual(calls.length, 1, 'a cancelled start must not go on to run pip');
});

// --- main.js: the regressions this change exists to prevent ---------------------------------------
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
t('main.js no longer runs pip by itself or carries --break-system-packages', () => {
  assert.ok(!/--break-system-packages/.test(main), 'the forced override is back in main.js');
  assert.ok(!/'pip'/.test(main), 'main.js spawns pip directly again');
  assert.ok(/require\('\.\/src\/gateway-deps'\)/.test(main), 'main.js does not use gateway-deps');
  assert.ok(/ensureDeps\(\{/.test(main), 'spawnGatewayProcess does not call ensureDeps');
});
// The 0600 write moved out of main.js into src/peek-disk.js with the prompt-text fix (G07, second half), so
// this follows it: main.js must hand the report to that module, and the module must create it 0600.
// scripts/test-peek-disk.js proves the behaviour (0600, an older 0644 copy replaced, no temp file left).
t('main.js writes peek.json through peek-disk, which creates it at mode 0600', () => {
  const i = main.indexOf("'peek.json'");
  assert.ok(i > 0, 'main.js no longer names peek.json: this test would pass over nothing');
  assert.ok(/peekDisk\.writeReport\(/.test(main.slice(i - 200, i + 200)), 'main.js does not write peek.json through peek-disk');
  const mod = fs.readFileSync(path.join(__dirname, '..', 'src', 'peek-disk.js'), 'utf8');
  assert.ok(/mode:\s*0o600/.test(mod), 'peek-disk creates the file without a mode argument');
  assert.ok(/chmodSync\(tmp,\s*0o600\)/.test(mod), 'peek-disk does not tighten the temp file');
});

Promise.all(pending).then(() => { if (failed) { console.log(failed + ' failed'); process.exit(1); } console.log('all ok'); });
