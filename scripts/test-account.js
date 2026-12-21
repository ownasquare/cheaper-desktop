#!/usr/bin/env node
'use strict';
// Behavioural tests for src/account.js -- the session store, refresh rules, checkout
// URL, device sign-in and the savings-vs-fee arithmetic. No Electron, no network, no
// real keychain: keytar and fetch are injected through account.configure().
//
// scripts/check-account.js only proves the pieces EXIST (a structural check cannot
// tell a correct refresh from a wrong one). This file is what would fail if the
// logic were wrong. Every assertion is on a value the code computed, not on the mock.

const assert = require('assert');
const path = require('path');
const account = require(path.resolve(__dirname, '..', 'src', 'account.js'));

const results = [];
async function test(name, fn) {
  try { await fn(); results.push([name, true]); console.log('  ✓ ' + name); }
  catch (e) { results.push([name, false]); console.log('  ✗ ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}

const NOW = Date.parse('2026-12-20T12:00:00Z');
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const SESSION = () => ({ accountId: 'acct_1', email: 'a@example.com', tier: 'free', expiresAt: iso(3600e3), refreshToken: 'RT-1', accessToken: 'AT-1' });

function memKeytar() {
  const store = new Map();
  return {
    store,
    setPassword: async (s, a, v) => { store.set(s + '/' + a, v); },
    getPassword: async (s, a) => store.get(s + '/' + a) || null,
    deletePassword: async (s, a) => store.delete(s + '/' + a),
  };
}
// fetch double: routes by URL path, records every call.
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    const u = new URL(url);
    const r = routes[u.pathname];
    if (!r) throw new Error('unrouted ' + u.pathname);
    const out = typeof r === 'function' ? await r(init, calls) : r;
    if (out instanceof Error) throw out;
    return { status: out.status, ok: out.status >= 200 && out.status < 300, json: async () => out.body };
  };
  f.calls = calls;
  return f;
}
function setup(routes, keytar) {
  const kt = keytar === undefined ? memKeytar() : keytar;
  const f = fakeFetch(routes || {});
  account.configure({ keytar: kt, fetch: f, now: () => NOW, env: {} });
  return { kt, f };
}

(async () => {
  console.log('\n  account.js behaviour');

  await test('saveSession writes under service cheaper-desktop and returns a token-free view', async () => {
    const { kt } = setup();
    const v = await account.saveSession(SESSION());
    assert.deepStrictEqual(Object.keys(v).sort(), ['accountId', 'email', 'expiresAt', 'tier']);
    assert.ok(kt.store.has('cheaper-desktop/session'), 'stored under the cheaper-desktop service');
    assert.ok(!JSON.stringify(v).includes('RT-1') && !JSON.stringify(v).includes('AT-1'));
  });

  await test('loadSession round-trips the full session out of the keychain', async () => {
    setup(); await account.saveSession(SESSION());
    account.configure({}); // does not reset keytar; memory cleared by configure
    const s = await account.loadSession();
    assert.strictEqual(s.refreshToken, 'RT-1');
    assert.strictEqual(s.accountId, 'acct_1');
  });

  await test('saveSession refuses an incomplete session instead of repairing it', async () => {
    setup();
    for (const bad of [null, {}, { ...SESSION(), refreshToken: '' }, { ...SESSION(), expiresAt: 'soon' }, { ...SESSION(), accountId: '  ' }]) {
      await assert.rejects(() => account.saveSession(bad), /complete session/);
    }
  });

  await test('an unknown tier string becomes free, never a paid tier', async () => {
    setup(); const v = await account.saveSession({ ...SESSION(), tier: 'enterprise-gold' });
    assert.strictEqual(v.tier, 'free');
  });

  await test('clearSession empties the keychain entry and memory', async () => {
    const { kt } = setup(); await account.saveSession(SESSION());
    await account.clearSession();
    assert.strictEqual(kt.store.size, 0);
    assert.strictEqual(await account.loadSession(), null);
  });

  await test('with no keychain the session lives in memory only and says so', async () => {
    setup({}, null);
    await account.saveSession(SESSION());
    assert.strictEqual(account.isPersisted(), false);
    assert.strictEqual((await account.loadSession()).accountId, 'acct_1');
  });

  await test('a corrupt keychain entry is ignored, not thrown', async () => {
    const { kt } = setup(); kt.store.set('cheaper-desktop/session', '{not json');
    assert.strictEqual(await account.loadSession(), null);
  });

  const TOKEN = '/api/cheaper/token';
  const rotated = { accountId: 'acct_1', email: 'a@example.com', tier: 'saver', expiresAt: iso(7200e3), refreshToken: 'RT-2', accessToken: 'AT-2' };

  await test('refresh success rotates BOTH tokens into the keychain', async () => {
    const { kt, f } = setup({ [TOKEN]: { status: 200, body: rotated } });
    await account.saveSession(SESSION());
    const r = await account.refreshSession();
    assert.strictEqual(r.session.refreshToken, 'RT-2');
    assert.strictEqual(JSON.parse(kt.store.get('cheaper-desktop/session')).refreshToken, 'RT-2');
    const sent = JSON.parse(f.calls[0].init.body);
    assert.deepStrictEqual(sent, { grant_type: 'refresh_token', refresh_token: 'RT-1' });
  });

  for (const status of [400, 401, 403]) {
    await test(`refresh rejected with ${status} clears the login`, async () => {
      const { kt } = setup({ [TOKEN]: { status, body: { error: 'invalid_grant' } } });
      await account.saveSession(SESSION());
      const r = await account.refreshSession();
      assert.strictEqual(r.cleared, true); assert.strictEqual(r.session, null);
      assert.strictEqual(kt.store.size, 0);
    });
  }

  await test('refresh while OFFLINE keeps the login (does not sign the user out)', async () => {
    const { kt } = setup({ [TOKEN]: new Error('ENOTFOUND') });
    await account.saveSession(SESSION());
    const r = await account.refreshSession();
    assert.strictEqual(r.cleared, false); assert.strictEqual(r.error, 'network');
    assert.strictEqual(JSON.parse(kt.store.get('cheaper-desktop/session')).refreshToken, 'RT-1');
  });

  await test('refresh on a 500 keeps the login', async () => {
    setup({ [TOKEN]: { status: 500, body: null } }); await account.saveSession(SESSION());
    const r = await account.refreshSession();
    assert.strictEqual(r.cleared, false); assert.strictEqual(r.error, 'server');
  });

  await test('a 200 with a malformed body is not a login: old session kept, nothing saved', async () => {
    const { kt } = setup({ [TOKEN]: { status: 200, body: { accountId: 'x', email: 'y@z.co' } } });
    await account.saveSession(SESSION());
    const r = await account.refreshSession();
    assert.strictEqual(r.error, 'bad-response');
    assert.strictEqual(JSON.parse(kt.store.get('cheaper-desktop/session')).refreshToken, 'RT-1');
  });

  await test('freshSession does NOT call the network for an unexpired session', async () => {
    const { f } = setup({}); await account.saveSession(SESSION());
    const s = await account.freshSession();
    assert.strictEqual(s.accountId, 'acct_1'); assert.strictEqual(f.calls.length, 0);
  });

  await test('freshSession refreshes an expired session, and treats 30s-from-expiry as expired', async () => {
    const { f } = setup({ [TOKEN]: { status: 200, body: rotated } });
    await account.saveSession({ ...SESSION(), expiresAt: iso(10e3) });
    const s = await account.freshSession();
    assert.strictEqual(s.refreshToken, 'RT-2'); assert.strictEqual(f.calls.length, 1);
  });

  await test('freshSession returns null once the server rejects the refresh', async () => {
    setup({ [TOKEN]: { status: 401, body: {} } });
    await account.saveSession({ ...SESSION(), expiresAt: iso(-1000) });
    assert.strictEqual(await account.freshSession(), null);
  });

  await test('http:// to a non-loopback API base is refused; localhost http and https allowed', async () => {
    account.configure({ keytar: memKeytar(), env: { CHEAPER_ACCOUNT_API: 'http://evil.example' }, fetch: fakeFetch({}), now: () => NOW });
    assert.throws(() => account.buildCheckoutUrl('a'), /https/);
    account.configure({ keytar: memKeytar(), env: { CHEAPER_ACCOUNT_API: 'http://localhost:9000' }, fetch: fakeFetch({}), now: () => NOW });
    assert.ok(account.buildCheckoutUrl('a').startsWith('http://localhost:9000/'));
    account.configure({ keytar: memKeytar(), env: { CHEAPER_ACCOUNT_API: 'https://example.test' }, fetch: fakeFetch({}), now: () => NOW });
    assert.ok(account.buildCheckoutUrl('a').startsWith('https://example.test/'));
  });

  await test('checkout URL carries accountId encoded, and nothing secret', async () => {
    setup(); await account.saveSession(SESSION());
    const evil = 'a&plan=pro#frag';
    const u = new URL(account.buildCheckoutUrl(evil, 'saver'));
    assert.strictEqual(u.searchParams.get('accountId'), evil);
    assert.strictEqual(u.searchParams.get('plan'), 'saver');
    assert.strictEqual(u.hash, '');
    assert.ok(!/RT-|AT-|token/i.test(u.toString()));
    assert.throws(() => account.buildCheckoutUrl(''), /accountId/);
    assert.strictEqual(new URL(account.buildCheckoutUrl('x', 'bogus')).searchParams.get('plan'), 'saver');
  });

  const SUB = '/api/cheaper/subscription';
  await test('fetchSubscription sends the access token as a bearer and normalizes the reply', async () => {
    const { f } = setup({ [SUB]: { status: 200, body: { tier: 'PRO', status: 'active', renewsAt: '2027-01-02T00:00:00Z', priceMonthly: 49 } } });
    await account.saveSession(SESSION());
    const r = await account.fetchSubscription();
    assert.deepStrictEqual(r.subscription, { tier: 'pro', status: 'active', renewsAt: '2027-01-02T00:00:00.000Z', priceMonthly: 49 });
    assert.strictEqual(f.calls[0].init.headers.authorization, 'Bearer AT-1');
    assert.strictEqual(f.calls[0].init.method, 'GET');
  });

  await test('fetchSubscription error classes: logged-out, unauthorized, network, server, bad-response', async () => {
    setup({}); assert.strictEqual((await account.fetchSubscription()).error, 'logged-out');
    for (const [route, want] of [
      [{ status: 401, body: {} }, 'unauthorized'], [new Error('x'), 'network'],
      [{ status: 503, body: {} }, 'server'], [{ status: 200, body: null }, 'bad-response'],
    ]) {
      setup({ [SUB]: route }); await account.saveSession(SESSION());
      assert.strictEqual((await account.fetchSubscription()).error, want);
    }
  });

  const DEV = '/api/cheaper/device';
  await test('device sign-in: accepts https verification URL, clamps interval and expiry', async () => {
    setup({ [DEV]: { status: 200, body: { deviceCode: 'DC', userCode: 'ABCD-1234', verificationUrl: 'https://ownasquare.com/cheaper/signin', interval: 1, expiresIn: 99999 } } });
    const d = await account.startDeviceSignIn();
    assert.strictEqual(d.deviceCode, 'DC'); assert.strictEqual(d.interval, 2); assert.strictEqual(d.expiresIn, 900);
  });

  await test('device sign-in refuses javascript:, file: and non-loopback http verification URLs', async () => {
    for (const verificationUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'http://evil.example/x', 'not a url']) {
      setup({ [DEV]: { status: 200, body: { deviceCode: 'DC', verificationUrl } } });
      assert.strictEqual((await account.startDeviceSignIn()).error, 'bad-response', verificationUrl);
    }
  });

  await test('device poll: pending (428 / authorization_pending), approved saves, denied, error', async () => {
    setup({ [TOKEN]: { status: 428, body: {} } });
    assert.strictEqual((await account.pollDeviceSignIn('DC')).status, 'pending');
    setup({ [TOKEN]: { status: 400, body: { error: 'authorization_pending' } } });
    assert.strictEqual((await account.pollDeviceSignIn('DC')).status, 'pending');
    const { kt } = setup({ [TOKEN]: { status: 200, body: rotated } });
    assert.strictEqual((await account.pollDeviceSignIn('DC')).status, 'approved');
    assert.ok(kt.store.has('cheaper-desktop/session'));
    setup({ [TOKEN]: { status: 403, body: { error: 'access_denied' } } });
    assert.strictEqual((await account.pollDeviceSignIn('DC')).status, 'denied');
    setup({ [TOKEN]: { status: 200, body: { nope: 1 } } });
    assert.strictEqual((await account.pollDeviceSignIn('DC')).status, 'error');
  });

  // ---- savings vs fee -------------------------------------------------------
  const peek = (dollarsSaved, downgradable, extra) => ({ dollarsSaved, downgradable, calls: 500, ...(extra || {}) });

  await test('free tier: pitch fires on measured data and carries no "pays for itself" verdict', async () => {
    const hi = account.computeComparison({ totals: peek(40, 50), sinceDays: 30, tier: 'free' });
    assert.strictEqual(hi.state, 'free'); assert.strictEqual(hi.monthly, 40);
    assert.deepStrictEqual(hi.pitch, { monthly: 40, saverFee: 19 });
    const lo = account.computeComparison({ totals: peek(10, 50), sinceDays: 30, tier: 'free' });
    assert.deepStrictEqual(lo.pitch, { monthly: 10, saverFee: 19 }, 'same shape whatever the saving: no verdict field');
    assert.ok(!('paysForItself' in lo.pitch) && !('paysForItself' in hi.pitch));
  });

  await test('free tier: no pitch at <=10 downgradable calls, zero savings, or no data', async () => {
    assert.strictEqual(account.computeComparison({ totals: peek(40, 10), sinceDays: 30, tier: 'free' }).pitch, null);
    assert.strictEqual(account.computeComparison({ totals: peek(40, 11), sinceDays: 30, tier: 'free' }).pitch !== null, true);
    assert.strictEqual(account.computeComparison({ totals: peek(0, 50), sinceDays: 30, tier: 'free' }).pitch, null);
    assert.strictEqual(account.computeComparison({ totals: {}, sinceDays: 30, tier: 'free' }).monthly, null);
    assert.strictEqual(account.computeComparison({}).pitch, null);
  });

  await test('window rescaling: 7 days x30/7, 90 days x30/90, all-history = annualized/12', async () => {
    assert.strictEqual(account.computeComparison({ totals: peek(7, 50), sinceDays: 7, tier: 'free' }).monthly, 30);
    assert.strictEqual(account.computeComparison({ totals: peek(90, 50), sinceDays: 90, tier: 'free' }).monthly, 30);
    assert.strictEqual(account.computeComparison({ totals: peek(999, 50, { annualizedSaved: 1200 }), sinceDays: 0, tier: 'free' }).monthly, 100);
    assert.strictEqual(account.computeComparison({ totals: peek(999, 50), sinceDays: 0, tier: 'free' }).monthly, null, 'all-history without an annualized figure is unmeasured, not guessed');
  });

  await test('a scan that saw ZERO calls is "no figure", not "$0.00 saved" (absent is not zero)', async () => {
    const none = account.computeComparison({ totals: { dollarsSaved: 0, annualizedSaved: 0, calls: 0, downgradable: 0 }, sinceDays: 0, tier: 'free' });
    assert.strictEqual(none.monthly, null); assert.strictEqual(none.pitch, null);
    assert.strictEqual(account.computeComparison({ totals: { dollarsSaved: 0, calls: 0 }, sinceDays: 30, tier: 'saver' }).state, 'paid-unmeasured');
    // calls > 0 with nothing saved IS a measurement: $0.00 is honest there.
    assert.strictEqual(account.computeComparison({ totals: { dollarsSaved: 0, annualizedSaved: 0, calls: 12, downgradable: 0 }, sinceDays: 0, tier: 'free' }).monthly, 0);
    // an older peek.json without `calls` keeps the figure it has
    assert.strictEqual(account.computeComparison({ totals: { annualizedSaved: 120 }, sinceDays: 0, tier: 'free' }).monthly, 10);
  });

  await test('paid tiers: net = monthly - fee; positive/negative states; server price wins over the table', async () => {
    const pos = account.computeComparison({ totals: peek(100, 80), sinceDays: 30, tier: 'saver' });
    assert.deepStrictEqual([pos.state, pos.fee, pos.net], ['net-positive', 19, 81]);
    const neg = account.computeComparison({ totals: peek(30, 80), sinceDays: 30, tier: 'pro' });
    assert.deepStrictEqual([neg.state, neg.fee, neg.net], ['net-negative', 49, -19]);
    assert.strictEqual(account.computeComparison({ totals: peek(100, 80), sinceDays: 30, tier: 'team' }).fee, 129);
    assert.strictEqual(account.computeComparison({ totals: peek(100, 80), sinceDays: 30, tier: 'saver', feeOverride: 15 }).net, 85);
    assert.strictEqual(account.computeComparison({ totals: {}, sinceDays: 30, tier: 'saver' }).state, 'paid-unmeasured');
    assert.strictEqual(account.computeComparison({ totals: peek(100, 80), sinceDays: 30, tier: 'saver', feeOverride: null }).fee, 19, 'null price falls back to the table');
  });

  await test('enabled() is OFF by default and turns on only via CHEAPER_PAID_TIER=1 or CHEAPER_ACCOUNT_API', async () => {
    const on = (env) => { account.configure({ keytar: memKeytar(), fetch: fakeFetch({}), now: () => NOW, env }); return account.enabled(); };
    assert.strictEqual(on({}), false);
    assert.strictEqual(on({ CHEAPER_PAID_TIER: '0' }), false);
    assert.strictEqual(on({ CHEAPER_PAID_TIER: 'true' }), false, 'only the literal 1 enables it');
    assert.strictEqual(on({ CHEAPER_PAID_TIER: '1' }), true);
    assert.strictEqual(on({ CHEAPER_ACCOUNT_API: 'https://example.test' }), true);
  });

  await test('manage URL is a plain web page carrying no identifier or token', async () => {
    setup(); await account.saveSession(SESSION());
    const u = new URL(account.buildManageUrl());
    assert.strictEqual(u.pathname, '/cheaper/account'); assert.strictEqual(u.search, '');
  });

  const failed = results.filter(([, ok]) => !ok).length;
  // Vacuity floor: an empty run must not read as a pass.
  if (results.length < 23) { console.error(`\n  only ${results.length} tests ran; expected at least 23`); process.exit(1); }
  console.log(failed ? `\n  ${failed} of ${results.length} FAILED` : `\n  all ${results.length} account tests passed`);
  process.exit(failed ? 1 : 0);
})();
