#!/usr/bin/env node
'use strict';
// Sign-in building blocks, each driven for real: PKCE (RFC 7636 known answer), the one-shot loopback listener on a real
// socket, and (later sections) the client and the whole flow against scripts/lib/fake-account-server.js.

const fs = require('fs');
const http = require('http');
const path = require('path');
const assert = require('assert');
const R = path.resolve(__dirname, '..');
const pkce = require(path.join(R, 'src', 'account', 'pkce.js'));
const loopback = require(path.join(R, 'src', 'account', 'loopback.js'));
const K = require(path.join(R, 'src', 'account', 'contract.js'));

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
// A raw request that bypasses every account module (the harness is not the code under test).
function get(port, p, { method = 'GET', headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({}, headers); if (host) h.host = host;
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
}
const refused = (port) => get(port, '/callback').then(() => false, (e) => e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'));
const STATE = 'S'.repeat(43), CODE = 'C'.repeat(43);
const ok = (s = STATE, c = CODE) => '/callback?code=' + c + '&state=' + s;

(async () => {
  console.log('\n  PKCE (src/account/pkce.js)');
  await test('RFC 7636 appendix B: the known verifier gives the known challenge', () => {
    assert.strictEqual(pkce.challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    assert.notStrictEqual(pkce.challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXl'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
  await test('generate: a 32-byte verifier and state (43 characters each), independent, matching the contract shapes', () => {
    const g = pkce.generate();
    assert.ok(K.RE.codeVerifier.test(g.verifier) && g.verifier.length === 43);
    assert.ok(K.RE.state.test(g.state) && g.state.length === 43);
    assert.ok(K.RE.codeChallenge.test(g.challenge));
    assert.strictEqual(g.challenge, pkce.challengeOf(g.verifier));
    assert.notStrictEqual(g.verifier, g.state);
    assert.notStrictEqual(pkce.generate().verifier, g.verifier);
  });
  await test('a fixed random source gives a fixed, known answer (base64url of bytes 0..31)', () => {
    const rng = (n) => Buffer.from(Array.from({ length: n }, (_, i) => i));
    assert.strictEqual(pkce.randomToken(32, rng), 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
  });
  await test('safeEqual: equal, different, different length, non-string', () => {
    assert.ok(pkce.safeEqual('abc', 'abc')); assert.ok(!pkce.safeEqual('abc', 'abd')); assert.ok(!pkce.safeEqual('abc', 'abcd')); assert.ok(!pkce.safeEqual('1', 1 + 1));
  });

  console.log('\n  loopback listener (src/account/loopback.js, real sockets)');
  await test('binds 127.0.0.1 only, on a high OS-chosen port, and only while pending', async () => {
    const l = await loopback.start({ state: STATE });
    assert.ok(l.port >= K.LIMITS.loopbackPortMin && l.port <= K.LIMITS.loopbackPortMax);
    assert.ok(K.RE.loopbackRedirect.test('http://127.0.0.1:' + l.port + '/callback'));
    assert.strictEqual((await get(l.port, '/x')).status, 404, 'open while pending');
    l.close(); await l.result;
    assert.ok(await refused(l.port), 'closed after cancel: a late callback has nowhere to land');
  });
  await test('the first valid callback wins: it gets the static page, the code is returned, and the listener closes', async () => {
    const l = await loopback.start({ state: STATE });
    const r = await get(l.port, ok(), { host: '127.0.0.1:' + l.port });
    assert.strictEqual(r.status, 200);
    assert.ok(/return to Cheaper/.test(r.body) && !/<script/i.test(r.body) && !r.body.includes(CODE) && !r.body.includes(STATE));
    assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
    assert.strictEqual(r.headers['cache-control'], 'no-store');
    assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    assert.deepStrictEqual(await l.result, { ok: true, code: CODE });
    assert.ok(await refused(l.port), 'closed after success');
  });
  await test('anything but the exact callback gets an empty 404 and the listener STAYS OPEN: wrong path, method, state, keys, host, code shape', async () => {
    const l = await loopback.start({ state: STATE });
    const bad = [
      ['/', {}], ['/callback/', {}], ['/Callback?code=' + CODE + '&state=' + STATE, {}], ['/callbackx?code=' + CODE + '&state=' + STATE, {}],
      [ok('W'.repeat(43)), {}], [ok(STATE.slice(1)), {}], ['/callback?code=' + CODE, {}], ['/callback?state=' + STATE, {}], ['/callback', {}],
      [ok() + '&extra=1', {}], ['/callback?code=' + CODE + '&code=' + CODE + '&state=' + STATE, {}], ['/callback?code=short&state=' + STATE, {}],
      ['/callback?error=access_denied', {}], ['/callback?error=other&state=' + STATE, {}], [ok() + '#frag', {}],
      [ok(), { method: 'POST' }], [ok(), { method: 'PUT' }], [ok(), { method: 'HEAD' }], [ok(), { method: 'DELETE' }],
      [ok(), { host: 'evil.test' }], [ok(), { host: 'localhost:' + l.port }], [ok(), { host: '127.0.0.1:' + (l.port + 1) }],
    ];
    assert.ok(bad.length >= 20, 'non-empty companion');
    for (const [p, o] of bad) { const r = await get(l.port, p, o); assert.strictEqual(r.status, 404, p + ' ' + JSON.stringify(o)); assert.strictEqual(r.body, ''); }
    const good = await get(l.port, ok(), { host: '127.0.0.1:' + l.port });
    assert.strictEqual(good.status, 200, 'the real callback still works after every refusal');
    assert.deepStrictEqual(await l.result, { ok: true, code: CODE });
  });
  await test('the wrong-state knock does not end the sign-in; a second callback after the first is refused', async () => {
    const l = await loopback.start({ state: STATE });
    assert.strictEqual((await get(l.port, ok('X'.repeat(43)))).status, 404);
    const both = await Promise.allSettled([get(l.port, ok()), get(l.port, ok())]);
    const wins = both.filter((x) => x.status === 'fulfilled' && x.value.status === 200).length;
    const refusedTwin = both.filter((x) => (x.status === 'fulfilled' && x.value.status === 404) || (x.status === 'rejected' && /ECONNRESET|ECONNREFUSED/.test(String(x.reason && x.reason.code)))).length;
    assert.deepStrictEqual([wins, refusedTwin], [1, 1], 'exactly one request is honoured; the twin is refused or reset because the listener closed');
    assert.strictEqual((await l.result).ok, true);
  });
  await test('access_denied with the right state ends it as denied; with the wrong state it is ignored', async () => {
    const l = await loopback.start({ state: STATE });
    assert.strictEqual((await get(l.port, '/callback?error=access_denied&state=' + 'Z'.repeat(43))).status, 404);
    assert.strictEqual((await get(l.port, '/callback?error=access_denied&state=' + STATE)).status, 200);
    assert.deepStrictEqual(await l.result, { ok: false, reason: 'denied' });
    assert.ok(await refused(l.port));
  });
  await test('the timeout closes it: a fake timer fires, the result is "timeout", and nothing listens any more', async () => {
    let fire = null; const armed = [];
    const timers = { setTimeout: (fn, ms) => { fire = fn; armed.push(ms); return { unref() {} }; }, clearTimeout() {} };
    const l = await loopback.start({ state: STATE, timers });
    assert.deepStrictEqual(armed, [600000], 'ten minutes');
    fire();
    assert.deepStrictEqual(await l.result, { ok: false, reason: 'timeout' });
    assert.ok(await refused(l.port));
  });
  await test('cancel is idempotent and its reason is reported', async () => {
    const l = await loopback.start({ state: STATE });
    l.close('cancelled'); l.close('other');
    assert.deepStrictEqual(await l.result, { ok: false, reason: 'cancelled' });
  });
  await test('the code, state and verifier never reach a log: the module has no console, and a full run prints nothing', async () => {
    for (const f of ['loopback.js', 'pkce.js']) {
      const src = fs.readFileSync(path.join(R, 'src', 'account', f), 'utf8');
      assert.ok(src.length > 500 && !/console\./.test(src), f);
    }
    assert.ok(/console\./.test('console.log(x)'), 'positive control: the pattern matches');
    const seen = []; const orig = {};
    for (const k of ['log', 'info', 'warn', 'error', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a.join(' ')); }
    try { const l = await loopback.start({ state: STATE }); await get(l.port, ok()); await l.result; } finally { Object.assign(console, orig); }
    assert.deepStrictEqual(seen, []);
  });

  // ---- END-OF-TESTS (later sections are inserted above this line)
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account sign-in tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
