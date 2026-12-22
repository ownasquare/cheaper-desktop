'use strict';
// Which Python dependency steps the desktop runs before it starts the gateway (readiness gap G06).
//
// It used to run `python -m pip install -r requirements.txt --quiet --break-system-packages` on EVERY
// gateway start, with its output discarded: a silent, unpinned install into the user's own
// interpreter at every launch, forced past PEP 668's "externally managed" guard whether or not that
// guard was in play, failing invisibly when offline. The CLI's own `installGatewayDeps`
// (cheaper-app/cli/src/gateway.js) already did it in the right order and this mirrors it:
//
//   1. If the gateway's imports already resolve, run NOTHING (the usual case after the first launch).
//   2. Otherwise a plain `pip install -r`.
//   3. Only if that fails, retry with --break-system-packages (a Homebrew or distro Python that
//      refuses a plain install), and say that it was needed.
//   4. If neither works, report the tail of pip's own stderr and let the start continue: the
//      uvicorn spawn then reports what is actually missing.
//
// The probe imports the three modules app.py needs at import time. Everything is async so a slow
// download never freezes the UI, and the returned handle can be cancelled by `stopGateway()`.

const { spawn } = require('child_process');

const IMPORT_CHECK = 'import fastapi, uvicorn, httpx';
const TAIL_BYTES = 400;

// One child process to completion. Resolves {status, stderr} and never rejects.
function runProc(spawnFn, cmd, args, track) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnFn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }); }
    catch (e) { return resolve({ status: null, stderr: String(e && e.message || e), spawnError: true }); }
    if (track) track(child);
    let err = '';
    if (child.stderr) child.stderr.on('data', (b) => { err = (err + b.toString('utf8')).slice(-TAIL_BYTES); });
    child.on('error', (e) => resolve({ status: null, stderr: String(e && e.message || e), spawnError: true }));
    child.on('close', (code, signal) => resolve({ status: code, signal, stderr: err }));
  });
}

// Starts the work now and returns { promise, kill }: `promise` resolves with
//   { satisfied, installed, usedBreakSystemPackages, cancelled, error }
// and never rejects; `kill()` stops the child that is running and any later step.
function ensureDeps({ python, requirementsFile, spawnFn = spawn }) {
  let current = null;
  let cancelled = false;
  const track = (c) => { current = c; };
  const promise = (async () => {
    const out = { satisfied: false, installed: false, usedBreakSystemPackages: false, cancelled: false, error: null };
    const probe = await runProc(spawnFn, python, ['-c', IMPORT_CHECK], track);
    if (cancelled) return Object.assign(out, { cancelled: true });
    if (probe.status === 0) return Object.assign(out, { satisfied: true });
    if (probe.spawnError) return Object.assign(out, { error: `could not run ${python}: ${probe.stderr}`.slice(0, 200) });

    const base = ['-m', 'pip', 'install', '-r', requirementsFile, '--quiet'];
    let r = await runProc(spawnFn, python, base, track);
    if (cancelled) return Object.assign(out, { cancelled: true });
    if (r.status === 0) return Object.assign(out, { installed: true });
    r = await runProc(spawnFn, python, [...base, '--break-system-packages'], track);
    if (cancelled) return Object.assign(out, { cancelled: true });
    if (r.status === 0) return Object.assign(out, { installed: true, usedBreakSystemPackages: true });
    return Object.assign(out, { error: `pip install failed (${r.status === null ? 'did not run' : 'exit ' + r.status}): ${r.stderr.trim()}`.slice(0, 300) });
  })();
  return {
    promise,
    kill() {
      cancelled = true;
      try { if (current && typeof current.kill === 'function') current.kill(); } catch { /* already gone */ }
    },
  };
}

module.exports = { ensureDeps, runProc, IMPORT_CHECK };
