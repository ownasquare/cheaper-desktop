'use strict';
// The scan, run as its own process (readiness gap G36): `node peek-refresh-child.js <cliDir> <outFile>`.
//
// The desktop used to run `scan({})` on the Electron main thread at start-up and every 180 s. A scan
// reads up to 300 transcripts per harness, and while it runs the tray, the IPC handlers and the gateway
// health poll all wait. This script does the same scan in a child (the app starts it with
// ELECTRON_RUN_AS_NODE, as it already does for `runCli`) and writes the report itself through
// src/peek-disk.js, so no multi-megabyte report crosses a pipe and the main thread only reads an exit code.
//
// Exit codes are the contract with src/peek-refresh.js:
//   0  the report was written
//   2  the scan or the write threw: the script ran, so a retry at the next interval is reasonable
//   3  the script could not load what it needs (the CLI's peek engine, the module beside it, bad arguments)
//   1  not produced by this file: Node's own "could not run it" (a missing or unreadable script)

const path = require('path');

const [cliDir, outFile] = process.argv.slice(2);

let scan;
let writeReport;
try {
  if (!cliDir || !outFile) throw new Error('usage: peek-refresh-child <cliDir> <outFile>');
  ({ writeReport } = require('./peek-disk'));
  ({ scan } = require(path.join(cliDir, 'src', 'peek')));
  if (typeof scan !== 'function' || typeof writeReport !== 'function') throw new Error('peek engine has no scan()');
} catch {
  process.exit(3);
}

try {
  writeReport(outFile, scan({}));
  process.exit(0);
} catch {
  process.exit(2);
}
