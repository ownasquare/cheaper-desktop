'use strict';
// Where the device token lives: Electron safeStorage ciphertext in ~/.cheaper/account/session.enc (mode 0600), main process only.
//
//  - If safeStorage cannot protect the secret (no OS store, or the Linux backend is the plain-text `basic_text`, or its backend is not
//    yet known) the session is kept in MEMORY ONLY and `persisted()` is false, so the dashboard prints its keychain notice. A plaintext
//    file is never written, and a stale ciphertext file is removed when a memory-only session replaces it.
//  - The ciphertext holds everything secret or personal about the session (token, email), so the clear-text state.json can stay free of both.
//  - A symlink where the file should be is refused; writes are temp-then-rename; a file that will not decrypt or parse is deleted and
//    reads as "signed out". Nothing here ever logs, and the token is never returned through the bridge (index.js passes only a view).

const path = require('path');
const { RE } = require('./contract');

const FILE = 'session.enc';
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function shaped(s) {
  return !!s && typeof s === 'object' && s.v === 1 && RE.deviceToken.test(s.token) && ID.test(s.accountId) && RE.deviceId.test(s.deviceId)
    && typeof s.email === 'string' && s.email.length > 0 && s.email.length <= 254 && typeof s.emailVerified === 'boolean';
}

function createVault({ safeStorage, fs, dir }) {
  const file = path.join(dir, FILE);
  let memory = null;

  function available() {
    try {
      if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) return false;
      if (typeof safeStorage.getSelectedStorageBackend === 'function') {
        const b = safeStorage.getSelectedStorageBackend();
        if (b === 'basic_text' || b === 'unknown') return false;
      }
      return true;
    } catch { return false; }
  }

  const unlink = () => { try { fs.unlinkSync(file); } catch { /* absent */ } };
  const isLink = () => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };

  // save(session) -> {persisted}. The memory copy is always kept; the ciphertext only when the OS store can protect it.
  function save(session) {
    if (!shaped(session)) return { persisted: false, refused: true };
    memory = Object.assign({}, session);
    if (!available() || isLink()) { if (!isLink()) unlink(); return { persisted: false }; }
    try {
      const cipher = safeStorage.encryptString(JSON.stringify(memory));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp');
      try { fs.writeFileSync(tmp, cipher, { mode: 0o600 }); fs.renameSync(tmp, file); }
      catch (e) { try { fs.unlinkSync(tmp); } catch { /* none */ } throw e; }
      return { persisted: true };
    } catch { return { persisted: false }; }
  }

  function load() {
    if (memory) return Object.assign({}, memory);
    if (!available() || isLink()) return null;
    let raw;
    try { raw = fs.readFileSync(file); } catch { return null; }
    try {
      const s = JSON.parse(safeStorage.decryptString(raw));
      if (shaped(s)) { memory = s; return Object.assign({}, s); }
    } catch { /* falls through: undecryptable or not JSON */ }
    unlink();
    return null;
  }

  function clear() { memory = null; if (!isLink()) unlink(); }
  return { save, load, clear, persisted: available, file };
}

module.exports = { FILE, createVault, shaped };
