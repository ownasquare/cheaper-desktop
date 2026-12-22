'use strict';
// The one-shot loopback listener that receives the authorization code (RFC 8252 section 7.3).
//
// Binds 127.0.0.1 on an OS-chosen port only while a sign-in is pending. Accepts only `GET /callback` whose query is
// exactly {code, state} or {error=access_denied, state}, with the Host header the listener itself owns (so a page on
// another origin cannot reach it by DNS rebinding). The first request carrying the right `state` wins: it is answered with a
// static page and the listener closes. Everything else (another path, method, key set, state, host) gets an empty 404 and
// the listener stays open, so a stranger on the machine cannot end the sign-in by knocking. It never logs; the URL
// holds the code and is never stored, printed or thrown in an error.

const http = require('http');
const { RE, CALLBACK_SUCCESS_KEYS, CALLBACK_DENIED_KEYS } = require('./contract');
const { safeEqual } = require('./pkce');

const DONE_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Cheaper</title>'
  + '<style>html,body{margin:0;height:100%;font:15px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;'
  + 'background:#f6f6f8;color:#17171c}@media (prefers-color-scheme: dark){html,body{background:#0b0b0d;color:#ececf0}}</style></head>'
  + '<body><p>You can return to Cheaper now.</p></body></html>';

const sameKeys = (got, want) => got.length === want.length && got.slice().sort().join() === want.slice().sort().join();

// start({state, timeoutMs, timers, httpModule}) -> {port, result, close}. `result` resolves once with
// {ok:true, code} | {ok:false, reason:'denied'|'cancelled'|'timeout'}.
function start({ state, timeoutMs = 600000, timers = { setTimeout, clearTimeout }, httpModule = http } = {}) {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false, claimed = false, timer = null, port = 0, resolveResult;
    const result = new Promise((r) => { resolveResult = r; });
    const server = httpModule.createServer((req, res) => {
      const notFound = () => { res.writeHead(404, { 'content-length': '0', 'cache-control': 'no-store' }); res.end(); };
      if (settled || claimed || req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + port) return notFound();
      let u;
      try { u = new URL(req.url, 'http://127.0.0.1'); } catch { return notFound(); }
      if (u.pathname !== '/callback' || u.hash) return notFound();
      const keys = [...u.searchParams.keys()];
      const got = (k) => u.searchParams.get(k);
      let outcome = null;
      if (sameKeys(keys, CALLBACK_SUCCESS_KEYS) && RE.code.test(got('code') || '')) outcome = { ok: true, code: got('code') };
      else if (sameKeys(keys, CALLBACK_DENIED_KEYS) && got('error') === 'access_denied') outcome = { ok: false, reason: 'denied' };
      if (!outcome || !RE.state.test(got('state') || '') || !safeEqual(got('state'), state)) return notFound();
      claimed = true; // the first valid callback wins; a second one before the listener closes gets a 404
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      });
      res.end(DONE_PAGE, () => settle(outcome));
    });
    function settle(r) {
      if (settled) return;
      settled = true;
      if (timer) timers.clearTimeout(timer);
      try { server.close(); } catch { /* already closed */ }
      try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* none open */ }
      resolveResult(r);
    }
    server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch { /* gone */ } });
    server.once('error', () => { if (!settled) { settled = true; rejectStart(new Error('listen failed')); } });
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      server.on('error', () => {}); // after listening, a socket error must never reach the process as an uncaught exception
      timer =timers.setTimeout(() => settle({ ok: false, reason: 'timeout' }), timeoutMs);
      if (timer && timer.unref) timer.unref();
      resolveStart({ port, result, close: (reason) => settle({ ok: false, reason: reason || 'cancelled' }) });
    });
  });
}

module.exports = { start, DONE_PAGE };
