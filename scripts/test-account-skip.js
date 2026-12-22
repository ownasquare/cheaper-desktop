#!/usr/bin/env node
'use strict';
// SKIP NEVER DEAD-ENDS, and a skipped or signed-out install is exactly today's app. The REAL main.js runs under the recording
// electron stub (scripts/lib/main-harness.js) against a real local gateway stand-in and the fake account service:
//   G1 launch reasons and the state-file rows as the app sees them; G3 gateway before window and the two load calls;
//   C1 every way out of the welcome; the sender checks; the trusted-page allowlist; C2 no call site without a reason.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { loadMain, startGateway, makeTimers, R } = require('./lib/main-harness');
const { createFakeAccountServer, createBlackhole } = require('./lib/fake-account-server');
const { makeSafeStorage } = require('./lib/fake-safe-storage');
const { buildPages } = require(path.join(R, 'src', 'account', 'welcome.js'));
const K = require(path.join(R, 'src', 'account', 'contract.js'));
// the splash main.js builds at load: from the brand registry when node_modules/cheaper resolves (after npm install), else the legacy page; computed the same way here
const SPLASH = (() => { const b = require(path.join(R, 'src', 'brand.js')); return b.splashUrl(b.load(b.cliDir({ root: R }))); })();

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 5).join('\n      ')); }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-skip-'));
let n = 0;
const mkHome = () => { const h = path.join(root, 'home' + (++n)); fs.mkdirSync(h, { recursive: true }); return h; };
const stateFile = (home) => path.join(home, '.cheaper', 'account', 'state.json');
const readState = (home) => JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
const WATCHDOG = 20 * 60 * 1000;

(async () => {
  const gw = await startGateway();
  const fake = await createFakeAccountServer();
  const welcomePages = buildPages({ host: new URL(fake.base).host });
  const base = { CHEAPER_ACCOUNT_BASE: fake.base };

  // One scenario: a fresh main.js, its own HOME, torn down afterwards.
  async function scenario(opts, fn) {
    const home = opts.home || mkHome();
    const h = await loadMain(Object.assign({ home, port: gw.port }, opts));
    try { return await fn(h, home); } finally { h.cleanup(); }
  }
  const launch = async (h) => { await h.ready(); };
  const dashboardLoaded = (h) => h.waitFor(() => h.rec.loads.some((l) => l.kind === 'wc'));
  // the two calls the app has always made: win.loadURL(splash), then (once the gateway answers) the header-carrying dashboard load
  async function expectPlainLoads(h, { token = true } = {}) {
    assert.ok(await dashboardLoaded(h), 'the dashboard was reached');
    const kinds = h.rec.loads.map((l) => l.kind);
    assert.deepStrictEqual(kinds, ['win', 'wc'], JSON.stringify(h.rec.loads.map((l) => [l.kind, l.url.slice(0, 40)])));
    assert.ok(h.rec.loads[0].url.startsWith('data:text/html,') && h.rec.loads[0].url === SPLASH, 'splash first');
    assert.strictEqual(h.rec.loads[1].url, h.dashUrl); assert.strictEqual(h.rec.loads[1].header, token);
  }
  async function expectWelcomeThenDashboard(h, suffix = '') {
    assert.ok(await dashboardLoaded(h), 'the dashboard was reached');
    assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win', 'win', 'wc']);
    assert.strictEqual(h.rec.loads[0].url, welcomePages.welcome);
    assert.ok(h.rec.loads[1].url === SPLASH);
    assert.strictEqual(h.rec.loads[2].url, h.dashUrl + suffix);
  }
  const order = (h, a, b) => { const ev = h.rec.events.map((e) => e[0]); return ev.indexOf(a) !== -1 && ev.indexOf(a) < ev.indexOf(b); };

  console.log('\n  dormant: no base, kill switches, packaged build (S10, G4 inputs)');
  await test('empty base: exactly the two loads, the gateway is started BEFORE the window, and nothing account-related exists', async () => {
    await scenario({}, async (h, home) => {
      await launch(h); await expectPlainLoads(h);
      assert.ok(order(h, 'spawn', 'BrowserWindow'), 'startGateway() ran before showWindow() (G3)');
      assert.ok(!fs.existsSync(path.join(home, '.cheaper', 'account')), 'no account directory was created');
      assert.deepStrictEqual(h.rec.opened, []);
      assert.deepStrictEqual(h.rec.electronNet, []);
      assert.deepStrictEqual(await h.invoke('account:act', h.dashEvent(), 'signin'), { enabled: false });
      assert.deepStrictEqual(await h.invoke('account:sub', h.dashEvent(), {}), { account: { enabled: false }, comparison: null });
      assert.deepStrictEqual(h.menu().map((m) => m.label).filter((l) => /account|sign in/i.test(l || '')), [], 'no tray row');
    });
  });
  await test('every kill switch and a packaged build give the same plain loads, with a valid base configured', async () => {
    const variants = { 'CHEAPER_ACCOUNT=0': { opts: { env: Object.assign({ CHEAPER_ACCOUNT: '0' }, base) } },
      'packaged build ignores the override': { opts: { env: base, isPackaged: true } }, 'hostile base': { opts: { env: { CHEAPER_ACCOUNT_BASE: 'https://account.cheaper.app.evil.test' } } },
      'disabled file': { opts: { env: base }, pre: (home) => { fs.mkdirSync(path.join(home, '.cheaper', 'account'), { recursive: true }); fs.writeFileSync(path.join(home, '.cheaper', 'account', 'disabled'), ''); } } };
    assert.ok(Object.keys(variants).length >= 4, 'non-empty companion');
    for (const [name, v] of Object.entries(variants)) {
      const home = mkHome(); if (v.pre) v.pre(home);
      await scenario(Object.assign({ home }, v.opts), async (h) => {
        await launch(h); await expectPlainLoads(h);
        assert.ok(!fs.existsSync(stateFile(home)), name + ': no state file written');
        assert.deepStrictEqual(await h.invoke('account:act', h.dashEvent(), 'signin'), { enabled: false }, name);
      });
    }
    assert.strictEqual(fake.hits.length, 0, 'the account service was never contacted by any of them');
  });

  console.log('\n  G1: when the welcome shows (launch reasons and state rows, through the real main.js)');
  await test('a plain first launch shows the welcome (state written first), the gateway starts before the window, and nothing is sent', async () => {
    await scenario({ env: base }, async (h, home) => {
      await launch(h);
      assert.deepStrictEqual(h.rec.loads.map((l) => [l.kind, l.url]), [['win', welcomePages.welcome]], 'only the welcome so far: the dashboard waits');
      assert.ok(order(h, 'spawn', 'BrowserWindow'), 'startGateway() before showWindow() on the welcome path too');
      const s = readState(home); assert.deepStrictEqual([s.v, s.welcome.outcome, typeof s.welcome.shownAt], [1, null, 'string']);
      assert.strictEqual(fake.hits.length, 0);
    });
  });
  await test('an open-url that arrives BEFORE whenReady (a deep-link launch) never shows the welcome and never writes shownAt', async () => {
    await scenario({ env: base }, async (h, home) => {
      h.appEmit('open-url', 'cheaper://logs'); await launch(h);
      assert.ok(await dashboardLoaded(h));
      assert.strictEqual(h.rec.loads[0].kind, 'win'); assert.ok(h.rec.loads[0].url === SPLASH);
      assert.ok(h.rec.loads.find((l) => l.kind === 'wc').url.endsWith('#logs'), 'the deep link still lands on its tab');
      assert.ok(!fs.existsSync(stateFile(home)), 'shownAt not written: the next ordinary launch still shows it once');
    });
  });
  await test('a cold-start cheaper:// argv link behaves the same', async () => {
    await scenario({ env: base, argv: ['cheaper://reports'] }, async (h, home) => {
      await launch(h); assert.ok(await dashboardLoaded(h));
      assert.ok(h.rec.loads[0].url === SPLASH); assert.ok(!fs.existsSync(stateFile(home)));
    });
  });
  await test('CHEAPER_NO_WELCOME=1 bypasses only the welcome and writes nothing', async () => {
    await scenario({ env: Object.assign({ CHEAPER_NO_WELCOME: '1' }, base) }, async (h, home) => { await launch(h); await expectPlainLoads(h); assert.ok(!fs.existsSync(stateFile(home))); });
  });
  await test('every unreadable state means no welcome and no repair: corrupt, wrong version, and an unusable home (~/.cheaper is a file)', async () => {
    const bodies = ['{broken', JSON.stringify({ v: 2 }), ''];
    for (const body of bodies) {
      const home = mkHome(); fs.mkdirSync(path.join(home, '.cheaper', 'account'), { recursive: true }); fs.writeFileSync(stateFile(home), body);
      await scenario({ home, env: base }, async (h) => { await launch(h); await expectPlainLoads(h); assert.strictEqual(fs.readFileSync(stateFile(home), 'utf8'), body); });
    }
    // an unusable home also has no dash.token, so the dashboard load carries no token header; it is still reached
    await scenario({ env: base, cheaperIsFile: true }, async (h) => { await launch(h); await expectPlainLoads(h, { token: false }); });
  });
  await test('the second launch after the welcome shows nothing: the same two loads as today', async () => {
    const home = mkHome();
    await scenario({ home, env: base }, async (h) => { await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); await expectWelcomeThenDashboard(h); });
    await scenario({ home, env: base }, async (h) => { await launch(h); await expectPlainLoads(h); assert.strictEqual(readState(home).welcome.outcome, 'skipped'); });
    assert.strictEqual(fake.hits.length, 0, 'skip, restart: no request to the account service');
  });

  console.log('\n  C1: SKIP NEVER DEAD-ENDS: every way out of the welcome ends in splash + dashboard');
  const welcomeScenario = (name, how, opts) => test('welcome resolved by ' + name + ' -> welcome, splash, dashboard; outcome recorded; no account request', async () => {
    const home = mkHome(); const T = makeTimers(); const o = Object.assign({ home, env: base, accountWrap: (d) => Object.assign({}, d, { timers: T }) }, opts || {});
    await scenario(o, async (h) => {
      const r = await how(h, T, home);
      await expectWelcomeThenDashboard(h, (r && r.suffix) || '');
      assert.ok(['skipped', 'closed'].includes(readState(home).welcome.outcome));
      assert.strictEqual(fake.hits.length, 0);
      assert.deepStrictEqual(h.rec.opened, []);
    });
  });
  const up = async (h) => { await h.ready(); assert.strictEqual(h.rec.loads[0].url, welcomePages.welcome); };
  await welcomeScenario('the Skip button (the bridge accountWelcome from the exact page)', async (h) => { await up(h); assert.strictEqual(await h.invoke('account:welcome', h.pageEvent(), 'skip'), true); });
  await welcomeScenario('the cheaper-welcome://skip navigation (no script, formaction or link)', async (h) => { await up(h); assert.strictEqual(h.nav('cheaper-welcome://skip').prevented, true); });
  await welcomeScenario('Escape', async (h) => { await up(h); assert.strictEqual(h.key({ key: 'Escape' }).prevented, true); });
  await welcomeScenario('Enter with nothing focused (the page cannot act on it)', async (h, T) => { await up(h); h.key({ key: 'Enter' }); T.fire((t) => t.ms === 350); await h.settle(); });
  await welcomeScenario('Enter when the page is unresponsive (the probe never answers)', async (h, T) => { await up(h); h.key({ key: 'Enter' }); T.fire((t) => t.ms === 350); await h.settle(); T.fire((t) => t.ms === 300); await h.settle(); },
    { exec: () => new Promise(() => {}) });
  await welcomeScenario('the 20-minute watchdog', async (h, T) => { await up(h); assert.ok(T.armed().some((t) => t.ms === WATCHDOG)); T.fire((t) => t.ms === WATCHDOG); });
  await welcomeScenario('a cheaper:// deep link arriving while it is up (and the link is still honoured)', async (h) => { await up(h); h.appEmit('open-url', 'cheaper://logs'); return { suffix: '#logs' }; });
  await welcomeScenario('a second-instance launch', async (h) => { await up(h); h.appEmit('second-instance', ['x']); });
  await welcomeScenario('a tray icon click', async (h) => { await up(h); h.rec.trays[0].handlers.click(); });
  await welcomeScenario('the tray menu "Open Cheaper"', async (h) => { await up(h); h.clickMenu('Open Cheaper\u2026'); });
  await welcomeScenario('a main-frame did-fail-load', async (h) => { await up(h); h.failLoad(-105, true); });
  await test('a rejected loadURL of the welcome itself falls through (but ERR_ABORTED from a superseded navigation does not)', async () => {
    await scenario({ env: base }, async (h) => {
      h.rec.rejectLoads = 1; h.rec.rejectWith = new Error('boom');
      await launch(h); await h.settle(); await expectWelcomeThenDashboard(h);
    });
    await scenario({ env: base }, async (h, home) => {
      h.rec.rejectLoads = 1; h.rec.rejectWith = Object.assign(new Error('aborted'), { code: 'ERR_ABORTED', errno: -3 });
      await launch(h); await h.settle(); await h.sleep(80);
      assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win'], 'the welcome stays');
      assert.strictEqual(readState(home).welcome.outcome, null);
      h.failLoad(-3, true); h.failLoad(-105, false); await h.settle();
      assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win'], 'an aborted load and a sub-frame failure are not "the welcome failed"');
    });
  });
  await test('an exception inside the welcome code falls through to the plain loads, once', async () => {
    await scenario({ env: base, accountPatch: (a) => Object.assign(a, { welcomeUrl: () => { throw new Error('boom'); } }) }, async (h, home) => {
      await launch(h); await h.settle(); await expectPlainLoads(h);
      assert.strictEqual(readState(home).welcome.outcome, 'skipped');
    });
  });
  await test('closing the window while the welcome is up records "closed" and it is never asked again', async () => {
    const home = mkHome();
    await scenario({ home, env: base }, async (h) => { await up(h); h.closeWindow(); assert.strictEqual(readState(home).welcome.outcome, 'closed'); assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win']); });
    await scenario({ home, env: base }, async (h) => { await launch(h); await expectPlainLoads(h); });
  });
  await test('Enter on a focused page control is left to the page (the probe sees a button or the info summary), and the welcome stays', async () => {
    for (const focus of ['button', 'summary']) {
      const T = makeTimers();
      await scenario({ env: base, exec: () => Promise.resolve(focus), accountWrap: (d) => Object.assign({}, d, { timers: T }) }, async (h) => {
        await up(h); h.key({ key: 'Enter' }); T.fire((t) => t.ms === 350); await h.settle();
        assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win'], focus + ' focused: not skipped by main');
      });
    }
  });
  await test('key handling ignores everything but a plain Escape/Enter keyDown while the welcome is up, and everything once it is gone', async () => {
    const T = makeTimers();
    await scenario({ env: base, accountWrap: (d) => Object.assign({}, d, { timers: T }) }, async (h) => {
      await up(h);
      for (const k of [{ key: 'a' }, { key: 'Escape', type: 'keyUp' }, { key: 'Escape', control: true }, { key: 'Escape', meta: true }, { key: 'Escape', alt: true }]) assert.strictEqual(h.key(k).prevented, false, JSON.stringify(k));
      assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win']);
      h.key({ key: 'Escape' }); assert.ok(await dashboardLoaded(h));
      const before = h.rec.loads.length; h.key({ key: 'Escape' }); h.key({ key: 'Enter' }); await h.settle();
      assert.strictEqual(h.rec.loads.length, before, 'no effect once the dashboard is showing');
    });
  });

  console.log('\n  who may call what: sender checks, the exact-page rule, the trusted-page allowlist');
  const last = (a) => a[a.length - 1];
  await test('a dashboard page cannot trigger accountWelcome or a cheaper-welcome:// navigation, now or while the welcome is up', async () => {
    const home = mkHome();
    await scenario({ home, env: base }, async (h) => {
      await launch(h);
      // while the welcome IS up, only the main frame of the main window on the exact welcome page counts
      const e = h.pageEvent();
      assert.strictEqual(await h.invoke('account:welcome', Object.assign({}, e, { senderFrame: { parent: {}, url: e.senderFrame.url } }), 'skip'), false, 'a sub-frame');
      assert.strictEqual(await h.invoke('account:welcome', Object.assign({}, e, { sender: {} }), 'skip'), false, 'another webContents');
      assert.strictEqual(await h.invoke('account:welcome', Object.assign({}, e, { senderFrame: null }), 'skip'), false, 'no frame');
      assert.strictEqual(await h.invoke('account:welcome', null, 'skip'), false);
      for (const bad of ['', 'nope', 'SKIP', 'skip ', 7, null, undefined, {}, ['skip']]) assert.strictEqual(await h.invoke('account:welcome', e, bad), false, String(bad));
      assert.strictEqual(h.nav('cheaper-welcome://skip', { isMainFrame: false }).prevented, true);
      assert.strictEqual(h.nav('cheaper-welcome://nope').prevented, true);
      assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win'], 'nothing happened: the welcome is still up');
      // the page is no longer the welcome (the dashboard is showing): the same calls do nothing at all
      h.win()._url = h.dashUrl;
      assert.strictEqual(await h.invoke('account:welcome', h.dashEvent(), 'skip'), false);
      for (const c of ['skip', 'create', 'login', 'cancel', 'retry', 'reopen']) assert.strictEqual(h.nav('cheaper-welcome://' + c).prevented, true, c);
      await h.settle(); assert.deepStrictEqual(h.rec.loads.map((l) => l.kind), ['win'], 'still nothing');
      assert.strictEqual(readState(home).welcome.outcome, null); assert.deepStrictEqual(h.rec.opened, []); assert.strictEqual(fake.hits.length, 0);
      h.win()._url = welcomePages.welcome;
      assert.strictEqual(await h.invoke('account:welcome', e, 'skip'), true, 'positive control: the exact welcome page, main frame, main window works');
    });
    await scenario({ home: mkHome(), env: base }, async (h) => {
      await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h));
      const before = h.rec.loads.length;
      for (const c of ['skip', 'create', 'login']) { assert.strictEqual(await h.invoke('account:welcome', h.dashEvent(), c), false); h.nav('cheaper-welcome://' + c); }
      await h.settle(); assert.strictEqual(h.rec.loads.length, before); assert.deepStrictEqual(h.rec.opened, []);
    });
  });
  await test('the dashboard bridge answers only the main window\'s main frame on http://localhost:<PORT>/ (positive control: it works from there)', async () => {
    await scenario({ env: base }, async (h) => {
      await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h));
      const good = h.dashEvent();
      const bads = { 'another webContents': Object.assign({}, good, { sender: {} }), 'a sub-frame': Object.assign({}, good, { senderFrame: { parent: {}, url: good.senderFrame.url } }),
        'another origin': Object.assign({}, good, { senderFrame: { parent: null, url: 'http://evil.test/dashboard' } }), 'a lookalike host': Object.assign({}, good, { senderFrame: { parent: null, url: 'http://localhost:' + h.port + '.evil.test/x' } }),
        'the welcome page': Object.assign({}, good, { senderFrame: { parent: null, url: welcomePages.welcome } }), 'no frame': Object.assign({}, good, { senderFrame: null }), 'no event': null };
      for (const [name, ev] of Object.entries(bads)) {
        assert.deepStrictEqual(await h.invoke('account:act', ev, 'manage'), { enabled: false }, name);
        assert.deepStrictEqual(await h.invoke('account:sub', ev, {}), { account: { enabled: false }, comparison: null }, name);
        assert.deepStrictEqual(await h.invoke('account:upgrade', ev), { ok: false, reason: 'not_available' }, name);
      }
      assert.deepStrictEqual(h.rec.opened, [], 'no browser was opened by any refused call');
      const v = await h.invoke('account:act', good, 'manage');
      assert.deepStrictEqual(h.rec.opened, [fake.base + '/account'], 'positive control: the real dashboard call opens the account page');
      assert.deepStrictEqual(v, { enabled: true, signedIn: false, upgradeAvailable: false });
    });
  });
  await test('the bridge view is exactly the contract\'s bridge_view: no tier, plan, price or token, upgradeAvailable false, upgrade not available', async () => {
    await scenario({ env: base }, async (h) => {
      await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h));
      const v = await h.invoke('account:act', h.dashEvent(), 'refresh');
      for (const k of Object.keys(v)) assert.ok(K.BRIDGE_VIEW_KEYS.includes(k), k);
      for (const k of K.BRIDGE_NEVER_PRESENT) assert.ok(!(k in v), k);
      assert.strictEqual(v.upgradeAvailable, false);
      const s = await h.invoke('account:sub', h.dashEvent(), { refresh: true });
      assert.deepStrictEqual(Object.keys(s).sort(), ['account', 'comparison']); assert.strictEqual(s.comparison, null);
      assert.deepStrictEqual(await h.invoke('account:upgrade', h.dashEvent()), { ok: false, reason: 'not_available' });
      assert.deepStrictEqual(await h.invoke('account:act', h.dashEvent(), 'no-such-action'), v);
      assert.strictEqual(fake.hits.length, 0, 'a signed-out refresh makes no request');
    });
  });
  await test('the navigation allowlist: every generated page is allowed, an unlisted data: URL is still refused, and so is everything outside http://localhost:<PORT>/', async () => {
    await scenario({ env: base }, async (h) => {
      await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h));
      assert.ok(welcomePages.all.length >= 10, 'non-empty companion');
      for (const p of welcomePages.all) assert.strictEqual(h.nav(p).prevented, false, 'a page main.js loads itself stays allowed');
      assert.strictEqual(h.nav(h.rec.loads[1].url).prevented, false, 'the splash');
      const evil = 'data:text/html,' + encodeURIComponent('<script>1</script>');
      for (const u of [evil, welcomePages.welcome + ' ', welcomePages.welcome.replace('Welcome', 'Welcomf'), 'https://evil.test/', 'http://localhost:' + h.port + '.evil.test/', 'http://localhost/', 'file:///etc/passwd', 'cheaper://logs']) assert.strictEqual(h.nav(u).prevented, true, u.slice(0, 60));
      assert.strictEqual(h.nav('http://localhost:' + h.port + '/dashboard#logs').prevented, false);
      assert.strictEqual(h.nav('cheaper-retry://retry').prevented, true, 'the existing Retry branch still wins and handles it');
    });
  });
  await test('C2: every showWindow( call site passes a reason, none is a bare reference, and only whenReady\'s launchReason can say "normal"', () => {
    const src = fs.readFileSync(path.join(R, 'main.js'), 'utf8');
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const check = (text) => ({ bare: (text.match(/showWindow\s*\(\s*\)/g) || []).length, refs: (text.match(/showWindow\b(?!\s*\()/g) || []).length, normal: (text.match(/'normal'/g) || []).length });
    const c = check(code);
    assert.ok((code.match(/showWindow\s*\(/g) || []).length >= 6, 'non-empty companion: the call sites were found');
    assert.deepStrictEqual(c, { bare: 0, refs: 0, normal: 1 });
    assert.ok(/function showWindow\(reason = 'silent'\)/.test(code) && /showWindow\(launchReason\)/.test(code) && /let launchReason = coldStartLink \? 'deeplink' : 'normal'/.test(code));
    assert.ok(!/click: showWindow\b(?!\()|on\('click', showWindow\b(?!\()/.test(code));
    assert.deepStrictEqual(check('tray.on("click", showWindow); showWindow(); x = "showWindow"; showWindow(1); const r = \'normal\';'), { bare: 1, refs: 2, normal: 1 }, 'positive control: the scanner flags bare calls and references');
  });

  console.log('\n  G2: a skipped or signed-out install makes no account request (host-allowlist spy with a positive control)');
  const spyLib = require('./lib/net-spy');
  await test('skip, restart, idle and quit touch nothing but the local gateway: no account host, no openExternal, no electron net, no armed timer', async () => {
    const home = mkHome(); const T = makeTimers();
    const wrap = { env: base, home, accountWrap: (d) => Object.assign({}, d, { timers: T }) };
    const spy = spyLib.install();
    try {
      await scenario(wrap, async (h) => { await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h)); await h.sleep(150); assert.deepStrictEqual(T.armed(), [], 'idle: nothing armed'); h.appEmit('before-quit'); });
      await scenario(wrap, async (h) => { await launch(h); assert.ok(await dashboardLoaded(h)); await h.sleep(150); assert.deepStrictEqual(T.armed(), []); h.appEmit('before-quit'); assert.deepStrictEqual(h.rec.opened, []); assert.deepStrictEqual(h.rec.electronNet, []); });
    } finally { spy.restore(); }
    assert.ok(spy.seen.length > 0, 'non-empty companion: the spy did see the app talk to the local gateway');
    assert.deepStrictEqual(spy.seen.filter((s) => s.port !== gw.port), [], 'only the gateway port was ever contacted');
    assert.ok(spy.seen.every((s) => /^(localhost|127\.0\.0\.1)$/.test(s.host)));
    assert.strictEqual(fake.hits.length, 0);
  });
  await test('the spy can fail: a request to the account service while it is installed is caught', async () => {
    const spy = spyLib.install();
    try { await fake.call('GET', '/api/v1/health', {}); require('http').get({ host: '127.0.0.1', port: fake.port, path: '/api/v1/health' }).on('error', () => {}).destroy(); } finally { spy.restore(); }
    assert.ok(spy.seen.filter((s) => s.port === fake.port).length >= 1, JSON.stringify(spy.seen));
    fake.clear();
  });

  console.log('\n  G7: blackhole (account host never answers, keychain unavailable, home unusable): the app still reaches the dashboard');
  const hole = await createBlackhole();
  const holePages = buildPages({ host: new URL(hole.base).host });
  const { rawRequest } = require('./lib/fake-account-server');
  await test('unusable home + unavailable keychain + blackholed base: plain loads and the gateway answered', async () => {
    await scenario({ env: { CHEAPER_ACCOUNT_BASE: hole.base }, cheaperIsFile: true, safeStorage: makeSafeStorage({ available: false }) }, async (h) => {
      await launch(h); await expectPlainLoads(h, { token: false });
      assert.ok(gw.hits.some((x) => x.url === '/healthz'), 'the gateway answered /healthz');
    });
  });
  await test('Create against a blackhole: the waiting screen, an exchange that never answers ends in the error screen, and Skip still reaches the dashboard', async () => {
    const T = makeTimers();
    await scenario({ env: { CHEAPER_ACCOUNT_BASE: hole.base }, safeStorage: makeSafeStorage({ available: false }), accountWrap: (d) => Object.assign({}, d, { timeouts: { request: 300 } }) }, async (h, home) => {
      await launch(h); assert.strictEqual(last(h.rec.loads).url, holePages.welcome);
      assert.strictEqual(await h.invoke('account:welcome', h.pageEvent(), 'create'), true);
      assert.strictEqual(last(h.rec.loads).url, holePages.waiting);
      assert.strictEqual(h.rec.opened.length, 1); const u = new URL(h.rec.opened[0]);
      assert.strictEqual(u.origin, hole.base); assert.strictEqual(u.pathname, '/authorize');
      const lb = new URL(u.searchParams.get('redirect_uri'));
      const cb = await fake.call('GET', '/callback?code=' + 'C'.repeat(43) + '&state=' + u.searchParams.get('state'), {}, null, Number(lb.port));
      assert.strictEqual(cb.status, 200, 'the loopback accepted the callback');
      assert.ok(await h.waitFor(() => last(h.rec.loads).url === holePages.errors.timeout, 4000), 'the error screen: ' + last(h.rec.loads).url.slice(0, 30));
      assert.strictEqual(await h.invoke('account:welcome', h.pageEvent(), 'skip'), true);
      assert.ok(await dashboardLoaded(h));
      assert.strictEqual(last(h.rec.loads).url, h.dashUrl);
      assert.strictEqual(readState(home).welcome.outcome, 'skipped');
    });
  });
  await test('Skip while the sign-in is waiting closes the listener: a late callback has nowhere to land', async () => {
    await scenario({ env: { CHEAPER_ACCOUNT_BASE: hole.base } }, async (h) => {
      await launch(h); await h.invoke('account:welcome', h.pageEvent(), 'login');
      const u = new URL(h.rec.opened[0]); const lb = new URL(u.searchParams.get('redirect_uri'));
      await h.invoke('account:welcome', h.pageEvent(), 'skip'); assert.ok(await dashboardLoaded(h));
      const late = await fake.call('GET', '/callback?code=' + 'C'.repeat(43) + '&state=' + u.searchParams.get('state'), {}, null, Number(lb.port)).then((r) => r.status, (e) => e.code);
      assert.ok(late === 'ECONNREFUSED' || late === 'ECONNRESET', String(late));
    });
  });

  // ---- more sections are inserted above this line
  await hole.close();
  await fake.close(); await gw.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account skip tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
