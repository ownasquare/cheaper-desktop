'use strict';
// Runs the peek scan out of process, one at a time, with a deadline (readiness gap G36).
//
// `refreshPeek` used to scan every transcript synchronously on the Electron main thread, at start-up and
// every 180 s. This module starts src/peek-refresh-child.js instead and the caller only learns an exit
// code. Three properties are on trial in scripts/test-peek-refresh.js:
//   * never two at once: a scan still running when the next tick arrives is skipped, not stacked;
//   * a deadline: a child that has not finished in `timeoutMs` is killed, and that is NOT a reason to fall
//     back to scanning on the main thread (the corpus is big; doing it inline is the problem);
//   * no regression where the child cannot run at all (exit 1 or 3, a spawn error, a throwing spawn): the
//     refresh falls back to `inProcess` once and stays on it, which is exactly what the app did before.
// An exit code of 2 means the script ran and the scan itself failed: that is retried at the next tick.

function createPeekRefresher({
  spawnFn, execPath, childScript, cliDir, outFile, inProcess,
  timeoutMs = 5 * 60 * 1000, env = process.env,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, setPriorityFn = null,
  log = () => {},
} = {}) {
  if (typeof spawnFn !== 'function' || typeof inProcess !== 'function') {
    throw new TypeError('createPeekRefresher needs spawnFn and inProcess');
  }
  let running = false;
  let broken = false;

  const fallBack = (why) => {
    broken = true;
    log('peek refresh: the scan process cannot run (' + why + '); scanning in the app from now on');
    try { inProcess(); } catch { /* never let a peek failure interrupt the app */ }
  };

  function run() {
    if (running) return 'skipped';
    if (broken) { try { inProcess(); } catch { /* same */ } return 'in-process'; }
    let child;
    try {
      child = spawnFn(execPath, [childScript, cliDir, outFile], {
        env: Object.assign({}, env, { ELECTRON_RUN_AS_NODE: '1' }),
        stdio: 'ignore', windowsHide: true,
      });
    } catch (e) { fallBack(e && e.code || 'spawn threw'); return 'in-process'; }
    if (!child || typeof child.on !== 'function') { fallBack('no child process'); return 'in-process'; }
    running = true;
    // Low priority is a courtesy: a scan that finishes a little later costs nothing.
    if (setPriorityFn && child.pid > 0) { try { setPriorityFn(child.pid, 10); } catch { /* optional */ } }

    let settled = false;
    let timer = null;
    const done = () => { if (settled) return false; settled = true; running = false; if (timer) clearTimeoutFn(timer); return true; };

    timer = setTimeoutFn(() => {
      if (!done()) return;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      log('peek refresh: the scan took longer than ' + Math.round(timeoutMs / 1000) + ' s and was stopped');
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    child.on('error', (e) => { if (done()) fallBack(e && e.code || 'spawn error'); });
    child.on('exit', (code, signal) => {
      if (!done()) return;                       // the deadline already handled it
      if (code === 0) return;
      if (code === 2) { log('peek refresh: the scan failed; it will be retried'); return; }
      if (signal) return;                        // stopped from outside (quit, a kill): not evidence the child cannot run
      fallBack('exit code ' + code);
    });
    return 'started';
  }

  return { run, isRunning: () => running, isBroken: () => broken };
}

module.exports = { createPeekRefresher };
