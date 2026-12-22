'use strict';
// A fake account service that implements the contract for real (docs/account/account-contract-v1.json), for the desktop tests only.
// Plain node http on 127.0.0.1. Nothing here is the real Worker; it is the strict side of the contract so the desktop client is
// proven against something that refuses what the real service would refuse:
//   - PKCE S256 is checked, the one-time code is SPENT BY ANY ATTEMPT (right or wrong), the redirect rule is the contract regex,
//   - native routes refuse ANY Origin header (so does every origin the web uses: apex, www, null), accept none, and send no CORS header,
//   - the token request has exactly the contract keys (device carries only id and platform), the label is built here,
//   - a re-presented device id of the same account is reused (even if revoked); another account's id mints a new device,
//   - history is a closed schema: forbidden key fragments, bad numbers, > 100 days are rejected, never stripped.
// `tamper` lets a test change what the server answers; `hits` records every request the client made.

const http = require('http');
const crypto = require('crypto');
const K = require('../../src/account/contract');

const rawRequest = http.request.bind(http); // captured at load, before any test patches http.request (the harness is not the code under test)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rnd = (n) => crypto.randomBytes(n).toString('base64url');
const isInt = (x) => Number.isSafeInteger(x) && x >= 0;
const ENV = (code, extra) => Object.assign({ ok: false, error: { code, message: 'x' } }, extra || {});

async function createFakeAccountServer(opts = {}) {
  const o = Object.assign({ now: () => Date.now() }, opts);
  const S = { accounts: new Map(), codes: new Map(), devices: new Map(), tokens: new Map(), history: new Map(), hits: [], tamper: {}, rateLimit: 0, clockSkew: 0 };
  const now = () => o.now() + S.clockSkew;
  let base = '';

  function ensureAccount(email, { verified = false } = {}) {
    let a = S.accounts.get(email);
    if (!a) { a = { id: 'acc_' + rnd(12), email, verified, created: new Date(now()).toISOString() }; S.accounts.set(email, a); }
    a.verified = verified || a.verified;
    return a;
  }
  const acctJson = (a) => ({ id: a.id, email: a.email, email_verified: a.verified, created_at: a.created });

  function send(res, status, body, extraHeaders) {
    const h = Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, extraHeaders || {});
    res.writeHead(status, h); res.end(JSON.stringify(body));
  }
  const fail = (res, code, extra) => send(res, K.ERRORS[code], ENV(code, extra), code === 'rate_limited' ? { 'retry-after': '30' } : {});

  function readBody(req, limit) {
    return new Promise((resolve) => {
      let size = 0; const chunks = []; let tooBig = false;
      req.on('data', (d) => { size += d.length; if (size > limit) tooBig = true; else chunks.push(d); });
      req.on('end', () => resolve({ tooBig, text: Buffer.concat(chunks).toString('utf8') }));
    });
  }
  function bearer(req) {
    const m = /^Bearer (chd_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    const dev = m && S.tokens.get(sha(m[1]));
    if (!dev || dev.revoked || dev.expires < now()) return null;
    return dev;
  }

  function checkClosed(obj, keys) { return obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).sort().join() === keys.slice().sort().join(); }
  const FORBID = K.HISTORY.forbiddenKeyFragments;
  function forbiddenKey(obj, trail) {
    if (Array.isArray(obj)) return obj.some((x) => forbiddenKey(x));
    if (!obj || typeof obj !== 'object') return false;
    return Object.keys(obj).some((k) => FORBID.some((f) => k.toLowerCase().includes(f)) || forbiddenKey(obj[k]));
  }

  async function native(req, res, u) {
    const route = Object.entries(K.ROUTES).find(([, r]) => r.method === req.method && r.path === u.pathname);
    if (!route) return fail(res, 'not_found');
    const id = route[0];
    if ('origin' in req.headers) return fail(res, 'forbidden_origin'); // any Origin at all, whatever its value
    if (S.rateLimit > 0 && id !== 'health') { S.rateLimit--; return fail(res, 'rate_limited', { retry_after: 30 }); }
    if (S.tamper.hang) return; // never answers
    const t = S.tamper;
    const out = (status, body, h) => send(res, status, t.mutate ? t.mutate(id, body) || body : body, h);
    if (t.raw) { res.writeHead(t.raw.status || 200, t.raw.headers || {}); return res.end(t.raw.body === undefined ? '' : t.raw.body); }
    if (id === 'health') return out(200, { ok: true, name: 'cheaper-account', commit: 'fake', environment: 'test' });

    if (id === 'token') {
      const b = await readBody(req, K.LIMITS.nativeBodyBytes);
      if (b.tooBig) return fail(res, 'payload_too_large');
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return fail(res, 'unsupported_media_type');
      let j; try { j = JSON.parse(b.text); } catch { return fail(res, 'bad_request'); }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return fail(res, 'bad_request');
      const keys = Object.keys(j);
      if (keys.some((k) => !K.TOKEN_REQUEST_KEYS.includes(k)) || K.TOKEN_REQUEST_KEYS.filter((k) => k !== 'device').some((k) => !(k in j))) return fail(res, 'bad_request');
      S.lastTokenRequest = j;
      if (j.device !== undefined && (!j.device || typeof j.device !== 'object' || Object.keys(j.device).some((k) => !K.TOKEN_DEVICE_KEYS.includes(k))
        || (j.device.id !== undefined && !K.RE.deviceId.test(j.device.id)) || (j.device.platform !== undefined && !K.PLATFORMS.includes(j.device.platform)))) return fail(res, 'bad_request');
      if (j.grant_type !== 'authorization_code' || !K.RE.code.test(j.code) || !K.RE.codeVerifier.test(j.code_verifier)) return fail(res, 'bad_request');
      const stored = S.codes.get(sha(j.code));
      S.codes.delete(sha(j.code)); // spent by ANY exchange attempt, right or wrong
      if (!stored || stored.expires < now()) return fail(res, 'invalid_grant');
      if (j.client_id !== K.CLIENT_ID) return fail(res, 'invalid_client');
      if (j.redirect_uri !== stored.redirect || !K.RE.loopbackRedirect.test(j.redirect_uri)) return fail(res, 'invalid_redirect');
      const challenge = crypto.createHash('sha256').update(j.code_verifier, 'ascii').digest('base64url');
      if (challenge !== stored.challenge) return fail(res, 'invalid_grant');
      const acct = [...S.accounts.values()].find((a) => a.id === stored.accountId);
      const want = j.device && j.device.id;
      let dev = want && S.devices.get(want);
      if (!dev || dev.accountId !== acct.id) { dev = { id: 'dev_' + rnd(12), accountId: acct.id, created: now() }; S.devices.set(dev.id, dev); }
      const platform = (j.device && j.device.platform) || 'other';
      Object.assign(dev, { revoked: false, platform, label: 'Cheaper Desktop on ' + ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[platform] || 'this computer'), expires: now() + K.LIMITS.deviceExpiresInSeconds * 1000, lastSeen: now() });
      if (dev.tokenHash) S.tokens.delete(dev.tokenHash);
      const token = 'chd_' + rnd(32);
      dev.tokenHash = sha(token); S.tokens.set(dev.tokenHash, dev);
      S.lastToken = token;
      return out(200, { ok: true, token_type: 'Bearer', access_token: token, expires_in: K.LIMITS.deviceExpiresInSeconds, account: acctJson(acct),
        device: { id: dev.id, label: dev.label, client: K.CLIENT_ID } });
    }

    const dev = bearer(req);
    if (!dev) return fail(res, 'unauthorized');
    const acct = [...S.accounts.values()].find((a) => a.id === dev.accountId);
    dev.lastSeen = now();
    if (id === 'me') return out(200, { ok: true, account: acctJson(acct), device: { id: dev.id, label: dev.label, client: K.CLIENT_ID, last_seen_at: new Date(dev.lastSeen).toISOString() } });
    if (id === 'revoke') { dev.revoked = true; return out(200, { ok: true }); }
    if (id === 'history_delete') { for (const k of [...S.history.keys()]) if (k.startsWith(acct.id + '|')) S.history.delete(k); return out(200, { ok: true }); }
    if (id === 'history_get') {
      const from = u.searchParams.get('from'), to = u.searchParams.get('to');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return fail(res, 'bad_request');
      const sum = new Map();
      for (const [k, v] of S.history) {
        const [aid, , day, basis] = k.split('|');
        if (aid !== acct.id || day < from || day > to) continue;
        const key = day + '|' + basis; const s = sum.get(key) || { day, basis, calls: 0, tokens: 0, unpriced_calls: 0 };
        s.calls += v.calls; s.tokens += v.tokens; s.unpriced_calls += v.unpriced_calls; sum.set(key, s);
      }
      return out(200, { ok: true, days: [...sum.values()].sort((a, b) => (a.day + a.basis < b.day + b.basis ? -1 : 1)) });
    }
    if (id === 'history_put') {
      if (!acct.verified) return fail(res, 'email_unverified');
      const b = await readBody(req, K.LIMITS.historyBodyBytes);
      if (b.tooBig) return fail(res, 'payload_too_large');
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return fail(res, 'unsupported_media_type');
      // Mirrors the real Worker (workers/account/src/history.mjs, read 2026-12-21): STRUCTURE faults (bad JSON, unknown or forbidden key, bad envelope,
      // an unparseable day, a duplicate day/basis, more than 100 ROWS) answer 422 schema_rejected and store NOTHING; out-of-range VALUES on an otherwise
      // well-formed row (scope, basis, counts, a day before 2020 or in the future) are listed in `rejected` while the good rows are accepted.
      let j; try { j = JSON.parse(b.text); } catch { return fail(res, 'schema_rejected'); }
      S.lastHistoryBody = b.text;
      const real = (s) => { if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; const t = new Date(s + 'T00:00:00Z'); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s; };
      if (!checkClosed(j, K.HISTORY.payloadKeys) || forbiddenKey(j) || j.schema !== 1 || !checkClosed(j.client, K.HISTORY.clientKeys) || !['desktop', 'cli'].includes(j.client.kind)
        || typeof j.client.version !== 'string' || j.client.version.length > 40 || !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]{1,32})?$/.test(j.client.version)
        || !checkClosed(j.catalog, K.HISTORY.catalogKeys) || typeof j.catalog.digest !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(j.catalog.digest) || !real(j.catalog.as_of)
        || !Array.isArray(j.days) || j.days.length > K.LIMITS.historyMaxDays) return fail(res, 'schema_rejected');
      const accepted = []; const rejected = []; const seen = new Set(); const limitDay = new Date(now() + K.LIMITS.historyMaxFutureDays * 86400000).toISOString().slice(0, 10);
      for (const d of j.days) {
        if (!checkClosed(d, K.HISTORY.dayKeys) || !real(d.day)) return fail(res, 'schema_rejected');
        const id = [d.day, d.scope, d.scope_key, d.basis].join('|'); if (seen.has(id)) return fail(res, 'schema_rejected'); seen.add(id);
      }
      for (const d of j.days) {
        const ok = d.scope === 'all' && d.scope_key === '' && K.HISTORY.bases.includes(d.basis) && isInt(d.calls) && isInt(d.tokens) && isInt(d.unpriced_calls) && d.day >= K.LIMITS.historyMinDay && d.day <= limitDay;
        if (ok) accepted.push(d); else rejected.push({ day: d.day, code: 'schema_rejected' });
      }
      for (const d of accepted) S.history.set([acct.id, dev.id, d.day, d.basis].join('|'), { calls: d.calls, tokens: d.tokens, unpriced_calls: d.unpriced_calls }); // replace the day, per device and basis
      return out(200, { ok: true, accepted: accepted.length, rejected });
    }
    return fail(res, 'not_found');
  }

  // The browser pages the loopback flow needs: GET /authorize validates, POST /authorize decides (what a person does in the browser).
  async function authorize(req, res, u) {
    const page = (status, text) => { res.writeHead(status, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end('<!doctype html><title>x</title><p>' + text + '</p>'); };
    const q = req.method === 'GET' ? u.searchParams : null;
    let params;
    if (req.method === 'GET') params = Object.fromEntries(q.entries());
    else {
      if (req.headers.origin !== base) return fail(res, 'forbidden_origin');
      const b = await readBody(req, 8192); try { params = JSON.parse(b.text); } catch { return fail(res, 'bad_request'); }
    }
    const allowed = new Set(K.AUTHORIZE_QUERY_KEYS.concat(req.method === 'POST' ? ['decision'] : []));
    S.lastAuthorizeParams = params;
    if (Object.keys(params).some((k) => !allowed.has(k))) return req.method === 'GET' ? page(400, 'bad request') : fail(res, 'bad_request');
    if (params.response_type !== 'code' || params.code_challenge_method !== 'S256' || !K.RE.codeChallenge.test(params.code_challenge || '') || !K.RE.state.test(params.state || '')) return req.method === 'GET' ? page(400, 'bad request') : fail(res, 'bad_request');
    if (params.client_id !== K.CLIENT_ID) return req.method === 'GET' ? page(400, 'invalid client') : fail(res, 'invalid_client');
    const m = K.RE.loopbackRedirect.exec(params.redirect_uri || '');
    if (!m || Number(m[1]) < K.LIMITS.loopbackPortMin || Number(m[1]) > K.LIMITS.loopbackPortMax) return req.method === 'GET' ? page(400, 'invalid redirect') : fail(res, 'invalid_redirect');
    if ((params.screen_hint !== undefined && !K.SCREEN_HINTS.includes(params.screen_hint)) || (params.platform !== undefined && !K.PLATFORMS.includes(params.platform))) return req.method === 'GET' ? page(400, 'bad request') : fail(res, 'bad_request');
    if (req.method === 'GET') return page(200, 'Allow Cheaper Desktop to sign in on this computer?');
    const email = req.headers['x-fake-session'];
    const acct = email && S.accounts.get(email);
    if (!acct) return fail(res, 'unauthorized');
    if (params.decision === 'deny') return send(res, 200, { ok: true, redirect_url: params.redirect_uri + '?error=access_denied&state=' + params.state });
    const code = rnd(32);
    S.codes.set(sha(code), { accountId: acct.id, redirect: params.redirect_uri, challenge: params.code_challenge, expires: now() + K.LIMITS.codeTtlSeconds * 1000 });
    return send(res, 200, { ok: true, redirect_url: params.redirect_uri + '?code=' + code + '&state=' + params.state });
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const hit = { method: req.method, path: u.pathname, origin: 'origin' in req.headers ? req.headers.origin : null, hasAuth: !!req.headers.authorization, hasCookie: !!req.headers.cookie, status: 0, cors: false };
    S.hits.push(hit);
    const wh = res.writeHead.bind(res);
    res.writeHead = (status, headers) => { hit.status = status; hit.cors = Object.keys(headers || {}).some((k) => /^access-control-/i.test(k)); return wh(status, headers); };
    const run = u.pathname.startsWith('/api/v1/') ? native : (u.pathname === '/authorize' ? authorize : null);
    if (!run) return fail(res, 'not_found');
    run(req, res, u).catch(() => { try { fail(res, 'unavailable'); } catch { /* closed */ } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;

  // The fake "browser": what a person does with the authorize URL (sign up or log in, press Allow), then the redirect to the loopback.
  const browser = {
    async completeSignIn(authorizeUrl, { email = 'a@example.com', verified = false, decision = 'allow' } = {}) {
      const u = new URL(authorizeUrl);
      if (u.origin !== base || u.pathname !== '/authorize') throw new Error('the app opened a URL that is not this account service');
      const g = await call('GET', u.pathname + u.search, {});
      if (g.status !== 200) return { ok: false, stage: 'authorize', status: g.status };
      ensureAccount(email, { verified });
      const params = Object.assign(Object.fromEntries(u.searchParams.entries()), { decision });
      const p = await call('POST', '/authorize', { origin: base, 'x-fake-session': email, 'content-type': 'application/json' }, JSON.stringify(params));
      const body = JSON.parse(p.body);
      if (!body.ok) return { ok: false, stage: 'decision', code: body.error && body.error.code };
      const r = new URL(body.redirect_url);
      const cb = await call('GET', r.pathname + r.search, {}, null, Number(r.port));
      return { ok: true, callbackStatus: cb.status, redirect: body.redirect_url };
    },
  };
  function call(method, path, headers, body, port) {
    return new Promise((resolve, reject) => {
      const req = rawRequest({ host: '127.0.0.1', port: port || server.address().port, path, method, headers, agent: false }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      });
      req.on('error', reject); req.end(body || undefined);
    });
  }

  // A whole sign-in through the real pkce, loopback and client modules (not through main.js): resolves the exchange result {ok, token, deviceId, account}.
  async function signIn({ email = 'a@example.com', verified = false, deviceId, platform = 'darwin' } = {}) {
    const pkce = require('../../src/account/pkce'), loopback = require('../../src/account/loopback'), { createClient } = require('../../src/account/client');
    const g = pkce.generate(); const l = await loopback.start({ state: g.state });
    const redirectUri = 'http://127.0.0.1:' + l.port + '/callback';
    const q = new URLSearchParams({ response_type: 'code', client_id: K.CLIENT_ID, redirect_uri: redirectUri, state: g.state, code_challenge: g.challenge, code_challenge_method: 'S256', screen_hint: 'login', platform });
    await browser.completeSignIn(base + '/authorize?' + q, { email, verified });
    const r = await l.result;
    return createClient({ base }).exchange({ code: r.code, verifier: g.verifier, redirectUri, deviceId, platform });
  }

  return Object.assign(S, {
    base, port: server.address().port, browser, ensureAccount, call, signIn,
    paths: () => S.hits.map((h) => h.method + ' ' + h.path),
    clear: () => { S.hits.length = 0; },
    close: () => new Promise((r) => { try { server.closeAllConnections(); } catch { /* old node */ } server.close(() => r()); }),
  });
}

// A listener that accepts connections and never answers: the account host is "blackholed".
function createBlackhole() {
  const net = require('net'); const sockets = new Set();
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: 'http://127.0.0.1:' + server.address().port, port: server.address().port,
    close: () => new Promise((r) => { sockets.forEach((s) => s.destroy()); server.close(() => r()); }),
  })));
}

module.exports = { createFakeAccountServer, createBlackhole, rawRequest };
