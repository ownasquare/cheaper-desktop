'use strict';
// One browser sign-in, single-flight (errata C3).
//
//   start(intent)   binds the loopback listener, opens `<base>/authorize?...` in the system browser (https, or the loopback test base),
//                   and waits. A second start while one is pending REUSES it: same listener, no second bind, and the browser is
//                   re-opened at most once every 5 seconds. The listener exists only while a sign-in is pending.
//   cancel()        closes the listener; a late callback finds nothing listening.
//   onDone(r)       called exactly once per started sign-in unless it was cancelled: {ok:true, token, account, deviceId} or
//                   {ok:false, code} where code is a contract code or denied / expired / network / timeout / bad_response.
//
// The PKCE verifier lives in this closure only: it is never returned, logged, stored or put in an IPC payload. The person's credentials are typed
// on the web pages in the browser and never here.

const pkce = require('./pkce');
const loopback = require('./loopback');
const K = require('./contract');
const { platformEnum } = require('./config');

function createFlow({ base, client, openExternal, getDeviceId, platform, onDone, timers, now, timeouts }) {
  let current = null;     // {intent, listener, url, openedAt}
  let starting = null;    // the in-flight start, so two quick calls cannot bind two listeners

  const stamp = () => now().getTime();
  function open(c, force) {
    if (!force && c.openedAt && stamp() - c.openedAt < timeouts.openGap) return false;
    c.openedAt = stamp();
    try { openExternal(c.url); } catch { /* the waiting screen offers "Reopen browser" */ }
    return true;
  }

  async function begin(intent) {
    const g = pkce.generate();
    const listener = await loopback.start({ state: g.state, timeoutMs: timeouts.listen, timers });
    if (current) { listener.close('cancelled'); return current; } // lost a race with another start: reuse the winner
    const redirectUri = 'http://127.0.0.1:' + listener.port + '/callback';
    const q = new URLSearchParams({
      response_type: 'code', client_id: K.CLIENT_ID, redirect_uri: redirectUri, state: g.state, code_challenge: g.challenge,
      code_challenge_method: 'S256', screen_hint: intent === 'signup' ? 'signup' : 'login', platform: platformEnum(platform),
    });
    const c = { intent, listener, url: base + '/authorize?' + q.toString(), openedAt: 0 };
    current = c;
    open(c, true);
    listener.result.then(async (res) => {
      if (current !== c) return;                          // cancelled or superseded: ignore whatever arrived
      if (!res.ok) { current = null; return onDone({ ok: false, code: res.reason === 'timeout' ? 'expired' : res.reason === 'denied' ? 'denied' : 'cancelled' }); }
      const r = await client.exchange({ code: res.code, verifier: g.verifier, redirectUri, deviceId: getDeviceId(), platform: platformEnum(platform) });
      if (current !== c) return;                          // cancelled while the exchange was in flight
      current = null;
      onDone(r.ok ? { ok: true, token: r.token, account: r.account, deviceId: r.deviceId } : { ok: false, code: r.code });
    });
    return c;
  }

  async function start(intent) {
    if (current) { open(current, false); return true; }
    if (!starting) starting = begin(intent).finally(() => { starting = null; });
    try { await starting; return true; } catch { return false; }
  }
  function cancel() { const c = current; current = null; if (c) c.listener.close('cancelled'); }
  const reopen = () => (current ? open(current, false) : false);

  return { start, cancel, reopen, pending: () => !!current || !!starting, intent: () => (current ? current.intent : null) };
}

module.exports = { createFlow };
