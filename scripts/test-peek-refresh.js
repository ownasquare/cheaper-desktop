'use strict';
// Plain-node tests for src/peek-refresh.js, src/peek-refresh-child.js and the main.js lines that use
// them (readiness gap G36): the scan must not run on the Electron main thread.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const { createPeekRefresher } = require('../src/peek-refresh');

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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-peekrefresh-'));
process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });

// ---- the refresher, with a fake child and a clock the test drives -----------------------------------
function rig(over) {
  const s = { spawns: [], inProcess: 0, logs: [], timers: [], killed: 0, priorities: [] };
  const refresher = createPeekRefresher(Object.assign({
    spawnFn: (bin, args, opts) => {
      const child = new EventEmitter();
      child.pid = 4000 + s.spawns.length;
      child.kill = () => { s.killed++; };
      s.spawns.push({ bin, args, opts, child });
      return child;
    },
    execPath: '/electron', childScript: '/app/src/peek-refresh-child.js', cliDir: '/cli', outFile: '/home/.cheaper/peek.json',
    inProcess: () => { s.inProcess++; },
    setTimeoutFn: (fn, ms) => { const h = { fn, ms, cleared: false, unref() {} }; s.timers.push(h); return h; },
    clearTimeoutFn: (h) => { h.cleared = true; },
    setPriorityFn: (pid, n) => s.priorities.push([pid, n]),
    log: (m) => s.logs.push(m),
  }, over || {}));
  return { r: refresher, s };
}

t('a refresh starts the child as Electron-as-Node with the cli folder and the output file, at low priority', () => {
  const { r, s } = rig();
  assert.strictEqual(r.run(), 'started');
  const sp = s.spawns[0];
  assert.strictEqual(sp.bin, '/electron');
  assert.deepStrictEqual(sp.args, ['/app/src/peek-refresh-child.js', '/cli', '/home/.cheaper/peek.json']);
  assert.strictEqual(sp.opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.strictEqual(sp.opts.stdio, 'ignore');
  assert.deepStrictEqual(s.priorities, [[4000, 10]]);
  assert.strictEqual(s.inProcess, 0, 'the scan ran on the calling thread');
});

t('a scan still running when the next tick arrives is skipped, and a finished one frees the slot', () => {
  const { r, s } = rig();
  r.run();
  assert.strictEqual(r.run(), 'skipped');
  assert.strictEqual(s.spawns.length, 1);
  s.spawns[0].child.emit('exit', 0, null);
  assert.strictEqual(r.isRunning(), false);
  assert.strictEqual(s.timers[0].cleared, true, 'the deadline timer outlived the child');
  assert.strictEqual(r.run(), 'started');
  assert.strictEqual(s.spawns.length, 2);
});

t('exit 2 (the scan itself failed) is retried at the next tick and never falls back to the main thread', () => {
  const { r, s } = rig();
  r.run();
  s.spawns[0].child.emit('exit', 2, null);
  assert.strictEqual(s.inProcess, 0);
  assert.strictEqual(r.isBroken(), false);
  assert.strictEqual(r.run(), 'started');
});

t('a deadline kills a child that is still scanning, and that is not a reason to scan on the main thread', () => {
  const { r, s } = rig({ timeoutMs: 1234 });
  r.run();
  assert.strictEqual(s.timers[0].ms, 1234);
  s.timers[0].fn();
  assert.strictEqual(s.killed, 1);
  assert.strictEqual(r.isRunning(), false);
  assert.strictEqual(s.inProcess, 0, 'a slow scan was moved onto the main thread');
  s.spawns[0].child.emit('exit', null, 'SIGKILL');          // the late exit event changes nothing
  assert.strictEqual(r.isBroken(), false);
  assert.strictEqual(r.run(), 'started');
});

t('exit 1, exit 3 or a spawn error means the child cannot run: fall back once, then stay on the old path', () => {
  for (const how of ['exit1', 'exit3', 'error']) {
    const { r, s } = rig();
    r.run();
    const c = s.spawns[0].child;
    if (how === 'exit1') c.emit('exit', 1, null);
    else if (how === 'exit3') c.emit('exit', 3, null);
    else c.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }));
    assert.strictEqual(s.inProcess, 1, how + ': no fallback');
    assert.strictEqual(r.isBroken(), true, how);
    assert.strictEqual(r.run(), 'in-process');
    assert.strictEqual(s.spawns.length, 1, how + ': it kept spawning a child that cannot run');
    assert.strictEqual(s.inProcess, 2);
  }
});

t('a spawn that throws falls back too, and an external kill (a signal) does not', () => {
  const thrower = rig({ spawnFn: () => { throw Object.assign(new Error('boom'), { code: 'EACCES' }); } });
  assert.strictEqual(thrower.r.run(), 'in-process');
  assert.strictEqual(thrower.s.inProcess, 1);
  const { r, s } = rig();
  r.run();
  s.spawns[0].child.emit('exit', null, 'SIGTERM');
  assert.strictEqual(r.isBroken(), false, 'quitting the app marked the child as broken');
  assert.strictEqual(s.inProcess, 0);
});

t('an error event after the exit is ignored (one outcome per child)', () => {
  const { r, s } = rig();
  r.run();
  s.spawns[0].child.emit('exit', 0, null);
  s.spawns[0].child.emit('error', new Error('late'));
  assert.strictEqual(s.inProcess, 0);
  assert.strictEqual(r.isBroken(), false);
});

t('createPeekRefresher without spawnFn or inProcess is a TypeError', () => {
  assert.throws(() => createPeekRefresher({}), TypeError);
  assert.throws(() => createPeekRefresher({ spawnFn: () => {} }), TypeError);
});

// ---- the real child script, under plain node ---------------------------------------------------------
// It is run the way the app runs it (a separate process, arguments in, exit code out); the only thing
// missing is Electron, so ELECTRON_RUN_AS_NODE and asar reading are NOT covered here.
const CHILD = path.join(__dirname, '..', 'src', 'peek-refresh-child.js');
function fakeCli(name, scanBody) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, 'src', 'peek'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'peek', 'index.js'), `exports.scan = function () { ${scanBody} };\n`);
  return dir;
}
const runChild = (cli, out) => spawnSync(process.execPath, [CHILD, cli, out], { encoding: 'utf8', timeout: 30000 });

t('the child writes the report through peek-disk: exit 0, no prompt word in the file, 0600', () => {
  const cli = fakeCli('ok', "return { totals: { calls: 2 }, harnesses: [{ key: 'claude-code', examples: [{ saved: 5, text: 'rename foo ZEBRAQUILL' }] }] };");
  const out = path.join(scratch, 'out', 'peek.json');
  const r = runChild(cli, out);
  assert.strictEqual(r.status, 0, r.stderr);
  const raw = fs.readFileSync(out, 'utf8');
  assert.ok(!raw.includes('ZEBRAQUILL'), 'prompt text reached peek.json through the child');
  assert.strictEqual(JSON.parse(raw).harnesses[0].examples[0].saved, 5);
  if (posix) assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
});

t('the child exits 2 when the scan throws and writes nothing', () => {
  const cli = fakeCli('throws', "throw new Error('corrupt transcript');");
  const out = path.join(scratch, 'out2', 'peek.json');
  assert.strictEqual(runChild(cli, out).status, 2);
  assert.ok(!fs.existsSync(out));
});

t('the child exits 3 when it cannot load the CLI engine or is given no arguments', () => {
  assert.strictEqual(runChild(path.join(scratch, 'does-not-exist'), path.join(scratch, 'x.json')).status, 3);
  assert.strictEqual(spawnSync(process.execPath, [CHILD], { encoding: 'utf8' }).status, 3);
});

// ---- main.js -----------------------------------------------------------------------------------------
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const fnBody = (name) => {
  const a = main.indexOf('function ' + name + '(');
  if (a < 0) return '';
  const b = main.indexOf('\nfunction ', a + 10);
  return main.slice(a, b < 0 ? undefined : b);
};

t('main.js refreshPeek hands the scan to the child; the old in-process scan is only the named fallback', () => {
  const b = fnBody('refreshPeek');
  assert.ok(b.length > 40, 'could not find refreshPeek: this test would pass over nothing');
  assert.ok(/peekRefresher\.run\(\)/.test(b), 'refreshPeek does not call peekRefresher.run()');
  assert.ok(!/\.scan\(/.test(b), 'refreshPeek still scans on the main thread');
  const inproc = fnBody('refreshPeekInProcess');
  assert.ok(/\.scan\(\{\}\)/.test(inproc), 'the fallback lost its scan');
  assert.ok(/inProcess:\s*refreshPeekInProcess/.test(main), 'the fallback is not wired into the refresher');
  assert.ok(/require\('\.\/src\/peek-refresh'\)/.test(main), 'main.js does not load src/peek-refresh');
  assert.ok(/childScript:\s*path\.join\(__dirname,\s*'src',\s*'peek-refresh-child\.js'\)/.test(main), 'the child script is not the one in src/');
});

Promise.all(pending).then(() => {
  if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
  console.log('\nall peek-refresh tests passed');
});
