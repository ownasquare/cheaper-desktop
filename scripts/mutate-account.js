#!/usr/bin/env node
'use strict';
// Red-green-red for the account layer's guards. For each named mutation: copy the tree, change ONE guarded line (the anchor must occur
// exactly once and the file must really change), run the named test, and require it to go RED on the named case. A control run of every
// test first proves each is green on the unmutated copy. Not part of `npm test` (it runs ~40 copies of the tests); run it on demand:
//   node scripts/mutate-account.js            (all)       node scripts/mutate-account.js M07 M12   (some)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const R = path.resolve(__dirname, '..');
const T = {
  contract: 'scripts/test-account-contract.js', state: 'scripts/test-account-state.js', welcome: 'scripts/test-account-welcome.js', signin: 'scripts/test-account-signin.js',
  vault: 'scripts/test-account-vault.js', skip: 'scripts/test-account-skip.js', flow: 'scripts/test-account-flow.js', sync: 'scripts/test-account-sync.js',
  main: 'scripts/test-main-analytics.js', deeplink: 'scripts/check-deeplink.js',
};
const M = (id, file, find, replace, test, expect) => ({ id, file, find, replace, test: T[test], expect });
const MUTATIONS = [
  M('M01', 'src/account/state.js', 'back.state.welcome.shownAt === s.welcome.shownAt && ', '', 'state', 'a read-back that does not return'),
  M('M02', 'src/account/state.js', "return e && e.code === 'ENOENT' ? { kind: 'absent' } : { kind: 'error' };", "return { kind: 'absent' };", 'state', 'read errors other than'),
  M('M03', 'src/account/state.js', '{ mode: 0o600 });\n      fs.renameSync(tmp, file);', '{ mode: 0o644 });\n      fs.renameSync(tmp, file);', 'state', 'the file is 0600'),
  M('M04', 'src/account/config.js', "if (!isPackaged && typeof raw === 'string'", "if (typeof raw === 'string'", 'state', 'a packaged build ignores'),
  M('M05', 'src/account/config.js', '([1-9][0-9]{0,4})$/', '([1-9][0-9]{0,4})/', 'state', 'hostile or malformed overrides'),
  M('M06', 'src/account/welcome.js', "c === 'skip' ? ' autofocus'", "c === 'create' ? ' autofocus'", 'welcome', 'screen A: three real buttons'),
  M('M07', 'src/account/welcome.js', ".update(SCRIPT, 'utf8').digest('base64')", ".update(SCRIPT + ' ', 'utf8').digest('base64')", 'welcome', 'exactly one inline script'),
  M('M08', 'src/account/welcome.js', "muted: '#9a9aa4', card: '#141418'", "muted: '#55555f', card: '#141418'", 'welcome', 'light and dark are separate contracts'),
  M('M09', 'src/account/loopback.js', " || !safeEqual(got('state'), state)", '', 'signin', 'anything but the exact callback'),
  M('M10', 'src/account/loopback.js', " || req.headers.host !== '127.0.0.1:' + port", '', 'signin', 'anything but the exact callback'),
  M('M11', 'src/account/client.js', "if (id !== 'token' && id !== 'health' && !RE.deviceToken.test(String(token || '')))", 'if (false)', 'signin', 'a malformed token never leaves'),
  M('M12', 'src/account/client.js', '!RE.deviceToken.test(b.access_token) || ', '', 'signin', 'a response missing a field'),
  M('M13', 'src/account/client.js', 'Object.assign({ ok: true }, read)', 'Object.assign({ ok: true }, b, read)', 'signin', 'extra response fields'),
  M('M14', 'src/account/client.js', "const headers = { accept: 'application/json' };", "const headers = { accept: 'application/json', origin: base };", 'signin', 'a whole sign-in against the fake service'),
  M('M15', 'src/account/vault.js', 'const cipher = safeStorage.encryptString(JSON.stringify(memory));', 'const cipher = Buffer.from(JSON.stringify(memory));', 'vault', 'with an OS store: persisted'),
  M('M16', 'src/account/vault.js', "b === 'basic_text' || ", '', 'vault', 'without an OS store'),
  M('M17', 'src/account/index.js', 'accountView: () => ({ enabled: active(),', 'accountView: () => ({ paid: true, enabled: active(),', 'main', 'never say paid'),
  M('M18', 'main.js', 'accountView().paid === true', "accountView().tier !== 'free'", 'main', 'isPaidTier is false for every view'),
  M('M19', 'main.js', "function showWindow(reason = 'silent')", "function showWindow(reason = 'normal')", 'deeplink', "showWindow() takes a reason"),
  M('M20', 'src/account/index.js', "if (reason !== 'normal' || !active()", 'if (!active()', 'skip', 'an open-url that arrives BEFORE whenReady'),
  M('M21', 'src/account/index.js', 'isFlowPage(wc.getURL())', 'true', 'skip', 'a dashboard page cannot trigger'),
  M('M22', 'main.js', '&& e.senderFrame && !e.senderFrame.parent);', '&& e.senderFrame);', 'skip', 'a dashboard page cannot trigger'),
  M('M23', 'main.js', "return mainFrameOf(e) && typeof e.senderFrame.url === 'string' && e.senderFrame.url.startsWith(TRUSTED_LOCAL_ORIGIN);", 'return true;', 'skip', 'the dashboard bridge answers only'),
  M('M24', 'src/account/index.js', "if (key.key === 'Escape') {", 'if (false) {', 'skip', 'welcome resolved by Escape'),
  M('M25', 'src/account/index.js', "timers.setTimeout(() => resolveWelcome('skipped'), timeouts.watchdog)", 'timers.setTimeout(() => {}, timeouts.watchdog)', 'skip', '20-minute watchdog'),
  M('M26', 'src/account/index.js', "if (welcome && (kind === 'none' || kind === 'dead')) resolveWelcome('skipped');", 'if (false) resolveWelcome(\'skipped\');', 'skip', 'Enter with nothing focused'),
  M('M27', 'main.js', 'if (account) for (const p of account.trustedPages()) trustedDataPages.add(p);', '', 'deeplink', 'trustedDataPages'),
  M('M28', 'src/account/flow.js', 'if (current) { open(current, false); return true; }', '', 'flow', 'single-flight'),
  M('M29', 'src/account/index.js', 'if (x.sync.accountId && x.sync.accountId !== r.account.id)', 'if (false)', 'flow', 'DIFFERENT account'),
  M('M30', 'src/account/index.js', "if (choice !== 'retry') lastIntent = choice === 'create' ? 'signup' : 'login';", "lastIntent = 'login';", 'flow', 'Deny in the browser'),
  M('M31', 'src/account/sync.js', ' || body.gateway.truncated !== false', '', 'sync', 'a truncated read'),
  M('M32', 'src/account/sync.js', 'if (HISTORY.forbiddenKeyFragments.some((f) => k.toLowerCase().includes(f))) return k;', '', 'sync', 'the forbidden-fragment scan'),
  M('M33', 'src/account/sync.js', 'if (!s || !c || !c.enabled || c.accountId !== s.accountId) return { code: \'off\'', 'if (!s) return { code: \'off\'', 'sync', 'NO CONSENT, NO REQUEST'),
  M('M34', 'src/account/sync.js', 'if (p.unpriced_calls !== undefined && p.unpriced_calls !== unpriced) return null;', '', 'sync', 'the trailing undated point'),
  M('M35', 'src/account/sync.js', '(earlier ? d.day < since : d.day >= since)', '(earlier ? d.day < since : true)', 'sync', 'Turn on records consent'),
  M('M36', 'src/account/sync.js', "buttons: ['Turn on', 'Not now'], defaultId: 1", "buttons: ['Turn on', 'Not now'], defaultId: 0", 'sync', 'the consent dialog shows the LITERAL payload'),
  M('M37', 'docs/account/account-contract-v1.json', '"contract": "cheaper-account"', '"contract": "cheaper-accounts"', 'contract', 'byte-identical'),
];

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(e.name)) continue;
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(a, b); else if (e.isFile()) fs.copyFileSync(a, b);
  }
}
const run = (dir, test) => { const r = spawnSync(process.execPath, [test], { cwd: dir, encoding: 'utf8', timeout: 180000 }); const out = r.stdout + r.stderr; return { status: r.status, red: [...out.matchAll(/^\s*\u2717 (.*)$/gm)].map((m) => m[1]) }; };

const want = process.argv.slice(2);
const list = want.length ? MUTATIONS.filter((m) => want.includes(m.id)) : MUTATIONS;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-mutate-'));
let killed = 0, problems = 0;
console.log('\n  control: every test is green on the unmutated copy');
const base = path.join(tmp, 'control'); copyTree(R, base);
for (const t of [...new Set(list.map((m) => m.test))]) { const r = run(base, t); const ok = r.status === 0; if (!ok) problems++; console.log('  ' + (ok ? '\u2713' : '\u2717') + ' ' + t + (ok ? '' : ' is RED before any mutation: ' + r.red.join(' | '))); }
if (problems) { console.log('\n  the control is not green; the mutation results would mean nothing'); process.exit(1); }

console.log('\n  mutations (each must turn the named test RED)');
for (const m of list) {
  const dir = path.join(tmp, m.id); copyTree(R, dir);
  const file = path.join(dir, m.file); const before = fs.readFileSync(file, 'utf8');
  const count = before.split(m.find).length - 1;
  if (count !== 1) { problems++; console.log('  ! ' + m.id + ' ANCHOR occurs ' + count + ' times in ' + m.file + ': ' + m.find.slice(0, 70)); continue; }
  fs.writeFileSync(file, before.replace(m.find, () => m.replace));
  if (fs.readFileSync(file, 'utf8') === before) { problems++; console.log('  ! ' + m.id + ' the file did not change'); continue; }
  const r = run(dir, m.test);
  const named = r.red.some((l) => l.includes(m.expect));
  if (r.status !== 0 && named) { killed++; console.log('  \u2713 ' + m.id + ' KILLED  ' + m.file + ' -> ' + path.basename(m.test) + ' red on "' + m.expect + '"'); }
  else if (r.status !== 0) { killed++; console.log('  ~ ' + m.id + ' KILLED, but not on the expected case (' + m.expect + '); red: ' + r.red.slice(0, 3).join(' | ')); }
  else { problems++; console.log('  \u2717 ' + m.id + ' SURVIVED  ' + m.file + ': ' + m.find.slice(0, 70)); }
  fs.rmSync(dir, { recursive: true, force: true });
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n  ' + killed + ' of ' + list.length + ' mutations killed' + (problems ? ', ' + problems + ' PROBLEM(S)' : ', none survived'));
process.exit(problems ? 1 : 0);
