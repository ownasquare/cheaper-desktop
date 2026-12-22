'use strict';
// Plain-node tests for src/gateway-external.js and the main.js lines that use it (readiness gap G25):
// a Cheaper gateway that this app did not start (the CLI's login item) must be adopted, not raced.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createExternalGateway } = require('../src/gateway-external');

let failed = 0;
const pending = [];
function t(name, fn) {
  pending.push((async () => {
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
  })());
}

// A clock the test drives: setInterval is replaced, so a tick is a function call, not a wait.
function rig(answers, over) {
  const state = { probes: 0, changes: 0, lost: 0, tick: null, cleared: 0 };
  const queue = answers.slice();
  const ext = createExternalGateway(Object.assign({
    probe: async () => { state.probes++; const a = queue.length ? queue.shift() : false; if (a instanceof Error) throw a; return a; },
    onChange: () => { state.changes++; },
    onLost: () => { state.lost++; },
    setIntervalFn: (fn) => { state.tick = fn; return { unref() {}, id: 1 }; },
    clearIntervalFn: () => { state.cleared++; state.tick = null; },
  }, over || {}));
  return { ext, state };
}

t('a Cheaper gateway already on the port is claimed, reported up, and announced once', async () => {
  const { ext, state } = rig([true]);
  assert.strictEqual(ext.isUp(), false);
  assert.strictEqual(await ext.claim(), true);
  assert.strictEqual(ext.isUp(), true);
  assert.strictEqual(state.changes, 1);
  assert.ok(state.tick, 'it is not being watched');
});

t('nothing on the port (or something that is not ours) is not claimed and nothing is watched', async () => {
  const { ext, state } = rig([false]);
  assert.strictEqual(await ext.claim(), false);
  assert.strictEqual(ext.isUp(), false);
  assert.strictEqual(state.changes, 0);
  assert.strictEqual(state.tick, null);
});

t('a probe that throws counts as "not ours", never as an unhandled rejection', async () => {
  const { ext } = rig([new Error('ECONNRESET')]);
  assert.strictEqual(await ext.claim(), false);
});

t('two overlapping claims share one probe', async () => {
  const { ext, state } = rig([true]);
  const [a, b] = await Promise.all([ext.claim(), ext.claim()]);
  assert.strictEqual(a, true); assert.strictEqual(b, true);
  assert.strictEqual(state.probes, 1);
  assert.strictEqual(state.changes, 1);
});

t('one missed probe is not a loss; two in a row are, and onLost fires exactly once', async () => {
  const { ext, state } = rig([true, /* ticks: */ false, true, false, false, false]);
  await ext.claim();
  await state.tick();                         // miss 1
  assert.strictEqual(ext.isUp(), true, 'one slow answer dropped a healthy gateway');
  await state.tick();                         // answers: the miss counter resets
  await state.tick();                         // miss 1 again
  assert.strictEqual(ext.isUp(), true);
  const tick = state.tick;
  await tick();                               // miss 2 -> lost
  assert.strictEqual(ext.isUp(), false);
  assert.strictEqual(state.lost, 1);
  assert.strictEqual(state.changes, 2, 'claimed once, lost once');
  assert.strictEqual(state.tick, null, 'the watcher kept running after the loss');
});

t('release forgets the gateway without firing onLost or onChange, and stops the watch', async () => {
  const { ext, state } = rig([true]);
  await ext.claim();
  ext.release();
  assert.strictEqual(ext.isUp(), false);
  assert.strictEqual(state.lost, 0);
  assert.strictEqual(state.changes, 1, 'release announced itself');
  assert.strictEqual(state.tick, null);
});

t('a probe that finishes after release does not resurrect or lose the gateway', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const lost = [];
  let tickFn = null;
  const ext = createExternalGateway({
    probe: async () => { n++; if (n === 1) return true; await gate; return false; },
    onLost: () => lost.push(1),
    setIntervalFn: (fn) => { tickFn = fn; return { unref() {} }; },
    clearIntervalFn: () => { tickFn = null; },
  });
  await ext.claim();
  const inFlight = tickFn();
  ext.release();
  release();
  await inFlight;
  assert.strictEqual(ext.isUp(), false);
  assert.strictEqual(lost.length, 0, 'onLost fired for a gateway that had been released');
});

t('the timer is unref\'d so it never keeps the app alive, and a missing probe is a TypeError', async () => {
  let unrefd = false;
  const ext = createExternalGateway({ probe: async () => true, setIntervalFn: () => ({ unref() { unrefd = true; } }), clearIntervalFn: () => {} });
  await ext.claim();
  assert.strictEqual(unrefd, true);
  assert.throws(() => createExternalGateway({}), TypeError);
});

// ---- main.js -------------------------------------------------------------------------------------
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const fnBody = (name) => {
  const a = main.indexOf('function ' + name + '(');
  if (a < 0) return '';
  const b = main.indexOf('\nfunction ', a + 10);
  return main.slice(a, b < 0 ? undefined : b);
};

t('main.js loads the module and builds the watcher with the app\'s own identity probe', () => {
  assert.ok(/require\('\.\/src\/gateway-external'\)/.test(main), 'main.js does not load src/gateway-external');
  assert.ok(/createExternalGateway\(\{[^}]*probe:\s*\(\)\s*=>\s*probeOwnGateway\(/.test(main.replace(/\n/g, ' ')), 'the probe is not probeOwnGateway');
});

t('isGatewayUp counts a claimed external gateway, so the tray does not read "stopped" beside a healthy one', () => {
  const b = fnBody('isGatewayUp');
  assert.ok(b.length > 20, 'could not find isGatewayUp: this test would pass over nothing');
  assert.ok(/externalGw\.isUp\(\)/.test(b), b);
});

t('startGateway still spawns synchronously (the account layer pins "gateway before window") and stands down for a claimed one', () => {
  const b = fnBody('startGateway');
  assert.ok(b.length > 100, 'could not find startGateway');
  assert.ok(/spawnGatewayProcess\(\)/.test(b), 'startGateway no longer spawns');
  assert.ok(!/claim/i.test(b), 'startGateway waits on a probe before it spawns: that moves the spawn behind the window');
  assert.ok(/externalGw\.isUp\(\)/.test(b), 'startGateway ignores a claimed external gateway');
});

t('when the gateway this app spawned exits, an external Cheaper gateway on the port is claimed', () => {
  const b = fnBody('spawnGatewayProcess');
  assert.ok(b.length > 200, 'could not find spawnGatewayProcess');
  const i = b.indexOf("gateway.on('exit'");
  assert.ok(i > 0, 'the exit handler is gone');
  assert.ok(/externalGw\.claim\(\)/.test(b.slice(i)), 'the exit handler does not look for an external gateway');
});

t('stopGateway leaves a gateway this app did not start alone, and the tray says so', () => {
  const b = fnBody('stopGateway');
  assert.ok(b.length > 50, 'could not find stopGateway');
  assert.ok(/externalGw\.isUp\(\)/.test(b), 'stopGateway does not check for an external gateway');
  assert.ok(/started outside this app/.test(main), 'the tray does not say the gateway was started outside the app');
  assert.ok(/enabled:\s*!ext/.test(main), 'the Stop item is not disabled for an external gateway');
});

Promise.all(pending).then(() => {
  if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
  console.log('\nall gateway-external tests passed');
});
