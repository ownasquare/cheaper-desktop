'use strict';
// Why the window shows its "couldn't reach the gateway" page, in plain words (spec 009 T042, FR-070).
//
// The page names ONE of five causes, chosen only from facts the app itself observed (a spawn error code, a failed dependency step, a
// port that answers while no gateway of ours runs, an exit right after the start). It never reads the gateway's log file, so no log
// line, token or stack trace can reach the page. The log file's location is offered behind an info icon, shown with `~` for the home
// folder so that no user name appears on the page.
//
// Pure functions, no Electron, no file access: scripts/test-start-error.js runs them directly.

const path = require('path');

// First match wins; the LAST row also answers for anything not recognised ("an unknown fact gives the last row").
// The `when` tests are strict (`=== true`), so a string, a number or an object in a fact never matches by accident.
const CAUSES = [
  { id: 'python-missing', when: (f) => f.pythonMissing === true,
    says: 'Python is missing, so the gateway could not start.',
    next: 'Install Python 3, then press Retry.' },
  { id: 'parts-not-installed', when: (f) => f.depsFailed === true,
    says: 'The parts the gateway needs could not be installed.',
    next: 'Check that this computer is online, then press Retry.' },
  { id: 'port-in-use', when: (f) => f.portBusy === true,
    says: 'Another program is already using the connection the gateway needs.',
    next: 'Quit that program, then press Retry.' },
  { id: 'stopped-at-start', when: (f) => f.exitedEarly === true,
    says: 'The gateway started and stopped again right away.',
    next: 'Press Retry. If it stops again, the log file behind the info icon says why.' },
  { id: 'still-starting', when: () => true,
    says: 'The gateway is still starting.',
    next: 'Wait a moment, then press Retry.' },
];

function classify(facts) {
  const f = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
  for (const c of CAUSES) {
    let hit = false;
    try { hit = c.when(f); } catch { hit = false; }
    if (hit) return c;
  }
  return CAUSES[CAUSES.length - 1];
}

// A path with the home folder, or any other user's home folder, replaced by `~`. A path that is not a string gives ''.
function tildePath(p, home) {
  if (typeof p !== 'string' || !p) return '';
  let out = p;
  if (typeof home === 'string' && home) {
    const norm = (s) => s.replace(/[\\/]+$/, '');
    const h = norm(home);
    if (h && (out === h || out.startsWith(h + '/') || out.startsWith(h + '\\') || out.startsWith(h + path.sep))) out = '~' + out.slice(h.length);
  }
  // Any other user's folder (a different account, a network share) must not show a user name either.
  out = out.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~');
  return out;
}

// -> { id, sentence, next, logPath }   (logPath is '' when there is no log file to name)
function describe(facts, { home, logPath } = {}) {
  const c = classify(facts);
  return { id: c.id, sentence: c.says, next: c.next, logPath: tildePath(logPath, home) };
}

const CAUSE_IDS = CAUSES.map((c) => c.id);

module.exports = { classify, describe, tildePath, CAUSE_IDS };
