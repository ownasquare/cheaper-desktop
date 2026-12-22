'use strict';
// What `cheaper desktop` (in the cheaper-app CLI) hands this app at launch: the gateway
// port, recorded in ~/.cheaper/desktop.json, and the login-item switch in argv.
const fs = require('fs');
const os = require('os');
const path = require('path');

// CHEAPER_PORT, else the recorded port (an app started at login has no shell
// environment, so it could not find a gateway on a non-default port), else 8787.
function resolvePort({ env = process.env, home = os.homedir(), readFile = fs.readFileSync } = {}) {
  if (env.CHEAPER_PORT) return String(env.CHEAPER_PORT);
  try {
    const j = JSON.parse(readFile(path.join(home, '.cheaper', 'desktop.json'), 'utf8'));
    if (Number.isInteger(j.port) && j.port > 0 && j.port < 65536) return String(j.port);
  } catch { /* absent or unreadable */ }
  return '8787';
}

// true / false for --login-item=on / off; null when the flag is absent or anything else.
function loginItemFromArgv(argv = process.argv) {
  const a = argv.find((x) => x === '--login-item=on' || x === '--login-item=off');
  return a ? a.endsWith('=on') : null;
}

module.exports = { resolvePort, loginItemFromArgv };
