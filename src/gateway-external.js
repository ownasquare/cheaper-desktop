'use strict';
// A gateway this app did not start (readiness gap G25).
//
// Port 8787 is shared by two supervisors: the desktop app, which spawns the gateway bundled in the app
// and records its pid in ~/.cheaper/desktop-gateway.pid, and the CLI's login item (`cheaper gateway
// serve`, or a hand-run `cheaper gateway start`), which runs ~/.cheaper/gateway. Whichever binds the
// port first serves it. The desktop used to adopt only a process named in its own pid file, so with the
// CLI's gateway already bound it spawned a second uvicorn that died on "address already in use", and
// the tray read "stopped" while a healthy Cheaper gateway answered the dashboard.
//
// This module is the small state machine for the other case. The app calls `claim()` when the gateway it
// just spawned exits: it asks whether a Cheaper gateway (the app's own identity probe, not "something
// answered") is already on the port and, if so, remembers it and watches it. It never spawns and never
// signals anything: the process is not this app's to stop. (The spawn deliberately stays first, so "the
// gateway starts before the window" holds as the account layer pins it; the cost is one short-lived
// uvicorn that loses the port race, which this change makes harmless instead of making it vanish.)
// When the watched gateway goes away for `lostAfter` probes in a row, `onLost` fires once so the app can
// start its own. One missed probe is not enough, because a gateway busy with a large request can be
// slow to answer for a moment.

function createExternalGateway({
  probe, intervalMs = 10000, lostAfter = 2,
  onChange = () => {}, onLost = () => {},
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  if (typeof probe !== 'function') throw new TypeError('createExternalGateway needs a probe function');
  let up = false;
  let timer = null;
  let claiming = null;
  let misses = 0;

  const ask = async () => { try { return !!(await probe()); } catch { return false; } };
  const unwatch = () => { if (timer) { clearIntervalFn(timer); timer = null; } };

  function watch() {
    if (timer) return;
    misses = 0;
    timer = setIntervalFn(async () => {
      const ours = await ask();
      if (!up) { unwatch(); return; }          // released while the probe was in flight
      if (ours) { misses = 0; return; }
      misses += 1;
      if (misses < lostAfter) return;
      up = false; unwatch();
      try { onChange(); } catch { /* a listener must not break the watcher */ }
      try { onLost(); } catch { /* same */ }
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();   // never keeps the app alive on its own
  }

  // true when a Cheaper gateway is already serving the port (and is now being watched).
  function claim() {
    if (up) return Promise.resolve(true);
    if (claiming) return claiming;
    claiming = (async () => {
      const ours = await ask();
      claiming = null;
      if (!ours) return false;
      up = true;
      watch();
      try { onChange(); } catch { /* same */ }
      return true;
    })();
    return claiming;
  }

  // Forget it without telling anyone; used when the app takes the port over itself.
  function release() { up = false; unwatch(); }

  return { claim, release, isUp: () => up };
}

module.exports = { createExternalGateway };
