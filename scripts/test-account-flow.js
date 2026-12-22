#!/usr/bin/env node
'use strict';
// The sign-in flows THROUGH the real main.js (stubbed electron, a real local gateway stand-in, the fake account service and a fake browser
// that performs the authorize GET/POST and the loopback callback): Create and Log in from the welcome and from the dashboard, cancel, deny,
// retry, single-flight, sign-out, a 401 at launch, a different account, the stable device id, and G8 (no secret on disk, in IPC, in a log or
// in a gateway request). Includes the signed-in positive control for the zero-network spy.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { loadMain, startGateway, makeTimers, R } = require('./lib/main-harness');
const { createFakeAccountServer } = require('./lib/fake-account-server');
const { makeSafeStorage } = require('./lib/fake-safe-storage');
const spyLib = require('./lib/net-spy');
const { buildPages } = require(path.join(R, 'src', 'account', 'welcome.js'));
const K = require(path.join(R, 'src', 'account', 'contract.js'));

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n      ')); }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-flow-'));
let n = 0;
const mkHome = () => { const h = path.join(root, 'home' + (++n)); fs.mkdirSync(h, { recursive: true }); return h; };
const accountDir = (home) => path.join(home, '.cheaper', 'account');
const readState = (home) => JSON.parse(fs.readFileSync(path.join(accountDir(home), 'state.json'), 'utf8'));
const last = (a) => a[a.length - 1];
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const seenIn = (buf, s) => [Buffer.from(s), Buffer.from(Buffer.from(s).toString('base64')), Buffer.from(Buffer.from(s).toString('hex'))].some((p) => buf.includes(p));

(async () => {
  const gw = await startGateway();
  const fake = await createFakeAccountServer();
  const base = { CHEAPER_ACCOUNT_BASE: fake.base };
  const pages = buildPages({ host: new URL(fake.base).host });

  async function scenario(opts, fn) {
    const home = opts.home || mkHome();
    const h = await loadMain(Object.assign({ home, port: gw.port, env: base, safeStorage: opts.safeStorage || makeSafeStorage() }, opts));
    try { return await fn(h, home); } finally { h.cleanup(); }
  }
  const dash = (h) => h.waitFor(() => h.rec.loads.some((l) => l.kind === 'wc'));
  const signedIn = (home) => { try { return readState(home).account.id !== null; } catch { return false; } };
  const tokenPosts = () => fake.paths().filter((p) => p === 'POST /api/v1/token').length;
  const view = (h) => h.invoke('account:sub', h.dashEvent(), {}).then((s) => s.account);
  async function until(fn, ms = 4000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 15)); } return !!(await fn()); }
  // The person finishes in the browser; then wait until THIS sign-in's token exchange has happened and the app reports signed in.
  async function finishInBrowser(h, home, opts) {
    const n0 = tokenPosts();
    const r = await fake.browser.completeSignIn(last(h.rec.opened), opts || { email: 'e2e@example.com' });
    if (r.ok && !(opts && opts.decision === 'deny')) assert.ok(await until(async () => tokenPosts() > n0 && (await view(h)).signedIn === true), 'the app finished signing in');
    return r;
  }

  console.log('\n  Create and Log in, end to end through main.js');
  await test('welcome > Create account > browser > callback > signed in > dashboard; nothing secret on disk, in IPC, in a log or at the gateway (G8)', async () => {
    const seen = []; const orig = {};
    for (const k of ['log', 'info', 'warn', 'error', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a.join(' ')); }
    const safeStorage = makeSafeStorage();
    try {
      await scenario({ safeStorage }, async (h, home) => {
        await h.ready(); assert.strictEqual(last(h.rec.loads).url, pages.welcome);
        assert.strictEqual(await h.invoke('account:welcome', h.pageEvent(), 'create'), true);
        assert.strictEqual(last(h.rec.loads).url, pages.waiting);
        assert.strictEqual(h.rec.opened.length, 1);
        const u = new URL(h.rec.opened[0]);
        assert.strictEqual(u.origin + u.pathname, fake.base + '/authorize');
        assert.deepStrictEqual([...u.searchParams.keys()].sort(), K.AUTHORIZE_QUERY_KEYS.slice().sort());
        assert.strictEqual(u.searchParams.get('screen_hint'), 'signup'); assert.strictEqual(u.searchParams.get('client_id'), 'cheaper-desktop');
        assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256'); assert.ok(K.RE.loopbackRedirect.test(u.searchParams.get('redirect_uri')));
        const r = await finishInBrowser(h, home, { email: 'e2e@example.com', verified: false });
        assert.strictEqual(r.callbackStatus, 200);
        assert.ok(await dash(h));
        assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win', 'win', 'win', 'wc'], 'welcome, waiting, splash, dashboard');
        assert.strictEqual(readState(home).welcome.outcome, 'signed_in');
        const v = await view(h);
        assert.deepStrictEqual(v, { enabled: true, signedIn: true, upgradeAvailable: false, email: 'e2e@example.com', persisted: true });
        assert.ok(h.menu().some((m) => m.label === 'Account\u2026') && !h.menu().some((m) => m.label === 'Sign in / Create account\u2026'));
        // G8: scan everything
        const token = fake.lastToken, verifier = fake.lastTokenRequest.code_verifier, code = fake.lastTokenRequest.code, state = u.searchParams.get('state');
        assert.ok(K.RE.deviceToken.test(token) && K.RE.codeVerifier.test(verifier));
        const files = walk(path.join(home, '.cheaper'));
        assert.ok(files.length >= 3, 'non-empty companion: dash.token, state.json, session.enc were scanned: ' + files.map((f) => path.basename(f)));
        for (const f of files) { const b = fs.readFileSync(f); for (const s of [token, verifier, code, 'e2e@example.com']) assert.ok(!seenIn(b, s) || (f.endsWith('state.json') && false), path.basename(f) + ' holds a secret'); }
        assert.ok(seenIn(Buffer.from('x' + token + 'y'), token), 'positive control: the scan can see a planted token');
        assert.strictEqual(fs.readFileSync(path.join(home, '.cheaper', 'dash.token'), 'utf8'), 'TESTTOKEN-0123456789abcdef', 'dash.token is untouched');
        const ipcOut = JSON.stringify([v, await h.invoke('account:act', h.dashEvent(), 'refresh'), await h.invoke('account:upgrade', h.dashEvent())]);
        for (const s of [token, verifier, code, state, 'chd_']) assert.ok(!ipcOut.includes(s), 'IPC leaked ' + s.slice(0, 6));
        assert.ok(gw.hits.every((x) => !(x.token || '').includes('chd_') && !x.url.includes('chd_')), 'no account token ever reached the gateway');
        assert.ok(h.rec.opened.every((o) => !o.includes(verifier) && !o.includes(token)), 'the verifier and the token are never in a URL');
        assert.deepStrictEqual(fake.paths().filter((p) => p.startsWith('POST /api/v1/token')), ['POST /api/v1/token']);
        assert.ok(fake.hits.filter((x) => x.path.startsWith('/api/v1/')).length >= 1 && fake.hits.filter((x) => x.path.startsWith('/api/v1/')).every((x) => x.origin === null), 'the app never sent an Origin to a native route');
        assert.strictEqual(readState(home).account.deviceId, JSON.parse(JSON.stringify(readState(home))).account.deviceId);
        assert.ok(K.RE.deviceId.test(readState(home).account.deviceId), 'the non-secret device id is kept for re-sign-in');
      });
    } finally { Object.assign(console, orig); }
    const all = seen.join('\n');
    assert.ok(!all.includes(fake.lastToken) && !all.includes(fake.lastTokenRequest.code_verifier) && !all.includes(fake.lastTokenRequest.code), 'nothing secret was logged');
  });
  await test('the dashboard Sign in (no welcome): single-flight, one browser open, then signed in; the stored device id is presented on the next sign-in', async () => {
    const home = mkHome(); const safeStorage = makeSafeStorage();
    let firstDevice;
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => {
      await h.ready(); assert.ok(await dash(h));
      // count every server that starts listening from here on: the loopback listener is the only one the app creates
      const net = require('net'); const origListen = net.Server.prototype.listen; const listens = [];
      net.Server.prototype.listen = function (...args) { listens.push(args); return origListen.apply(this, args); };
      let a, b;
      try {
        a = await h.invoke('account:act', h.dashEvent(), 'signin');
        b = await h.invoke('account:act', h.dashEvent(), 'signin');
        await h.invoke('account:act', h.dashEvent(), 'signin');
      } finally { net.Server.prototype.listen = origListen; }
      assert.deepStrictEqual(a, { enabled: true, signedIn: false, upgradeAvailable: false, signInPending: {} });
      assert.deepStrictEqual(b, a, 'a second Sign in reuses the pending one');
      assert.strictEqual(listens.length, 1, 'ONE listener bound for three Sign in clicks: the pending sign-in is reused, never a second bind');
      assert.strictEqual(h.rec.opened.length, 1, 'one browser open (re-opens are limited to one per 5 s)');
      assert.strictEqual(new URL(h.rec.opened[0]).searchParams.get('screen_hint'), 'login');
      await finishInBrowser(h, home, { email: 'dash@example.com' });
      assert.strictEqual((await view(h)).email, 'dash@example.com');
      firstDevice = readState(home).account.deviceId;
      assert.strictEqual(await h.invoke('account:act', h.dashEvent(), 'signin').then((v) => v.signedIn), true, 'Sign in while signed in changes nothing');
      assert.strictEqual(h.rec.opened.length, 1);
    });
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => {
      await h.ready(); assert.ok(await dash(h));
      assert.strictEqual((await view(h)).signedIn, true, 'the session survived a restart (ciphertext)');
      await h.invoke('account:act', h.dashEvent(), 'clear');
      assert.strictEqual((await view(h)).signedIn, false);
      await h.invoke('account:act', h.dashEvent(), 'signin');
      await finishInBrowser(h, home, { email: 'dash@example.com' });
      assert.deepStrictEqual(fake.lastTokenRequest.device, { id: firstDevice, platform: process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'other' });
      assert.strictEqual(readState(home).account.deviceId, firstDevice, 'the same device row: history stays under one device');
    });
  });
  await test('Cancel on the waiting screen closes the listener and returns to the welcome; Create again binds a new one', async () => {
    await scenario({}, async (h, home) => {
      await h.ready(); await h.invoke('account:welcome', h.pageEvent(), 'create');
      const lb = Number(new URL(new URL(h.rec.opened[0]).searchParams.get('redirect_uri')).port);
      await h.invoke('account:welcome', h.pageEvent(), 'cancel');
      assert.strictEqual(last(h.rec.loads).url, pages.welcome);
      const late = await fake.call('GET', '/callback?code=' + 'C'.repeat(43) + '&state=' + new URL(h.rec.opened[0]).searchParams.get('state'), {}, null, lb).then((r) => r.status, (e) => e.code);
      assert.ok(['ECONNREFUSED', 'ECONNRESET'].includes(late), String(late));
      await h.invoke('account:welcome', h.pageEvent(), 'login');
      assert.strictEqual(h.rec.opened.length, 2); assert.strictEqual(new URL(h.rec.opened[1]).searchParams.get('screen_hint'), 'login');
      assert.notStrictEqual(new URL(h.rec.opened[1]).searchParams.get('state'), new URL(h.rec.opened[0]).searchParams.get('state'));
      await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dash(h));
    });
  });
  await test('Deny in the browser shows the error screen; Retry starts over; Skip still reaches the dashboard', async () => {
    await scenario({}, async (h, home) => {
      await h.ready(); await h.invoke('account:welcome', h.pageEvent(), 'create');
      const r = await fake.browser.completeSignIn(last(h.rec.opened), { email: 'no@example.com', decision: 'deny' });
      assert.strictEqual(r.callbackStatus, 200);
      assert.ok(await h.waitFor(() => last(h.rec.loads).url === pages.errors.denied), 'the "cancelled in the browser" screen');
      assert.strictEqual(await h.invoke('account:welcome', h.pageEvent(), 'retry'), true);
      assert.strictEqual(h.rec.opened.length, 2); assert.strictEqual(last(h.rec.loads).url, pages.waiting);
      assert.strictEqual(new URL(h.rec.opened[1]).searchParams.get('screen_hint'), 'signup', 'Retry repeats the same intent');
      await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dash(h));
      assert.strictEqual(readState(home).welcome.outcome, 'skipped');
    });
  });
  await test('a service error during the exchange ends in the matching error screen (rate limited here), and Skip works from it', async () => {
    await scenario({}, async (h) => {
      await h.ready(); await h.invoke('account:welcome', h.pageEvent(), 'login');
      fake.rateLimit = 1;
      await fake.browser.completeSignIn(last(h.rec.opened), { email: 'rl@example.com' });
      assert.ok(await h.waitFor(() => last(h.rec.loads).url === pages.errors.rate_limited), 'rate-limited screen');
      await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dash(h));
    });
  });

  console.log('\n  sign-out, a 401 at launch, a different account, and the zero-network spy with a signed-in positive control');
  await test('Sign out revokes (best effort) and clears; if the service never answers it still clears after the 3-second budget', async () => {
    for (const hang of [false, true]) {
      const home = mkHome(); const safeStorage = makeSafeStorage();
      await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base), accountWrap: (d) => Object.assign({}, d, { timeouts: { revoke: 250 } }) }, async (h) => {
        await h.ready(); await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'out@example.com' });
        fake.clear(); if (hang) fake.tamper = { hang: true };
        const t0 = Date.now(); const v = await h.invoke('account:act', h.dashEvent(), 'clear'); const ms = Date.now() - t0;
        fake.tamper = {};
        assert.strictEqual(v.signedIn, false); assert.ok(fake.paths().includes('POST /api/v1/revoke'), 'the revoke was attempted');
        assert.ok(!fs.existsSync(path.join(accountDir(home), 'session.enc')), 'ciphertext removed'); assert.ok(ms < 3000, 'prompt: ' + ms);
        assert.strictEqual(readState(home).sync.enabled, false);
        assert.ok(h.menu().some((m) => m.label === 'Sign in / Create account\u2026'));
      });
    }
  });
  await test('a signed-in launch makes exactly one request, GET /api/v1/me, and none after (never on a timer); this is the spy\'s positive control', async () => {
    const home = mkHome(); const safeStorage = makeSafeStorage(); const T = makeTimers();
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => { await h.ready(); await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'again@example.com', verified: true }); });
    fake.clear();
    const spy = spyLib.install();
    try {
      await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base), accountWrap: (d) => Object.assign({}, d, { timers: T }) }, async (h) => {
        await h.ready(); assert.ok(await dash(h)); await h.sleep(250);
        assert.deepStrictEqual(fake.paths(), ['GET /api/v1/me'], 'exactly the launch /me');
        assert.deepStrictEqual(T.armed(), [], 'no timer: nothing repeats');
        h.appEmit('before-quit'); await h.sleep(100);
        assert.deepStrictEqual(fake.paths(), ['GET /api/v1/me']);
        assert.strictEqual((await view(h)).email, 'again@example.com');
      });
    } finally { spy.restore(); }
    const toAccount = spy.seen.filter((s) => s.port === fake.port);
    assert.ok(toAccount.length >= 1, 'POSITIVE CONTROL: the host-allowlist spy catches the signed-in launch\'s request to the account host');
    const extra = spy.seen.filter((s) => s.port !== fake.port && s.port !== gw.port);
    assert.ok(extra.length === 0, 'and nothing else but the gateway (fake ' + fake.port + ', gateway ' + gw.port + '): ' + JSON.stringify(extra));
  });
  await test('a 401 at launch clears the session silently: no dialog, no prompt, signed out, ciphertext gone', async () => {
    const home = mkHome(); const safeStorage = makeSafeStorage();
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => { await h.ready(); await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'revoked@example.com' }); });
    for (const d of fake.devices.values()) d.revoked = true; // revoked on the account page
    const dialogs = [];
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base), dialog: { showMessageBox: async (o) => { dialogs.push(o); return { response: 1 }; }, showSaveDialog: async () => ({ canceled: true }) } }, async (h) => {
      await h.ready(); assert.ok(await dash(h));
      assert.ok(await h.waitFor(() => !fs.existsSync(path.join(accountDir(home), 'session.enc'))), 'the session was cleared');
      assert.strictEqual((await view(h)).signedIn, false); assert.deepStrictEqual(dialogs, []);
    });
  });
  await test('an unreachable service at launch changes nothing: still signed in, no error surface', async () => {
    const home = mkHome(); const safeStorage = makeSafeStorage();
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => { await h.ready(); await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'offline@example.com' }); });
    fake.tamper = { raw: { status: 500, headers: { 'content-type': 'text/plain' }, body: 'x' } };
    try { await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => { await h.ready(); assert.ok(await dash(h)); await h.sleep(150); assert.strictEqual((await view(h)).signedIn, true); }); } finally { fake.tamper = {}; }
  });
  await test('signing in as a DIFFERENT account clears sync consent and the cursor; the same account starts with sync off but keeps its device', async () => {
    const home = mkHome(); const safeStorage = makeSafeStorage();
    await scenario({ home, safeStorage, env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h) => {
      await h.ready(); await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'one@example.com', verified: true });
      const a = readState(home);
      // pretend sync was turned on for account one, with a cursor on disk
      const st = JSON.parse(fs.readFileSync(path.join(accountDir(home), 'state.json'), 'utf8'));
      st.sync = { enabled: true, accountId: a.account.id, consentedAt: '2026-12-21T00:00:00.000Z', consentVersion: 1, sinceDay: '2026-12-21' };
      fs.writeFileSync(path.join(accountDir(home), 'state.json'), JSON.stringify(st, null, 2));
      fs.writeFileSync(path.join(accountDir(home), 'sync-state.json'), JSON.stringify({ accountId: a.account.id, hashes: { '2026-12-21': 'x' } }));
      await h.invoke('account:act', h.dashEvent(), 'clear');
      await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'one@example.com', verified: true });
      const same = readState(home);
      assert.deepStrictEqual([same.sync.enabled, same.sync.accountId, same.account.deviceId], [false, a.account.id, a.account.deviceId], 'same account: sync off, consent identity kept, same device');
      assert.ok(fs.existsSync(path.join(accountDir(home), 'sync-state.json')), 'the same account keeps its cursor');
      await h.invoke('account:act', h.dashEvent(), 'clear');
      await h.invoke('account:act', h.dashEvent(), 'signin'); await finishInBrowser(h, home, { email: 'two@example.com', verified: true });
      const other = readState(home);
      assert.notStrictEqual(other.account.id, a.account.id);
      assert.deepStrictEqual(other.sync, { enabled: false, accountId: null, consentedAt: null, consentVersion: null, sinceDay: null }, 'a different account: consent cleared');
      assert.ok(!fs.existsSync(path.join(accountDir(home), 'sync-state.json')), 'and the cursor is deleted');
      assert.notStrictEqual(other.account.deviceId, a.account.deviceId, 'the server minted a new device for the other account');
    });
  });

  await fake.close(); await gw.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account flow tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
