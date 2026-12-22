'use strict';
// The desktop-started gateway's log (readiness gap G38). It used to run with `stdio: 'ignore'`, so a
// failed start (a missing dependency, a port that was taken) left the tray saying "stopped" with no
// diagnostics at all. The CLI-started gateway already writes ~/.cheaper/gateway.log; this gives the
// desktop one of its own, `desktop-gateway.log`, for the same reasons and with the same care.
//
// 0600, because the file carries a service's output; the mode argument only applies when the file is
// CREATED, so an fchmod follows. It is opened for APPEND so `cheaper maintenance` can trim it in place
// (copy then truncate) without the gateway's descriptor going stale. The CALLER must also pass
// `--no-access-log` to uvicorn: its access log prints the request line including the query string, and
// the dashboard is reached as /dashboard?token=<secret>, so an access log is a token log.
//
// Failing to open the log must never stop the gateway: the answer is then 'ignore', exactly what the
// app did before this file existed.

const fs = require('fs');
const path = require('path');

// Returns a file descriptor (number) for stdout/stderr, or 'ignore'.
function openGatewayLog(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.fchmodSync(fd, 0o600); } catch { /* best effort: Windows has no modes */ }
    return fd;
  } catch { return 'ignore'; }
}

// The stdio array for the spawn, and a function to run afterwards that releases the parent's copy of
// the descriptor (the child keeps its own).
function stdioFor(file) {
  const fd = openGatewayLog(file);
  if (fd === 'ignore') return { stdio: 'ignore', release() {} };
  return { stdio: ['ignore', fd, fd], release() { try { fs.closeSync(fd); } catch { /* already closed */ } } };
}

module.exports = { openGatewayLog, stdioFor };
