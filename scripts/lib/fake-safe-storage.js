'use strict';
// An Electron safeStorage stand-in that does REAL authenticated encryption (AES-256-GCM), so a test that says "the file holds no
// token in the clear" is a statement about real ciphertext. `options.available` and `options.backend` model the OS store.
const crypto = require('crypto');

function makeSafeStorage({ available = true, backend } = {}) {
  const key = crypto.randomBytes(32);
  const s = {
    isEncryptionAvailable: () => available,
    encryptString: (text) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]); },
    decryptString: (b) => { const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); },
  };
  if (backend) s.getSelectedStorageBackend = () => backend;
  return s;
}

module.exports = { makeSafeStorage };
