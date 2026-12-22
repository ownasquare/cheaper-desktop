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

  console.log('\n  client against the fake account service (src/account/client.js, scripts/lib/fake-account-server.js)');
  const { createClient } = require(path.join(R, 'src', 'account', 'client.js'));
  const { createFakeAccountServer, createBlackhole } = require('./lib/fake-account-server');
  const fake = await createFakeAccountServer();
  const client = createClient({ base: fake.base });
  async function signIn({ email = 'a@example.com', deviceId, verified = false, platform = 'darwin', cl = client, srv = fake } = {}) {
    const g = pkce.generate();
    const l = await loopback.start({ state: g.state });
    const redirectUri = 'http://127.0.0.1:' + l.port + '/callback';
    const q = new URLSearchParams({ response_type: 'code', client_id: K.CLIENT_ID, redirect_uri: redirectUri, state: g.state, code_challenge: g.challenge, code_challenge_method: 'S256', screen_hint: 'login', platform });
    const b = await srv.browser.completeSignIn(srv.base + '/authorize?' + q, { email, verified });
    const r = await l.result;
    return { g, r, b, redirectUri, exchange: (over) => cl.exchange(Object.assign({ code: r.code, verifier: g.verifier, redirectUri, deviceId, platform }, over || {})) };
  }

  await test('a whole sign-in against the fake service: authorize, Allow, loopback, PKCE exchange', async () => {
    const s = await signIn();
    assert.strictEqual(s.b.ok, true); assert.strictEqual(s.r.ok, true);
    const t = await s.exchange();
    assert.strictEqual(t.ok, true);
    assert.deepStrictEqual(Object.keys(t).sort(), ['account', 'deviceId', 'ok', 'token']);
    assert.ok(K.RE.deviceToken.test(t.token) && K.RE.deviceId.test(t.deviceId));
    assert.deepStrictEqual(t.account, { id: t.account.id, email: 'a@example.com', emailVerified: false });
  });
  await test('the token request has exactly the contract keys; the device block is only {platform} the first time and carries no label', async () => {
    const s = await signIn(); await s.exchange();
    const j = fake.lastTokenRequest;
    assert.deepStrictEqual(Object.keys(j).sort(), K.TOKEN_REQUEST_KEYS.slice().sort());
    assert.deepStrictEqual(j.device, { platform: 'darwin' });
    assert.strictEqual(j.client_id, 'cheaper-desktop');
    assert.ok(!/label|host|name/i.test(JSON.stringify(j)));
    assert.deepStrictEqual(fake.lastAuthorizeParams.platform, 'darwin');
  });
  await test('re-sign-in presents the stored device id: the same account reuses the device (even after revoke); another account gets a new one', async () => {
    const first = await (await signIn({ email: 'same@example.com' })).exchange();
    assert.strictEqual((await client.revoke(first.token)).ok, true);
    const again = await (await signIn({ email: 'same@example.com', deviceId: first.deviceId })).exchange();
    assert.strictEqual(again.ok, true); assert.strictEqual(again.deviceId, first.deviceId, 'device row reused');
    assert.deepStrictEqual(fake.lastTokenRequest.device, { id: first.deviceId, platform: 'darwin' });
    assert.strictEqual((await client.me(again.token)).ok, true, 'the reactivated device works with its fresh token');
    const other = await (await signIn({ email: 'other@example.com', deviceId: first.deviceId })).exchange();
    assert.notStrictEqual(other.deviceId, first.deviceId, 'another account never inherits the device');
  });
  await test('the code is spent by ANY exchange attempt: a wrong verifier burns it, and the right one then fails', async () => {
    const s = await signIn();
    const bad = await s.exchange({ verifier: pkce.generate().verifier });
    assert.deepStrictEqual([bad.ok, bad.code], [false, 'invalid_grant']);
    const good = await s.exchange();
    assert.deepStrictEqual([good.ok, good.code], [false, 'invalid_grant'], 'spent');
  });
  await test('a wrong redirect and an expired code are refused', async () => {
    const s = await signIn();
    const r = await s.exchange({ redirectUri: 'http://127.0.0.1:' + (Number(/:(\d+)\//.exec(s.redirectUri)[1]) + 1) + '/callback' });
    assert.strictEqual(r.ok, false);
    const e = await signIn(); fake.clockSkew = 61000;
    try { assert.deepStrictEqual([(await e.exchange()).ok, (await e.exchange()).code], [false, 'invalid_grant']); } finally { fake.clockSkew = 0; }
  });
  await test('the client refuses to send what the contract does not allow: bad code, verifier, redirect', async () => {
    const before = fake.hits.length;
    for (const bad of [{ code: 'short' }, { verifier: 'short' }, { redirectUri: 'https://evil.test/callback' }, { redirectUri: 'http://127.0.0.1:80/callback' }, { redirectUri: 'http://localhost:5000/callback' }]) {
      const r = await client.exchange(Object.assign({ code: 'C'.repeat(43), verifier: 'V'.repeat(43), redirectUri: 'http://127.0.0.1:5000/callback', platform: 'darwin' }, bad));
      assert.deepStrictEqual([r.ok, r.code], [false, 'bad_request'], JSON.stringify(bad));
    }
    assert.strictEqual(fake.hits.length, before, 'nothing was sent');
  });
  await test('a deny in the browser reaches the app as "denied" and exchanges nothing', async () => {
    const g = pkce.generate(); const l = await loopback.start({ state: g.state });
    const redirectUri = 'http://127.0.0.1:' + l.port + '/callback';
    const q = new URLSearchParams({ response_type: 'code', client_id: K.CLIENT_ID, redirect_uri: redirectUri, state: g.state, code_challenge: g.challenge, code_challenge_method: 'S256' });
    await fake.browser.completeSignIn(fake.base + '/authorize?' + q, { decision: 'deny' });
    assert.deepStrictEqual(await l.result, { ok: false, reason: 'denied' });
  });
  await test('native routes refuse ANY Origin (apex, www, null, loopback) and the client never sends one; no response carries a CORS header', async () => {
    const t = await (await signIn()).exchange();
    for (const origin of ['https://cheaper.app', 'https://www.cheaper.app', 'null', fake.base, 'https://account.cheaper.app']) {
      for (const [m, p] of [['GET', '/api/v1/me'], ['POST', '/api/v1/revoke'], ['POST', '/api/v1/token'], ['PUT', '/api/v1/history/days'], ['GET', '/api/v1/history?from=2026-01-01&to=2026-01-02'], ['DELETE', '/api/v1/history']]) {
        const r = await fake.call(m, p, { origin, authorization: 'Bearer ' + t.token, 'content-type': 'application/json' }, m === 'GET' ? null : '{}');
        assert.strictEqual(r.status, 403, m + ' ' + p + ' with Origin ' + origin);
        assert.strictEqual(JSON.parse(r.body).error.code, 'forbidden_origin');
      }
    }
    const mine = fake.hits.slice(fake.hits.findIndex((h) => h.path === '/authorize'));
    assert.ok(mine.length > 5, 'non-empty companion');
    assert.ok(fake.hits.filter((h) => h.path.startsWith('/api/v1/') && h.origin === null).length > 0, 'the client\'s own calls carried no Origin');
    assert.ok(fake.hits.every((h) => h.cors === false), 'no access-control-* header on any response');
    assert.ok(fake.hits.every((h) => !h.hasCookie), 'no cookie was ever sent');
  });
  await test('/me, /revoke: the token travels only in the Authorization header; revoke is idempotent; a revoked token is "unauthorized"', async () => {
    const t = await (await signIn({ email: 'me@example.com', verified: true })).exchange();
    const me = await client.me(t.token);
    assert.deepStrictEqual([me.ok, me.account.email, me.account.emailVerified, me.deviceId], [true, 'me@example.com', true, t.deviceId]);
    assert.strictEqual((await client.revoke(t.token)).ok, true);
    assert.deepStrictEqual([(await client.me(t.token)).ok, (await client.me(t.token)).code], [false, 'unauthorized']);
    assert.strictEqual((await client.revoke(t.token)).code, 'unauthorized', 'a second revoke is unauthorized; callers treat it as success');
    assert.ok(fake.hits.every((h) => !h.path.includes('chd_')), 'no token in any path');
    assert.ok(fake.hits.filter((h) => h.path === '/api/v1/me').every((h) => h.hasAuth), 'the bearer is sent');
  });
  await test('a malformed token never leaves the machine', async () => {
    const n = fake.hits.length;
    for (const bad of ['', undefined, null, 'chd_short', 'Bearer x', 'chd_' + 'a'.repeat(44)]) assert.strictEqual((await client.me(bad)).code, 'unauthorized');
    assert.strictEqual(fake.hits.length, n);
  });

  console.log('\n  client robustness: extras ignored, malformed refused, every contract code, timeouts, history');
  const FAKE_TOKEN = 'chd_' + 'a'.repeat(43);
  const viaTamper = async (t, fn) => { fake.tamper = t; try { return await fn(); } finally { fake.tamper = {}; } };
  await test('extra response fields (plan, entitlements, tier, price, unknown, nested) are ignored and NEVER passed on (errata A1)', async () => {
    const s = await signIn();
    const t = await viaTamper({ mutate: (id, b) => Object.assign({}, b, { plan: 'saver', entitlements: ['x'], tier: 'pro', price: 19, extra: { a: 1 },
      account: Object.assign({}, b.account, { plan: 'saver', role: 'admin' }), device: Object.assign({}, b.device, { token: 'leak', tier: 'pro' }) }) }, () => s.exchange());
    assert.strictEqual(t.ok, true);
    assert.deepStrictEqual(Object.keys(t).sort(), ['account', 'deviceId', 'ok', 'token']);
    assert.deepStrictEqual(Object.keys(t.account).sort(), ['email', 'emailVerified', 'id']);
    assert.ok(!/saver|entitle|tier|price|admin|leak|"pro"/.test(JSON.stringify(t)), JSON.stringify(t));
  });
  await test('a response missing a field the client needs, or with a malformed one, is bad_response (never half-used)', async () => {
    const cases = {
      'no access_token': (b) => { delete b.access_token; }, 'short token': (b) => { b.access_token = 'chd_short'; }, 'wrong prefix': (b) => { b.access_token = 'xyz_' + 'a'.repeat(43); },
      'no account': (b) => { delete b.account; }, 'empty email': (b) => { b.account.email = ''; }, 'long email': (b) => { b.account.email = 'a'.repeat(300) + '@x.test'; },
      'newline email': (b) => { b.account.email = 'a@x.test\nBcc: z'; }, 'verified not boolean': (b) => { b.account.email_verified = 'yes'; },
      'bad device id': (b) => { b.device.id = 'x'; }, 'no device': (b) => { delete b.device; }, 'ok false inside a 200': (b) => { b.ok = false; },
    };
    assert.ok(Object.keys(cases).length >= 10, 'non-empty companion');
    for (const [name, change] of Object.entries(cases)) {
      const s = await signIn();
      const t = await viaTamper({ mutate: (id, b) => { const c = JSON.parse(JSON.stringify(b)); change(c); return c; } }, () => s.exchange());
      assert.deepStrictEqual([t.ok, t.code], [false, 'bad_response'], name);
      assert.ok(!('token' in t));
    }
  });
  await test('every contract error code comes through as itself, with retry_after when sent, and the server\'s sentence is never kept', async () => {
    const codes = Object.keys(K.ERRORS); assert.ok(codes.length >= 20);
    for (const code of codes) {
      const extra = code === 'rate_limited' ? { retry_after: 30 } : {};
      const r = await viaTamper({ raw: { status: K.ERRORS[code], headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: false, error: { code, message: 'SERVER SENTENCE' }, ...extra }) } }, () => client.me(FAKE_TOKEN));
      assert.strictEqual(r.code, code); assert.strictEqual(r.ok, false);
      assert.ok(!JSON.stringify(r).includes('SERVER SENTENCE'));
      if (code === 'rate_limited') assert.strictEqual(r.retryAfter, 30);
      assert.ok(K.messageFor(r.code).length > 5);
    }
  });
  await test('malformed answers are bad_response: unknown or missing code, wrong type, HTML, bad JSON, wrong status, a redirect (not followed), a 1.2 MB body', async () => {
    const J = { 'content-type': 'application/json' };
    const raws = {
      'unknown code': { status: 400, headers: J, body: '{"ok":false,"error":{"code":"made_up","message":"m"}}' }, 'no code': { status: 400, headers: J, body: '{"ok":false,"error":{}}' },
      'no error': { status: 400, headers: J, body: '{"ok":false}' }, 'html 200': { status: 200, headers: { 'content-type': 'text/html' }, body: '<p>hi</p>' },
      'bad json': { status: 200, headers: J, body: '{nope' }, 'array': { status: 200, headers: J, body: '[]' }, 'ok without fields': { status: 200, headers: J, body: '{"ok":true}' },
      'ok on a 500': { status: 500, headers: J, body: '{"ok":true,"account":{"id":"acc_x1","email":"a@b.test","email_verified":true},"device":{"id":"dev_12345678"}}' },
      'plain 401': { status: 401, headers: { 'content-type': 'text/plain' }, body: 'no' }, 'redirect': { status: 302, headers: { location: 'https://evil.test/', 'content-type': 'application/json' }, body: '{}' },
      'huge': { status: 200, headers: J, body: '{"ok":true,"pad":"' + 'x'.repeat(1200000) + '"}' },
    };
    for (const [name, raw] of Object.entries(raws)) {
      const n = fake.hits.length;
      const r = await viaTamper({ raw }, () => client.me(FAKE_TOKEN));
      assert.deepStrictEqual([r.ok, r.code], [false, 'bad_response'], name);
      assert.strictEqual(fake.hits.length, n + 1, name + ': exactly one request, the redirect is not followed');
    }
  });
  await test('a service that never answers is "timeout" within the deadline; a closed port is "network"; neither hangs the caller', async () => {
    const hole = await createBlackhole();
    const t0 = Date.now();
    const r = await createClient({ base: hole.base, timeoutMs: 300 }).me(FAKE_TOKEN);
    assert.deepStrictEqual([r.ok, r.code], [false, 'timeout']); assert.ok(Date.now() - t0 < 3000, 'prompt');
    const x = await createClient({ base: hole.base, timeoutMs: 300 }).exchange({ code: 'C'.repeat(43), verifier: 'V'.repeat(43), redirectUri: 'http://127.0.0.1:5000/callback', platform: 'darwin' });
    assert.strictEqual(x.code, 'timeout');
    await hole.close();
    const n = await createClient({ base: hole.base, timeoutMs: 300 }).health();
    assert.deepStrictEqual([n.ok, n.code], [false, 'network']);
  });
  await test('rate limiting is a contract answer with retryAfter, not a failure of the client', async () => {
    fake.rateLimit = 1;
    const r = await client.me(FAKE_TOKEN);
    assert.deepStrictEqual([r.ok, r.code, r.retryAfter], [false, 'rate_limited', 30]);
  });
  await test('history through the client: counts only, replace-the-day per device and basis, summed across devices per basis and never across bases', async () => {
    const day = (basis, calls, tokens, unpriced, d = '2026-12-20') => ({ day: d, scope: 'all', scope_key: '', basis, calls, tokens, unpriced_calls: unpriced });
    const payload = (days) => ({ schema: 1, client: { kind: 'desktop', version: '0.4.1' }, catalog: { digest: 'sha256:abc', as_of: '2026-12-01' }, days });
    const a = await (await signIn({ email: 'h@example.com', verified: true })).exchange();
    const b = await (await signIn({ email: 'h@example.com', verified: true })).exchange();
    assert.notStrictEqual(a.deviceId, b.deviceId, 'two devices');
    const rows = [day('measured', 12, 45678, 0), day('estimated', 3, 9000, 1)];
    assert.deepStrictEqual(await client.historyPut(a.token, payload(rows)), { ok: true, accepted: 2, rejected: [] });
    await client.historyPut(a.token, payload(rows)); // a repeat does not double
    await client.historyPut(b.token, payload([day('measured', 5, 100, 2)]));
    const g = await client.historyGet(a.token, '2026-12-01', '2026-12-31');
    assert.deepStrictEqual(g.days, [{ day: '2026-12-20', basis: 'estimated', calls: 3, tokens: 9000, unpriced_calls: 1 }, { day: '2026-12-20', basis: 'measured', calls: 17, tokens: 45778, unpriced_calls: 2 }]);
    await client.historyPut(a.token, payload([day('measured', 2, 2, 0)])); // replace, not add
    assert.strictEqual((await client.historyGet(a.token, '2026-12-01', '2026-12-31')).days.find((d) => d.basis === 'measured').calls, 7);
    assert.strictEqual((await client.historyDelete(a.token)).ok, true);
    assert.deepStrictEqual((await client.historyGet(a.token, '2026-12-01', '2026-12-31')).days, []);
  });
  await test('history is refused, never stripped: STRUCTURE faults are a 422 that stores nothing; out-of-range VALUES are listed while the good rows are accepted (the real Worker\'s split)', async () => {
    const t = await (await signIn({ email: 'v@example.com', verified: true })).exchange();
    const u = await (await signIn({ email: 'u@example.com', verified: false })).exchange();
    const row = (extra, over) => Object.assign({ day: '2026-12-20', scope: 'all', scope_key: '', basis: 'measured', calls: 1, tokens: 1, unpriced_calls: 0 }, over || {}, extra || {});
    const pl = (days, over) => Object.assign({ schema: 1, client: { kind: 'desktop', version: '0.4.1' }, catalog: { digest: 'sha256:abc', as_of: '2026-12-01' }, days }, over || {});
    const hundredAndOne = Array.from({ length: 101 }, (_, i) => row({}, { day: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 2))).toISOString().slice(0, 10), basis: i % 2 ? 'estimated' : 'measured' }));
    const structure = { 'usd key': pl([row({ usd: 1 })]), 'spent key': pl([row({ spent: 1 })]), 'prompt key': pl([row({ prompt_text: 'x' })]), 'tz key': pl([row({ tz: 'UTC' })]),
      'extra top key': pl([row()], { saved: 1 }), '101 rows': pl(hundredAndOne), 'duplicate day and basis': pl([row(), row()]), 'unparseable day': pl([row({}, { day: '2026-13-45' })]),
      'day is not a day': pl([row({}, { day: 'yesterday' })]), 'bad version': pl([row()], { client: { kind: 'desktop', version: 'one' } }), 'as_of not a date': pl([row()], { catalog: { digest: 'd', as_of: 'x' } }),
      'missing key in a row': pl([(() => { const r = row(); delete r.tokens; return r; })()]) };
    assert.ok(Object.keys(structure).length >= 12, 'non-empty companion');
    for (const [name, p] of Object.entries(structure)) assert.deepStrictEqual([name, (await client.historyPut(t.token, p)).code], [name, 'schema_rejected']);
    assert.strictEqual((await client.historyGet(t.token, '2026-01-01', '2026-12-31')).days.length, 0, 'a structure fault stored NOTHING');
    const values = { negative: row({}, { calls: -1 }), float: row({}, { tokens: 1.5 }), 'null count': row({}, { calls: null }), 'bad basis': row({}, { basis: 'both' }), 'bad scope': row({}, { scope: 'model' }), 'before 2020': row({}, { day: '2019-05-01' }), 'in the future': row({}, { day: '2999-01-01' }) };
    for (const [name, r] of Object.entries(values)) {
      const out = await client.historyPut(t.token, pl([row({}, { basis: 'estimated' }), r]));
      assert.deepStrictEqual([name, out.ok, out.accepted, out.rejected], [name, true, 1, [{ day: r.day, code: 'schema_rejected' }]], 'the good row is accepted and the bad one is listed');
    }
    assert.strictEqual((await client.historyPut(u.token, pl([row()]))).code, 'email_unverified');
    const raw = await fake.call('PUT', '/api/v1/history/days', { authorization: 'Bearer ' + t.token, 'content-type': 'application/json' }, '{not json');
    assert.strictEqual(JSON.parse(raw.body).error.code, 'schema_rejected', 'bad JSON is a structure fault');
  });
  await test('sign-out then sign-in then sync leaves the server totals unchanged (the stable device id, errata A4)', async () => {
    const pl = { schema: 1, client: { kind: 'desktop', version: '0.4.1' }, catalog: { digest: 'sha256:abc', as_of: '2026-12-01' }, days: [{ day: '2026-12-19', scope: 'all', scope_key: '', basis: 'measured', calls: 4, tokens: 40, unpriced_calls: 0 }] };
    const one = await (await signIn({ email: 'again@example.com', verified: true })).exchange();
    await client.historyPut(one.token, pl);
    const before = (await client.historyGet(one.token, '2026-12-01', '2026-12-31')).days;
    await client.revoke(one.token);
    const two = await (await signIn({ email: 'again@example.com', verified: true, deviceId: one.deviceId })).exchange();
    assert.strictEqual(two.deviceId, one.deviceId);
    await client.historyPut(two.token, pl);
    assert.deepStrictEqual((await client.historyGet(two.token, '2026-12-01', '2026-12-31')).days, before);
    const three = await (await signIn({ email: 'again@example.com', verified: true })).exchange(); // WITHOUT the stored id: a second device row
    await client.historyPut(three.token, pl);
    assert.strictEqual((await client.historyGet(three.token, '2026-12-01', '2026-12-31')).days[0].calls, 8, 'negative control: without the stored id the totals double');
  });

  // ---- END-OF-TESTS (later sections are inserted above this line)
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account sign-in tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  await fake.close();
  process.exit(results.every(Boolean) ? 0 : 1);
})();
