'use strict';
// What the main process may write to ~/.cheaper/peek.json (readiness gap G07, second half).
//
// The in-process scan returns example rows with `text`, a 90-character snippet of the user's own prompt.
// The window prints it from that live report (peek:scan), which is fine. The copy left on disk for the
// gateway's /peek route is not: the dashboard never reads a snippet, and product copy says Cheaper
// "classifies prompt text only", so the file must keep none.
//
// This mirrors cheaper-app cli/src/peek/persist.js on purpose and does not require it: the desktop
// loads whichever CLI build it finds, and an older build has no such module. Both are pinned to the
// same canary test, so a drift in either one fails a test in its own repository.

const fs = require('fs');
const path = require('path');

// The same names cheaper-app's emit.js refuses to send to analytics.
const PROMPT_KEYS = ['text', 'prompt', 'snippet'];

// A structural copy without PROMPT_KEYS at any depth. Never mutates its input.
function forDisk(value) {
  if (Array.isArray(value)) return value.map(forDisk);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const k of Object.keys(value)) {
    if (PROMPT_KEYS.includes(k)) continue;
    out[k] = forDisk(value[k]);
  }
  return out;
}

// Atomic and private: a temp file created 0600, then renamed over the target, so a reader (the gateway,
// or the CLI's own scrub) never sees half a file and an older 0644 copy is replaced by a 0600 one.
function writeReport(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(forDisk(report)), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

module.exports = { forDisk, writeReport, PROMPT_KEYS };
