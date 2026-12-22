'use strict';
// PKCE S256 (RFC 7636) material for one sign-in. The verifier stays in the main process's memory for the length of
// one sign-in: it is never persisted, never logged, never put in an IPC payload or a URL, and is sent once in the body of
// the token exchange. `state` is a second independent 32-byte random value that binds the loopback callback to this attempt.

const crypto = require('crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = (bytes = 32, rng = crypto.randomBytes) => b64u(rng(bytes)); // 32 bytes -> 43 characters
const challengeOf = (verifier) => b64u(crypto.createHash('sha256').update(String(verifier), 'ascii').digest());

function generate(rng) {
  const verifier = randomToken(32, rng);
  const state = randomToken(32, rng);
  return { verifier, state, challenge: challengeOf(verifier) };
}

// Constant-time string comparison (length differences are not secret here: both sides are fixed-size tokens).
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { b64u, randomToken, challengeOf, generate, safeEqual };
