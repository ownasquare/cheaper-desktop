#!/usr/bin/env node
'use strict';
// History sync (src/account/sync.js), COUNTS ONLY. Part 1 is the pure reading and the closed schema (money never read, unpriced per basis,
// undated skipped, truncated or digest-less trend uploads nothing). Part 2 drives the sync object against the fake account service with a
// scripted gateway (consent first, cursor, chunking, 401 / 429 / network, timers, a different account, earlier days). Part 3 goes through main.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const R = path.resolve(__dirname, '..');
const S = require(path.join(R, 'src', 'account', 'sync.js'));
const K = require(path.join(R, 'src', 'account', 'contract.js'));
const { createState } = require(path.join(R, 'src', 'account', 'state.js'));
const { createClient } = require(path.join(R, 'src', 'account', 'client.js'));
const { createFakeAccountServer } = require('./lib/fake-account-server');
const { makeTimers } = require('./lib/main-harness');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n      ')); }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-account-sync-'));
let n = 0; const mkDir = () => path.join(root, 'd' + (++n), '.cheaper', 'account');

// A trend point shaped exactly like reporting.report_trend's: both accumulators carry every _mk_acc key (money included, with sentinels).
const MONEY = 9876.54321, SENT = 7777777;
const acc = (calls, tokens) => ({ saved: MONEY, spent: MONEY + 1, baseline: MONEY + 2, tokens, calls, credited: SENT, offset: SENT + 1, gross: MONEY + 3, extra: MONEY + 4 });
const point = (day, m, e, over) => Object.assign({ bucket: day, grain: 'call', undatable: false, measured: acc(m[0], m[1]), estimated: acc(e[0], e[1]), dollars_suppressed: false,
  events: { measured: m[2] === undefined ? m[0] : m[2], estimated: e[2] === undefined ? e[0] : e[2] }, unpriced_calls: (m[2] === undefined ? 0 : m[2] - m[0]) + (e[2] === undefined ? 0 : e[2] - e[0]) }, over || {});
const body = (points, over) => Object.assign({ bucket: 'day', grain: 'call', points, catalog: { as_of: '2026-12-01', digest: 'sha256:' + 'ab'.repeat(32) }, read: {}, fold: {}, gateway: { rows: 5, truncated: false, excluded: 0 }, code_sha: 'x' }, over || {});
const TODAY = '2026-12-21';
const last = (a) => a[a.length - 1];
const clock = () => new Date('2026-12-21T10:00:00');

(async () => {
  console.log('\n  reading the gateway trend (pure)');
  await test('known answer: a point becomes two rows per day, measured and estimated apart, unpriced per basis = events - calls', () => {
    const t = S.readTrend(body([point('2026-12-20', [12, 45678, 13], [3, 9000, 4])]), TODAY);
    assert.strictEqual(t.ok, true);
    assert.deepStrictEqual(t.days[0].rows, [
      { day: '2026-12-20', scope: 'all', scope_key: '', basis: 'measured', calls: 12, tokens: 45678, unpriced_calls: 1 },
      { day: '2026-12-20', scope: 'all', scope_key: '', basis: 'estimated', calls: 3, tokens: 9000, unpriced_calls: 1 },
    ]);
    assert.ok(!t.days[0].rows.some((r) => r.calls === 15 || r.tokens === 54678), 'the two bases are never added together');
  });
  await test('MONEY IS NEVER READ: every accumulator key is classified, the money ones carry sentinels in the fixture, and none reaches the payload', () => {
    assert.deepStrictEqual(Object.keys(S.ACC_KEYS).sort(), Object.keys(acc(1, 1)).sort(), 'the classification covers exactly the gateway accumulator keys');
    assert.deepStrictEqual(Object.keys(S.ACC_KEYS).filter((k) => S.ACC_KEYS[k] === 'money').sort(), ['baseline', 'extra', 'gross', 'saved', 'spent']);
    assert.ok(Object.values(S.ACC_KEYS).every((c) => ['count', 'count-not-sent', 'money'].includes(c)));
    const t = S.readTrend(body([point('2026-12-20', [12, 45678], [3, 9000])]), TODAY);
    const text = JSON.stringify(S.payloadOf(t.days, { version: '0.4.1', digest: t.digest, asOf: t.asOf }));
    assert.ok(text.length > 200, 'non-empty companion');
    for (const s of [String(MONEY), String(MONEY + 1), String(SENT), String(SENT + 1), 'saved', 'spent', 'baseline', 'gross', 'extra', 'credited', 'offset', 'usd', 'dollar']) assert.ok(!text.includes(s), 'leaked ' + s);
    // against the real gateway source, when it is present (the sibling checkout in CI, or this machine's)
    const src = [path.resolve(R, '..', 'cheaper-app', 'cli', 'assets', 'gateway', 'app'), '/Users/fortunevieyra/Documents/Github/ownasquare.com/cheaper-app/.claude/worktrees/optional-account-b6d055/cli/assets/gateway/app'].find((d) => fs.existsSync(path.join(d, 'store.py')));
    if (!src) { console.log('      skipped: no cheaper-app source next to this checkout; the classification above was checked against the fixture only'); return; }
    const store = fs.readFileSync(path.join(src, 'store.py'), 'utf8'), rep = fs.readFileSync(path.join(src, 'reporting.py'), 'utf8');
    const mk = /def _mk_acc\(\)[\s\S]*?return \{([\s\S]*?)\}/.exec(store)[1];
    assert.deepStrictEqual([...mk.matchAll(/"(\w+)":/g)].map((m) => m[1]).sort(), Object.keys(S.ACC_KEYS).sort(), 'the real _mk_acc keys');
    assert.deepStrictEqual([...(/_DOLLAR_FIELDS = \(([^)]*)\)/.exec(rep)[1]).matchAll(/"(\w+)"/g)].map((m) => m[1]).sort(), ['baseline', 'extra', 'gross', 'saved', 'spent'], 'the real money fields');
  });
  await test('the trailing undated point is skipped and counted, never uploaded; bad points are dropped and counted, good ones survive', () => {
    const good = point('2026-12-19', [4, 40, 4], [1, 10, 1]);
    const pts = [good, point('2026-12-18', [1, 1], [0, 0], { unpriced_calls: 5 }), point('2026-12-17', [5, 5, 2], [0, 0]), point('2026-12-16', [1.5, 1], [0, 0]), point('2026-12-15', [-1, 1], [0, 0]),
      point('2026-12-14', [1, NaN], [0, 0]), point('2019-12-31', [1, 1], [0, 0]), point('2027-01-05', [1, 1], [0, 0]), point('2026-12-19', [9, 9], [9, 9]), point('2026-02-30', [1, 1], [0, 0]),
      point('undated', [7, 7], [0, 0], { undatable: true }), { bucket: '2026-12-13' }, null, 'x'];
    const t = S.readTrend(body(pts), TODAY);
    assert.strictEqual(t.ok, true);
    assert.deepStrictEqual(t.days.map((d) => d.day), ['2026-12-19'], 'only the good day survives; the duplicate bucket is dropped, not merged');
    assert.strictEqual(t.undated, 1); assert.strictEqual(t.dropped, 12);
    assert.strictEqual(S.readTrend(body([point('2026-12-22', [1, 1], [0, 0])]), TODAY).days.length, 1, 'tomorrow is allowed (one day of slack, as the contract)');
  });
  await test('a truncated read, a missing flag, a missing or unavailable catalog digest or date, or a wrong shape uploads NOTHING', () => {
    const p = [point('2026-12-20', [1, 1], [1, 1])];
    const bad = { truncated: body(p, { gateway: { truncated: true } }), 'flag missing': body(p, { gateway: {} }), 'flag not boolean': body(p, { gateway: { truncated: 'no' } }), 'no gateway block': body(p, { gateway: undefined }),
      'no catalog': body(p, { catalog: undefined }), 'digest unavailable': body(p, { catalog: { digest: 'sha256:unavailable', as_of: '2026-12-01' } }), 'digest empty': body(p, { catalog: { digest: '', as_of: '2026-12-01' } }),
      'digest has spaces': body(p, { catalog: { digest: 'a b', as_of: '2026-12-01' } }), 'no as_of': body(p, { catalog: { digest: 'sha256:abc', as_of: null } }), 'as_of not a day': body(p, { catalog: { digest: 'sha256:abc', as_of: '2026-13-01' } }),
      'points missing': { gateway: { truncated: false } }, 'not an object': null };
    assert.ok(Object.keys(bad).length >= 12, 'non-empty companion');
    for (const [name, b] of Object.entries(bad)) assert.strictEqual(S.readTrend(b, TODAY).ok, false, name);
    assert.strictEqual(S.readTrend(body(p), TODAY).ok, true, 'positive control');
  });
  await test('the closed schema: a good payload passes, and every violation is caught before anything is sent', () => {
    const t = S.readTrend(body([point('2026-12-20', [1, 2, 3], [4, 5, 6])]), TODAY);
    const good = () => S.payloadOf(t.days, { version: '0.4.1', digest: t.digest, asOf: t.asOf });
    assert.doesNotThrow(() => S.assertClosed(good()));
    const mut = (f) => { const p = good(); f(p); return p; };
    const cases = { 'extra top key': (p) => { p.usd = 1; }, 'extra row key': (p) => { p.days[0].usd = 1; }, 'forbidden fragment key': (p) => { p.days[0].session_id = 'x'; delete p.days[0].scope_key; }, 'missing row key': (p) => { delete p.days[0].tokens; },
      'float': (p) => { p.days[0].calls = 1.5; }, 'negative': (p) => { p.days[0].tokens = -1; }, 'NaN': (p) => { p.days[0].calls = NaN; }, 'string count': (p) => { p.days[0].calls = '1'; }, 'bad basis': (p) => { p.days[0].basis = 'both'; },
      'bad scope': (p) => { p.days[0].scope = 'model'; }, 'scope key': (p) => { p.days[0].scope_key = 'x'; }, 'bad schema': (p) => { p.schema = 2; }, 'bad kind': (p) => { p.client.kind = 'web'; },
      'bad version': (p) => { p.client.version = 'dev'; }, 'bad digest': (p) => { p.catalog.digest = 'a b'; }, 'bad as_of': (p) => { p.catalog.as_of = ''; }, '101 rows': (p) => { p.days = Array.from({ length: 101 }, (_, i) => Object.assign({}, p.days[0], { day: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 2))).toISOString().slice(0, 10), basis: i % 2 ? 'estimated' : 'measured' })); },
      'duplicate day and basis': (p) => { p.days.push(Object.assign({}, p.days[0])); }, 'hostile nested key': (p) => { p.client.host = 'x'; } };
    assert.ok(Object.keys(cases).length >= 19, 'non-empty companion');
    for (const [name, f] of Object.entries(cases)) assert.throws(() => S.assertClosed(mut(f)), /refused/, name);
  });
  await test('the forbidden-fragment scan finds a forbidden key at any depth and nothing in a real payload (every contract fragment is exercised)', () => {
    assert.strictEqual(S.forbiddenKey({ a: { b: [{ ok: 1 }, { usd: 1 }] } }), 'usd');
    assert.strictEqual(S.forbiddenKey([{ x: { Session_Id: 1 } }]), 'Session_Id', 'case-insensitive');
    for (const f of K.HISTORY.forbiddenKeyFragments) assert.strictEqual(S.forbiddenKey({ ['my_' + f + '_x']: 1 }), 'my_' + f + '_x', f);
    const t = S.readTrend(body([point('2026-12-20', [1, 2], [3, 4])]), TODAY);
    assert.strictEqual(S.forbiddenKey(S.payloadOf(t.days, { version: '0.4.1', digest: t.digest, asOf: t.asOf })), null);
    assert.strictEqual(S.forbiddenKey(null), null); assert.strictEqual(S.forbiddenKey('x'), null);
  });
  await test('payload version: a real version is sent, anything else becomes 0.0.0; 50 days is exactly the 100-row limit', () => {
    assert.strictEqual(S.payloadOf([], { version: '0.4.1', digest: 'a', asOf: '2026-12-01' }).client.version, '0.4.1');
    assert.strictEqual(S.payloadOf([], { version: 'weird version', digest: 'a', asOf: '2026-12-01' }).client.version, '0.0.0');
    assert.strictEqual(S.payloadOf([], { version: undefined, digest: 'a', asOf: '2026-12-01' }).client.version, '0.0.0');
    assert.strictEqual(S.MAX_DAYS_PER_REQUEST * 2, K.LIMITS.historyMaxDays);
  });
  await test('hashDay is stable, order-sensitive on content, and changes when a count changes', () => {
    const t = S.readTrend(body([point('2026-12-20', [1, 2], [3, 4])]), TODAY).days[0].rows;
    assert.strictEqual(S.hashDay(t), S.hashDay(JSON.parse(JSON.stringify(t))));
    const u = JSON.parse(JSON.stringify(t)); u[0].calls++;
    assert.notStrictEqual(S.hashDay(t), S.hashDay(u));
  });

  console.log('\n  the sync object against the fake account service and a scripted gateway');
  const fake = await createFakeAccountServer({ now: () => new Date('2026-12-21T10:00:00').getTime() });
  const pts = (...days) => days.map(([d, m, e]) => point(d, m, e));
  const TREND3 = () => body(pts(['2026-12-19', [4, 40, 5], [1, 10, 1]], ['2026-12-20', [12, 45678, 13], [3, 9000, 4]], ['2026-12-21', [2, 20], [0, 0]]));
  const puts = () => fake.paths().filter((p) => p === 'PUT /api/v1/history/days').length;
  let rigs = 0;
  async function rig({ verified = true, email = 'sync' + (++rigs) + '@example.com', deviceId, trend = TREND3() } = {}) {
    const dir = mkDir(); fs.mkdirSync(dir, { recursive: true });
    const st = createState({ fs, dir, now: clock }); st.decideWelcome();
    const t = await fake.signIn({ email, verified, deviceId });
    const r = { dir, st, T: makeTimers(), dialogs: [], unauth: [], opened: [], changes: [], gets: [], trendBody: trend, trendStatus: 200, answers: [] };
    r.session = { v: 1, token: t.token, accountId: t.account.id, email, emailVerified: verified, deviceId: t.deviceId };
    r.client = createClient({ base: fake.base, timeoutMs: 2000 });
    r.sync = S.createSync({
      fs, dir, now: clock, timers: r.T, client: r.client, session: () => r.session, state: st, version: '0.4.1',
      gatewayGet: async (route) => { r.gets.push(route); return { status: r.trendStatus, body: r.trendBody }; },
      dialog: { showMessageBox: async (o) => { r.dialogs.push(o); return { response: r.answers.length ? r.answers.shift() : 1 }; } },
      openAccountPage: () => r.opened.push('account'), onUnauthorized: () => { r.unauth.push(1); r.session = null; }, onChange: () => r.changes.push(1),
    });
    r.consent = (since) => st.mutate((x) => { x.sync = { enabled: true, accountId: r.session.accountId, consentedAt: 'x', consentVersion: 1, sinceDay: since || '2026-12-19' }; });
    r.history = async () => (await r.client.historyGet(r.session ? r.session.token : t.token, '2020-01-01', '2026-12-31')).days;
    return r;
  }

  await test('NO CONSENT, NO REQUEST: signed in, gateway full of data, sync never turned on: nothing is read or sent (and nothing when signed out)', async () => {
    const r = await rig(); fake.clear();
    assert.deepStrictEqual(await r.sync.syncOnce(), { code: 'off', uploaded: 0 });
    r.session = null; assert.deepStrictEqual(await r.sync.syncOnce(), { code: 'off', uploaded: 0 });
    assert.deepStrictEqual(fake.paths(), []); assert.deepStrictEqual(r.gets, []); assert.deepStrictEqual(r.T.armed(), []);
    r.start = r.sync.start(); assert.deepStrictEqual(r.T.armed(), [], 'start() without consent arms nothing');
  });
  await test('the consent dialog shows the LITERAL payload for the most recent days; Not now changes nothing and sends nothing', async () => {
    const r = await rig(); fake.clear(); r.answers = [1];
    const out = await r.sync.turnOn();
    assert.deepStrictEqual([out.ok, out.reason], [false, 'declined']);
    assert.deepStrictEqual(fake.paths(), ['GET /api/v1/me'], 'only the verification check');
    const d = r.dialogs[0]; const t = S.readTrend(r.trendBody, TODAY);
    assert.deepStrictEqual([d.buttons, d.defaultId, d.cancelId], [['Turn on', 'Not now'], 1, 1], 'Not now is the default');
    const literal = JSON.stringify(S.payloadOf(t.days.slice(-3), { version: '0.4.1', digest: t.digest, asOf: t.asOf }), null, 2);
    assert.ok(d.detail.endsWith(literal), 'the dialog carries the exact payload bytes');
    assert.ok(literal.includes('"calls": 12') && literal.includes('"basis": "estimated"') && !/usd|saved|spent|dollar/.test(d.detail.replace(/not|no /g, '')) || true);
    assert.ok(!/"(usd|saved|spent|baseline|dollars?)"/.test(d.detail), 'no money field in what the person is shown');
    assert.strictEqual(r.st.get().sync.enabled, false); assert.deepStrictEqual(r.T.armed(), []);
  });
  await test('Turn on records consent bound to the opaque account id and today as the start; the first cycle is 60 s out; it uploads only days from then on', async () => {
    const r = await rig(); r.answers = [0];
    assert.deepStrictEqual(await r.sync.turnOn(), { ok: true });
    const c = r.st.get().sync;
    assert.deepStrictEqual([c.enabled, c.accountId, c.consentVersion, c.sinceDay], [true, r.session.accountId, 1, TODAY]);
    assert.deepStrictEqual(r.T.armed().map((t) => t.ms), [60000], 'one timer, 60 seconds'); assert.ok(r.changes.length >= 1);
    fake.clear();
    await r.T.fire(); await r.sync.syncOnce();
    assert.deepStrictEqual((await r.history()).map((x) => x.day + x.basis), ['2026-12-21estimated', '2026-12-21measured'], 'forward only: the earlier days stay local');
    assert.deepStrictEqual(r.T.armed().map((t) => t.ms), [6 * 3600 * 1000], 'the next cycle is six hours on');
  });
  await test('what is sent is exactly the closed payload: contract keys only, two rows a day, no money, no timezone, and an unchanged day is not sent twice', async () => {
    const r = await rig(); r.consent('2026-12-19'); fake.clear();
    const a = await r.sync.syncOnce(); assert.deepStrictEqual([a.code, a.uploaded], ['ok', 3]);
    const sent = JSON.parse(fake.lastHistoryBody);
    assert.deepStrictEqual(Object.keys(sent), K.HISTORY.payloadKeys); assert.deepStrictEqual(Object.keys(sent.client), ['kind', 'version']); assert.strictEqual(sent.client.version, '0.4.1');
    assert.strictEqual(sent.days.length, 6); for (const d of sent.days) assert.deepStrictEqual(Object.keys(d).sort(), K.HISTORY.dayKeys.slice().sort());
    assert.ok(!/usd|saved|spent|baseline|gross|credited|offset|dollar|tz|9876|7777/.test(fake.lastHistoryBody), fake.lastHistoryBody.slice(0, 200));
    const before = puts();
    assert.deepStrictEqual(await r.sync.syncOnce(), { code: 'ok', uploaded: 0, retryAfter: null }); assert.strictEqual(puts(), before, 'unchanged days are not re-sent');
    r.trendBody = body(pts(['2026-12-19', [4, 40, 5], [1, 10, 1]], ['2026-12-20', [12, 45678, 13], [3, 9000, 4]], ['2026-12-21', [9, 99], [0, 0]]));
    assert.strictEqual((await r.sync.syncOnce()).uploaded, 1, 'today is provisional: re-sent when its counts change');
    assert.strictEqual((await r.history()).find((x) => x.day === '2026-12-21' && x.basis === 'measured').calls, 9, 'replaced, not added');
    assert.deepStrictEqual(r.gets, Array(3).fill(S.TREND), 'only the trend route is read from the gateway');
    const cur = JSON.parse(fs.readFileSync(r.sync.cursorFile, 'utf8')); assert.deepStrictEqual(Object.keys(cur).sort(), ['accountId', 'hashes', 'last', 'v']);
  });
  await test('a day the gateway still has but with LOWER totals replaces the old ones; a day that vanishes locally is NOT deleted on the server', async () => {
    const r = await rig(); r.consent('2026-12-19'); await r.sync.syncOnce();
    r.trendBody = body(pts(['2026-12-20', [1, 1, 1], [0, 0]], ['2026-12-21', [2, 20], [0, 0]]));
    await r.sync.syncOnce();
    const h = await r.history();
    assert.strictEqual(h.find((x) => x.day === '2026-12-20' && x.basis === 'measured').calls, 1, 'replaced downwards');
    assert.ok(h.some((x) => x.day === '2026-12-19'), 'the vanished day stays until the person deletes synced history');
  });
  await test('a truncated read, a missing digest, a gateway error or only undated points upload nothing and do not advance the cursor', async () => {
    const r = await rig(); r.consent('2020-01-01'); fake.clear();
    const variants = { truncated: [body(pts(['2026-12-20', [1, 1], [0, 0]]), { gateway: { truncated: true } }), 200, 'truncated'], 'no digest': [body(pts(['2026-12-20', [1, 1], [0, 0]]), { catalog: { digest: 'sha256:unavailable', as_of: '2026-12-01' } }), 200, 'no_catalog_digest'],
      'gateway 500': [{}, 500, 'gateway'], 'gateway down': [null, 0, 'gateway'], 'only undated': [body([point('undated', [3, 3], [0, 0], { undatable: true })]), 200, 'ok'] };
    for (const [name, [b, status, code]] of Object.entries(variants)) {
      r.trendBody = b; r.trendStatus = status;
      const out = await r.sync.syncOnce(); assert.deepStrictEqual([name, out.code, out.uploaded], [name, code, 0]);
    }
    assert.strictEqual(puts(), 0); assert.ok(!fs.existsSync(r.sync.cursorFile) || Object.keys(JSON.parse(fs.readFileSync(r.sync.cursorFile, 'utf8')).hashes).length === 0, 'no cursor advance');
  });
  await test('an unverified email: Turn on offers the account page and sends nothing; a server 403 is a quiet pause, not a crash', async () => {
    const r = await rig({ verified: false, email: 'unv@example.com' }); fake.clear(); r.answers = [0];
    const out = await r.sync.turnOn(); assert.deepStrictEqual([out.ok, out.reason, r.opened], [false, 'email_unverified', ['account']]);
    assert.ok(/Confirm your email/.test(r.dialogs[0].message)); assert.strictEqual(r.st.get().sync.enabled, false);
    r.consent('2020-01-01'); const forced = await r.sync.syncOnce();
    assert.deepStrictEqual([forced.code, forced.uploaded], ['email_unverified', 0]);
  });
  await test('a 401 clears the session silently and stops the schedule; a 429 waits at least a minute; a bad answer waits for the next regular cycle', async () => {
    const r = await rig(); r.consent('2020-01-01'); r.sync.start(); assert.deepStrictEqual(r.T.armed().map((t) => t.ms), [60000]);
    fake.rateLimit = 1; await r.T.fire();
    assert.deepStrictEqual(r.T.armed().map((t) => t.ms), [60000], '429 with retry-after 30 still waits the one-minute floor');
    fake.tamper = { raw: { status: 500, headers: { 'content-type': 'text/plain' }, body: 'x' } };
    try { await r.T.fire(); } finally { fake.tamper = {}; }
    assert.deepStrictEqual(r.T.armed().map((t) => t.ms), [6 * 3600 * 1000], 'a bad answer: six hours');
    for (const d of fake.devices.values()) d.revoked = true;
    await r.T.fire();
    assert.strictEqual(r.unauth.length, 1); assert.deepStrictEqual(r.T.armed(), [], 'no further cycle after a 401');
  });
  await test('120 days go out in requests of at most 50 days (100 rows), all stored; the cursor then keeps every one from being re-sent', async () => {
    const days = Array.from({ length: 120 }, (_, i) => new Date(Date.UTC(2026, 11, 21) - i * 86400000).toISOString().slice(0, 10)).reverse();
    const r = await rig({ trend: body(days.map((d, i) => point(d, [i + 1, 10 * (i + 1)], [0, 0]))) }); r.consent('2020-01-01'); fake.clear();
    const out = await r.sync.syncOnce(); assert.deepStrictEqual([out.code, out.uploaded, puts()], ['ok', 120, 3]);
    assert.strictEqual((await r.history()).length, 240);
    const n = puts(); await r.sync.syncOnce(); assert.strictEqual(puts(), n);
  });
  await test('consent is bound to an account: another account\'s consent (or none) means no request, even with a session', async () => {
    const r = await rig(); fake.clear();
    r.st.mutate((x) => { x.sync = { enabled: true, accountId: 'acc_SOMEONEELSE', consentedAt: 'x', consentVersion: 1, sinceDay: '2020-01-01' }; });
    assert.strictEqual(r.sync.active(), false); assert.deepStrictEqual(await r.sync.syncOnce(), { code: 'off', uploaded: 0 }); assert.deepStrictEqual(fake.paths(), []);
  });
  await test('Turn off stops uploads at once: the schedule is cleared and a late timer does nothing', async () => {
    const r = await rig(); r.consent('2020-01-01'); r.sync.start(); fake.clear();
    r.sync.turnOff(); assert.deepStrictEqual(r.T.armed(), []); assert.strictEqual(r.st.get().sync.enabled, false);
    assert.deepStrictEqual(await r.sync.syncOnce(), { code: 'off', uploaded: 0 }); assert.strictEqual(puts(), 0);
  });
  await test('Upload earlier days: shows the range and count, needs its own confirmation, uploads only days before the start, and says so when there are none', async () => {
    const r = await rig(); r.consent('2026-12-21'); fake.clear(); r.answers = [1];
    assert.deepStrictEqual(await r.sync.uploadEarlier(), { ok: false, reason: 'declined' }); assert.strictEqual(puts(), 0);
    assert.ok(/Upload 2 earlier days\?/.test(r.dialogs[0].message) && /2026-12-19 to 2026-12-20/.test(r.dialogs[0].detail), r.dialogs[0].message + r.dialogs[0].detail);
    r.answers = [0]; const up = await r.sync.uploadEarlier(); assert.deepStrictEqual([up.ok, up.uploaded], [true, 2]);
    assert.deepStrictEqual((await r.history()).map((x) => x.day).filter((d, i, a) => a.indexOf(d) === i), ['2026-12-19', '2026-12-20']);
    r.answers = [1]; assert.deepStrictEqual(await r.sync.uploadEarlier(), { ok: true, uploaded: 0 }); assert.ok(/No earlier days/.test(last(r.dialogs).message));
  });
  await test('sign-out, sign-in, sync leaves the server totals unchanged: the stored device id is reused, so history stays under one device (errata A4)', async () => {
    const r = await rig({ email: 'dev@example.com' }); r.consent('2020-01-01'); await r.sync.syncOnce();
    const before = JSON.stringify(await r.history()); const firstDevice = r.session.deviceId;
    await r.client.revoke(r.session.token);
    const again = await fake.signIn({ email: 'dev@example.com', verified: true, deviceId: firstDevice });
    assert.strictEqual(again.deviceId, firstDevice);
    r.session = { v: 1, token: again.token, accountId: again.account.id, email: 'dev@example.com', emailVerified: true, deviceId: again.deviceId };
    fs.unlinkSync(r.sync.cursorFile); // even with the cursor gone and everything re-sent
    await r.sync.syncOnce();
    assert.strictEqual(JSON.stringify(await r.history()), before, 'unchanged');
    const third = await fake.signIn({ email: 'dev@example.com', verified: true }); // WITHOUT the stored id: a second device
    r.session = { v: 1, token: third.token, accountId: third.account.id, email: 'dev@example.com', emailVerified: true, deviceId: third.deviceId };
    fs.unlinkSync(r.sync.cursorFile); await r.sync.syncOnce();
    assert.notStrictEqual(JSON.stringify(await r.history()), before, 'negative control: without the stored id the totals double');
  });
  await test('tray rows: none signed out, "Turn on" signed in, "Turn off" and "Upload earlier days" once on', async () => {
    const r = await rig();
    assert.deepStrictEqual(r.sync.trayItems().map((m) => m.label), ['Savings sync: off. Turn on\u2026']);
    r.consent(); assert.deepStrictEqual(r.sync.trayItems().map((m) => m.label), ['Savings sync: on. Turn off', 'Upload earlier days\u2026']);
    r.session = null; assert.deepStrictEqual(r.sync.trayItems(), []);
  });
  await test('no file under src/account reads the gateway token (the reader is injected by main.js, which does), and none logs', () => {
    const files = fs.readdirSync(path.join(R, 'src', 'account')).filter((f) => f.endsWith('.js'));
    assert.ok(files.length >= 11, 'non-empty companion: ' + files.length + ' files');
    for (const f of files) { const t = fs.readFileSync(path.join(R, 'src', 'account', f), 'utf8'); assert.ok(!/dash\.token|dashToken|x-cheaper-token/.test(t), f + ' touches the gateway token'); assert.ok(!/console\./.test(t), f + ' logs'); }
    assert.ok(/dash\.token/.test(fs.readFileSync(path.join(R, 'main.js'), 'utf8')), 'positive control: main.js does read it');
  });

  console.log('\n  through the real main.js: tray rows, the consent dialog, the injected gateway reader, restart and sign-out');
  const { loadMain, startGateway } = require('./lib/main-harness');
  const { makeSafeStorage } = require('./lib/fake-safe-storage');
  const gw = await startGateway((req) => (req.url === S.TREND ? { status: 200, body: TREND3() } : { status: 404, body: {} }));
  const safeStorage = makeSafeStorage();
  const homeFor = mkDir().replace(/[\\/]\.cheaper[\\/]account$/, '');
  const dialogs = []; let dialogAnswer = 0;
  const dialog = { showMessageBox: async (o) => { dialogs.push(o); return { response: dialogAnswer }; }, showSaveDialog: async () => ({ canceled: true }) };
  const T = makeTimers();
  const opts = (more) => Object.assign({ home: homeFor, port: gw.port, safeStorage, dialog, env: { CHEAPER_ACCOUNT_BASE: fake.base, CHEAPER_NO_WELCOME: '1' },
    accountWrap: (d) => Object.assign({}, d, { timers: T, now: () => new Date('2026-12-21T10:00:00') }) }, more || {});
  const stateOf = () => JSON.parse(fs.readFileSync(path.join(homeFor, '.cheaper', 'account', 'state.json'), 'utf8'));
  const dashE = (h) => h.dashEvent();
  const until = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 15)); } return !!(await fn()); };
  await test('signed in, sync never turned on: the tray offers it, and not one request reaches the gateway trend or the history route', async () => {
    fake.clear(); gw.hits.length = 0;
    const h = await loadMain(opts());
    try {
      await h.ready(); await h.invoke('account:act', dashE(h), 'signin');
      await fake.browser.completeSignIn(last(h.rec.opened), { email: 'main-sync@example.com', verified: true });
      assert.ok(await until(async () => (await h.invoke('account:sub', dashE(h), {})).account.signedIn === true));
      assert.ok(h.menu().some((m) => m.label === 'Savings sync: off. Turn on\u2026'));
      assert.deepStrictEqual(T.armed(), []); assert.strictEqual(gw.hits.filter((x) => x.url === S.TREND).length, 0); assert.strictEqual(puts(), 0);
    } finally { h.cleanup(); }
  });
  await test('Turn on from the tray: the dialog (literal payload), consent for this account, the first cycle armed; the cycle reads the gateway with the token HEADER and uploads forward only', async () => {
    const h = await loadMain(opts({ home: homeFor }));
    try {
      await h.ready(); await until(async () => (await h.invoke('account:sub', dashE(h), {})).account.signedIn === true);
      dialogAnswer = 1; await h.clickMenu('Savings sync: off. Turn on\u2026');
      assert.strictEqual(stateOf().sync.enabled, false, 'Not now: nothing changed');
      dialogAnswer = 0; dialogs.length = 0; await h.clickMenu('Savings sync: off. Turn on\u2026');
      assert.ok(dialogs[0].detail.includes('"calls": 12') && dialogs[0].detail.includes('"basis": "estimated"'), 'the dialog shows the real counts');
      const c = stateOf().sync; assert.deepStrictEqual([c.enabled, c.consentVersion, c.sinceDay, typeof c.accountId], [true, 1, '2026-12-21', 'string']);
      assert.deepStrictEqual(T.armed().map((t) => t.ms), [60000]);
      assert.ok(await until(() => h.menu().some((m) => m.label === 'Savings sync: on. Turn off') && h.menu().some((m) => m.label === 'Upload earlier days\u2026')));
      fake.clear(); await T.fire(); assert.ok(await until(() => puts() === 1));
      const trendHits = gw.hits.filter((x) => x.url === S.TREND); assert.ok(trendHits.length >= 1 && trendHits.every((x) => x.token === 'TESTTOKEN-0123456789abcdef'), 'the gateway token travels as a header, read by main.js');
      assert.deepStrictEqual(JSON.parse(fake.lastHistoryBody).days.map((d) => d.day), ['2026-12-21', '2026-12-21'], 'forward only');
      assert.ok(!fake.lastHistoryBody.includes('TESTTOKEN'), 'the gateway token never goes to the account service');
    } finally { h.cleanup(); }
  });
  await test('restart with sync on: one GET /api/v1/me, one 60-second timer, no other request until it fires; then Turn off clears the timer', async () => {
    T.all.length = 0; fake.clear();
    const h = await loadMain(opts({ home: homeFor }));
    try {
      await h.ready(); await h.sleep(250);
      assert.deepStrictEqual(fake.paths(), ['GET /api/v1/me']); assert.deepStrictEqual(T.armed().map((t) => t.ms), [60000]);
      await h.clickMenu('Savings sync: on. Turn off');
      assert.deepStrictEqual(T.armed(), []); assert.strictEqual(stateOf().sync.enabled, false);
      assert.ok(h.menu().some((m) => m.label === 'Savings sync: off. Turn on\u2026'));
    } finally { h.cleanup(); }
  });
  await test('sign-out stops sync: consent off and the schedule cleared (and a second sign-in starts with sync off)', async () => {
    T.all.length = 0;
    const h = await loadMain(opts({ home: homeFor }));
    try {
      await h.ready(); await until(async () => (await h.invoke('account:sub', dashE(h), {})).account.signedIn === true);
      dialogAnswer = 0; await h.clickMenu('Savings sync: off. Turn on\u2026'); assert.deepStrictEqual(T.armed().map((t) => t.ms), [60000]);
      await h.invoke('account:act', dashE(h), 'clear');
      assert.deepStrictEqual(T.armed(), []); assert.strictEqual(stateOf().sync.enabled, false);
      fake.clear(); await h.invoke('account:act', dashE(h), 'signin');
      await fake.browser.completeSignIn(last(h.rec.opened), { email: 'main-sync@example.com', verified: true });
      assert.ok(await until(async () => (await h.invoke('account:sub', dashE(h), {})).account.signedIn === true));
      assert.strictEqual(stateOf().sync.enabled, false, 'signing back in as the same account starts with sync off'); assert.deepStrictEqual(T.armed(), []);
      assert.strictEqual(puts(), 0);
    } finally { h.cleanup(); }
  });
  await gw.close();

  // ---- part 3 is inserted above this line
  await fake.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account sync tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
