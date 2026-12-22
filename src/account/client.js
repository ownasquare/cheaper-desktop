'use strict';
// The HTTP client for the native account routes (contract: /api/v1/token, /me, /revoke, /history/*, /health).
//
//  - JSON only; Authorization: Bearer for device-token routes; NEVER a cookie, an Origin header or a query-string secret
//    (the native routes refuse any Origin), and no redirect is followed. 8-second total deadline per call.
//  - The client validates ONLY the fields it uses and ignores the rest (errata A1): an extra field such as a plan is dropped
//    on the floor, never passed on. Anything it needs but cannot validate is `bad_response`.
//  - A failure is `{ok:false, code}` where code is a contract error code or one of network / timeout / bad_response.
//    The server's own sentence is never read or shown; people see contract.messageFor(code).
//  - It never logs. http/https are looked up at call time so a test can watch every request.

const { RE, ROUTES, ERRORS, CLIENT_ID, PLATFORMS, LIMITS } = require('./contract');

const MAX_RESPONSE_BYTES = 1048576;
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isInt = (x) => Number.isSafeInteger(x) && x >= 0;
const cleanText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function account(a) {
  if (!isObj(a) || !ID.test(a.id) || !cleanText(a.email, 254) || typeof a.email_verified !== 'boolean') return null;
  return { id: a.id, email: a.email, emailVerified: a.email_verified };
}

const READERS = {
  token(b) {
    const acct = account(b.account);
    if (b.ok !== true || !RE.deviceToken.test(b.access_token) || !acct || !isObj(b.device) || !RE.deviceId.test(b.device.id)) return null;
    return { token: b.access_token, account: acct, deviceId: b.device.id };
  },
  me(b) {
    const acct = account(b.account);
    if (b.ok !== true || !acct || !isObj(b.device) || !RE.deviceId.test(b.device.id)) return null;
    return { account: acct, deviceId: b.device.id };
  },
  revoke: (b) => (b.ok === true ? {} : null),
  history_delete: (b) => (b.ok === true ? {} : null),
  health: (b) => (b.ok === true ? {} : null),
  history_put(b) {
    if (b.ok !== true || !isInt(b.accepted) || !Array.isArray(b.rejected)) return null;
    const rejected = b.rejected.slice(0, 200).map((r) => (isObj(r) && cleanText(r.day, 10) && cleanText(r.code, 40) ? { day: r.day, code: r.code } : null));
    return rejected.includes(null) ? null : { accepted: b.accepted, rejected };
  },
  history_get(b) {
    if (b.ok !== true || !Array.isArray(b.days)) return null;
    const days = b.days.map((d) => (isObj(d) && cleanText(d.day, 10) && ['measured', 'estimated'].includes(d.basis) && isInt(d.calls) && isInt(d.tokens) && isInt(d.unpriced_calls)
      ? { day: d.day, basis: d.basis, calls: d.calls, tokens: d.tokens, unpriced_calls: d.unpriced_calls } : null));
    return days.includes(null) ? null : { days };
  },
};

function createClient({ base, timeoutMs = 8000, timers = { setTimeout, clearTimeout }, modules } = {}) {
  const mod = () => (modules && modules[base.startsWith('https:') ? 'https' : 'http']) || require(base.startsWith('https:') ? 'https' : 'http');

  // One request. Resolves {status, body} | {netError:'network'|'timeout'|'bad_response'}; never rejects.
  function send({ method, path, token, json, limit }) {
    return new Promise((resolve) => {
      let done = false, req = null, timer = null;
      const finish = (r) => { if (done) return; done = true; if (timer) timers.clearTimeout(timer); resolve(r); };
      try {
        const u = new URL(path, base);
        const payload = json === undefined ? null : Buffer.from(JSON.stringify(json), 'utf8');
        if (payload && payload.length > limit) return finish({ netError: 'bad_response' });
        const headers = { accept: 'application/json' };
        if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
        if (token) headers.authorization = 'Bearer ' + token;
        timer = timers.setTimeout(() => { try { if (req) req.destroy(); } catch { /* gone */ } finish({ netError: 'timeout' }); }, timeoutMs);
        req = mod().request({ protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: false }, (res) => {
          const status = res.statusCode || 0;
          const type = String(res.headers['content-type'] || '');
          const retryHeader = res.headers['retry-after'];
          let size = 0; const chunks = [];
          res.on('data', (d) => {
            size += d.length;
            if (size > MAX_RESPONSE_BYTES) { try { req.destroy(); } catch { /* gone */ } finish({ netError: 'bad_response' }); return; }
            chunks.push(d);
          });
          res.on('end', () => {
            if (status >= 300 && status < 400) return finish({ netError: 'bad_response' }); // redirects are never followed
            if (!/^application\/json/i.test(type)) return finish({ netError: 'bad_response' });
            try { finish({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')), retryHeader }); }
            catch { finish({ netError: 'bad_response' }); }
          });
          res.on('error', () => finish({ netError: 'network' }));
        });
        req.on('error', () => finish({ netError: 'network' }));
        req.end(payload || undefined);
      } catch { finish({ netError: 'network' }); }
    });
  }

  // route(id, opts) -> {ok:true, ...fields} | {ok:false, code, retryAfter?}
  async function route(id, { token, json, query, limit = LIMITS.nativeBodyBytes } = {}) {
    const r = ROUTES[id];
    if (id !== 'token' && id !== 'health' && !RE.deviceToken.test(String(token || ''))) return { ok: false, code: 'unauthorized' };
    const res = await send({ method: r.method, path: r.path + (query ? '?' + query : ''), token, json, limit });
    if (res.netError) return { ok: false, code: res.netError };
    const b = res.body;
    if (!isObj(b)) return { ok: false, code: 'bad_response' };
    if (b.ok === false) {
      const code = isObj(b.error) && typeof b.error.code === 'string' && Object.prototype.hasOwnProperty.call(ERRORS, b.error.code) ? b.error.code : null;
      if (!code) return { ok: false, code: 'bad_response' };
      const ra = Number.isInteger(b.retry_after) && b.retry_after >= 0 && b.retry_after <= 86400 ? b.retry_after : null;
      return ra === null ? { ok: false, code } : { ok: false, code, retryAfter: ra };
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, code: 'bad_response' };
    const read = READERS[id](b);
    return read ? Object.assign({ ok: true }, read) : { ok: false, code: 'bad_response' };
  }

  // Exchange the loopback code. The device block carries only the stored non-secret id and the platform enum (errata A4).
  function exchange({ code, verifier, redirectUri, deviceId, platform }) {
    if (!RE.code.test(String(code)) || !RE.codeVerifier.test(String(verifier)) || !RE.loopbackRedirect.test(String(redirectUri))) return Promise.resolve({ ok: false, code: 'bad_request' });
    const device = {};
    if (deviceId && RE.deviceId.test(deviceId)) device.id = deviceId;
    device.platform = PLATFORMS.includes(platform) ? platform : 'other';
    return route('token', { json: { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: redirectUri, device } });
  }

  const dayOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  return {
    exchange,
    me: (token) => route('me', { token }),
    revoke: (token) => route('revoke', { token }),
    health: () => route('health'),
    historyPut: (token, payload) => route('history_put', { token, json: payload, limit: LIMITS.historyBodyBytes }),
    historyGet: (token, from, to) => (dayOk(from) && dayOk(to) ? route('history_get', { token, query: 'from=' + from + '&to=' + to }) : Promise.resolve({ ok: false, code: 'bad_request' })),
    historyDelete: (token) => route('history_delete', { token }),
  };
}

module.exports = { createClient, READERS };
