'use strict';
// ~/.cheaper/account/state.json: the one small local file the account layer keeps in the clear.
//
//   {"v":1,
//    "welcome":{"shownAt":"<iso>","outcome":null|"skipped"|"signed_in"|"closed"},
//    "account":{"id":null|"<opaque>","deviceId":null|"dev_..."},
//    "sync":{"enabled":false,"accountId":null,"consentedAt":null,"consentVersion":null,"sinceDay":null}}
//
// It holds no email and no token. The only identities in it are the opaque account id and the non-secret device id
// the server minted (re-presented on re-sign-in so history stays under one device). Directory 0700, file 0600,
// written to a temp name then renamed (atomic). S5: ANY failure here means no prompt: unknown is silent.

const path = require('path');
const { RE } = require('./contract');

const FILE = 'state.json';
const OUTCOMES = [null, 'skipped', 'signed_in', 'closed'];
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const blank = () => ({
  v: 1,
  welcome: { shownAt: null, outcome: null },
  account: { id: null, deviceId: null },
  sync: { enabled: false, accountId: null, consentedAt: null, consentVersion: null, sinceDay: null },
});

const isStr = (x) => typeof x === 'string' && x.length > 0 && x.length <= 80;
const nullOr = (x, ok) => x === null || ok(x);

// Closed shape: unknown keys, wrong types or an unknown version all mean "corrupt" and are never repaired.
function valid(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.v !== 1) return false;
  const keys = (o, want) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === want.slice().sort().join();
  if (!keys(s, ['v', 'welcome', 'account', 'sync'])) return false;
  const { welcome: w, account: a, sync: y } = s;
  if (!keys(w, ['shownAt', 'outcome']) || !isStr(w.shownAt) || !OUTCOMES.includes(w.outcome)) return false;
  if (!keys(a, ['id', 'deviceId']) || !nullOr(a.id, (x) => ID.test(x)) || !nullOr(a.deviceId, (x) => RE.deviceId.test(x))) return false;
  if (!keys(y, ['enabled', 'accountId', 'consentedAt', 'consentVersion', 'sinceDay'])) return false;
  return typeof y.enabled === 'boolean' && nullOr(y.accountId, (x) => ID.test(x)) && nullOr(y.consentedAt, isStr)
    && nullOr(y.consentVersion, (x) => Number.isInteger(x) && x >= 1) && nullOr(y.sinceDay, (x) => typeof x === 'string' && DAY.test(x));
}

function createState({ fs, dir, now }) {
  const file = path.join(dir, FILE);
  const stamp = () => (now ? now() : new Date()).toISOString();

  function read() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { return e && e.code === 'ENOENT' ? { kind: 'absent' } : { kind: 'error' }; }
    let obj;
    try { obj = JSON.parse(text); } catch { return { kind: 'corrupt' }; }
    return valid(obj) ? { kind: 'ok', state: obj } : { kind: 'corrupt' };
  }

  function write(obj) {
    if (!valid(obj)) throw new Error('refusing to write an invalid state');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
      throw e;
    }
  }

  // The first-run decision (design 7.3). Returns 'ask' only when the file was absent, the directory was writable,
  // `shownAt` was written, and the READ-BACK returned what was written. Everything else is 'skip'.
  function decideWelcome() {
    try {
      const r = read();
      if (r.kind !== 'absent') return { action: 'skip', why: r.kind === 'ok' ? 'already-shown' : r.kind };
      const s = blank();
      s.welcome.shownAt = stamp();
      write(s);
      const back = read();
      if (back.kind === 'ok' && back.state.welcome.shownAt === s.welcome.shownAt && back.state.welcome.outcome === null) {
        return { action: 'ask', why: 'first-run' };
      }
      return { action: 'skip', why: 'readback-mismatch' };
    } catch { return { action: 'skip', why: 'write-failed' }; }
  }

  // Change the file through `fn(copy)`. An absent file is created already marked as shown (an account made from the
  // dashboard needs no welcome afterwards). A corrupt or unreadable file is never repaired: returns false.
  function mutate(fn) {
    try {
      const r = read();
      let s;
      if (r.kind === 'absent') { s = blank(); s.welcome.shownAt = stamp(); s.welcome.outcome = 'signed_in'; }
      else if (r.kind === 'ok') s = JSON.parse(JSON.stringify(r.state));
      else return false;
      fn(s);
      write(s);
      return true;
    } catch { return false; }
  }

  // The first recorded outcome wins ('closed' never replaces 'skipped'); signing in is always recorded.
  const markOutcome = (outcome) => mutate((s) => { if (s.welcome.outcome === null || outcome === 'signed_in') s.welcome.outcome = outcome; });
  const get = () => { const r = read(); return r.kind === 'ok' ? r.state : null; };

  return { file, read, write, decideWelcome, mutate, markOutcome, get };
}

module.exports = { FILE, blank, valid, createState };
