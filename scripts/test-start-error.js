#!/usr/bin/env node
'use strict';
// Plain-node tests for the desktop error page's reason (spec 009 T042, FR-070, SC-011): five facts give five different sentences,
// an unknown fact gives the last row, and nothing from a log, a token or a user's home path reaches the page.
// No Electron, no network, no file access beyond reading main.js and src/ as text.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SE = require('../src/start-error');
const brand = require('../src/brand');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let failed = 0;
const pending = [];
function t(name, fn) {
  pending.push((async () => {
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
  })());
}

const HOME = '/Users/alice';
const LOG = HOME + '/.cheaper/desktop-gateway.log';
// Five made-up failures, one per cause.
const FIVE = {
  'python-missing': { pythonMissing: true },
  'parts-not-installed': { depsFailed: true },
  'port-in-use': { portBusy: true },
  'stopped-at-start': { exitedEarly: true },
  'still-starting': {},
};
const oneSentence = (s) => typeof s === 'string' && /^[^.!?]+[.]$/.test(s);

t('five facts give five different sentences, each one sentence, each with its own next step', () => {
  const seen = new Set(); const nexts = new Set();
  for (const [id, facts] of Object.entries(FIVE)) {
    const d = SE.describe(facts, { home: HOME, logPath: LOG });
    assert.strictEqual(d.id, id);
    assert.ok(oneSentence(d.sentence), id + ': one sentence, got ' + JSON.stringify(d.sentence));
    assert.ok(typeof d.next === 'string' && d.next.length > 0 && d.next.length <= 90, id + ': a short next step');
    seen.add(d.sentence); nexts.add(d.next);
  }
  assert.strictEqual(Object.keys(FIVE).length, 5);
  assert.strictEqual(seen.size, 5, 'five different sentences');
  assert.strictEqual(nexts.size, 5, 'five different next steps');
  assert.deepStrictEqual(SE.CAUSE_IDS, Object.keys(FIVE), 'the table holds exactly these five causes, in this order');
});

t('the first matching cause wins, in the order python, parts, port, stopped', () => {
  assert.strictEqual(SE.describe({ pythonMissing: true, depsFailed: true, portBusy: true, exitedEarly: true }).id, 'python-missing');
  assert.strictEqual(SE.describe({ depsFailed: true, portBusy: true, exitedEarly: true }).id, 'parts-not-installed');
  assert.strictEqual(SE.describe({ portBusy: true, exitedEarly: true }).id, 'port-in-use');
  assert.strictEqual(SE.describe({ exitedEarly: true }).id, 'stopped-at-start');
});

t('an unknown, empty or hostile fact gives the last row (still starting), never a throw', () => {
  const last = SE.CAUSE_IDS[SE.CAUSE_IDS.length - 1];
  assert.strictEqual(last, 'still-starting');
  const cyc = {}; cyc.self = cyc;
  const hostile = [undefined, null, 0, 7, 'python', true, [], [1, 2], {}, { pythonMissing: 'yes' }, { pythonMissing: 1 }, { depsFailed: {} },
    { portBusy: 'true' }, { exitedEarly: [] }, { somethingNew: true }, cyc, { get pythonMissing() { throw new Error('boom'); } }];
  assert.ok(hostile.length >= 15, 'a non-empty list of unknown shapes');
  for (const h of hostile) assert.strictEqual(SE.describe(h, {}).id, last, 'for ' + typeof h);
});

t('no log text, token or stack trace can reach the sentence, the next step or the page', () => {
  const evil = 'Traceback (most recent call last): token=abcdef0123456789abcdef0123456789 File "/Users/alice/x.py"';
  const facts = { pythonMissing: false, depsFailed: false, portBusy: false, exitedEarly: true, log: evil, error: evil, message: evil, stderr: evil, token: evil };
  const d = SE.describe(facts, { home: HOME, logPath: LOG });
  const all = JSON.stringify(d) + decodeURIComponent(brand.errorUrl(null, d.sentence, { next: d.next, logPath: d.logPath }).slice('data:text/html,'.length));
  for (const bad of ['Traceback', 'token', 'abcdef0123456789', 'File "', 'x.py', 'stderr']) assert.ok(!all.includes(bad), 'the page must not hold ' + bad);
  // positive control: the same search does find text that is there
  assert.ok(all.includes(d.sentence) && all.includes('Retry'), 'positive control: the search reads the page it was given');
  // the module never reads a file: nothing in it can quote a log
  const src = read('src/start-error.js');
  assert.ok(!/require\(['"]fs['"]\)|readFile|createReadStream/.test(src), 'src/start-error.js reads no file');
  assert.ok(/module\.exports/.test(src), 'positive control: the source was read');
});

t('the log path is shown with ~ and never with a user name, whichever folder it is in', () => {
  assert.strictEqual(SE.tildePath(LOG, HOME), '~/.cheaper/desktop-gateway.log');
  assert.strictEqual(SE.tildePath('/Users/bob/.cheaper/x.log', HOME), '~/.cheaper/x.log', 'another user\'s home');
  assert.strictEqual(SE.tildePath('/home/carol/.cheaper/x.log', '/home/dave'), '~/.cheaper/x.log');
  assert.strictEqual(SE.tildePath('C:\\Users\\erin\\.cheaper\\x.log', 'C:\\Users\\erin'), '~\\.cheaper\\x.log');
  assert.strictEqual(SE.tildePath('C:\\Users\\frank\\.cheaper\\x.log', 'D:\\other'), '~\\.cheaper\\x.log');
  assert.strictEqual(SE.tildePath('/var/log/x.log', HOME), '/var/log/x.log', 'a path outside any home is left alone');
  assert.strictEqual(SE.tildePath(HOME, HOME), '~');
  assert.strictEqual(SE.tildePath(HOME + 'x/y.log', HOME), '~/y.log', 'a sibling account folder with the same prefix is masked too, never shown');
  for (const bad of [undefined, null, 5, {}, '']) assert.strictEqual(SE.tildePath(bad, HOME), '');
  const d = SE.describe({}, { home: HOME, logPath: LOG });
  assert.ok(!JSON.stringify(d).includes('alice'), 'no user name in the result');
});

t('the page: the sentence, the next step and Retry are on it; the log place is behind an info icon with ~; hostile text is escaped', () => {
  const decode = (u) => { assert.ok(u.startsWith('data:text/html,')); return decodeURIComponent(u.slice('data:text/html,'.length)); };
  const d = SE.describe(FIVE['port-in-use'], { home: HOME, logPath: LOG });
  const html = decode(brand.errorUrl(null, d.sentence, { next: d.next, logPath: d.logPath }));
  assert.ok(html.includes(d.sentence) && html.includes(d.next), 'sentence and next step');
  assert.ok(html.includes('onclick="location.href=\'cheaper-retry://retry\'"') && html.includes('>Retry</button>'), 'Retry stays and still navigates');
  assert.ok(/<details class="info"><summary aria-label="Where the log file is"[^>]*>i<\/summary><div class="mut">The log file is at ~\/\.cheaper\/desktop-gateway\.log<\/div><\/details>/.test(html), 'the path is behind an info icon');
  assert.ok(!html.includes('/Users/') && !html.includes('alice'), 'no home path or user name on the page');
  const evil = decode(brand.errorUrl(null, '<b>x</b>', { next: '<i>n</i>', logPath: '<img src=x>' }));
  assert.ok(!evil.includes('<b>x') && !evil.includes('<i>n') && !evil.includes('<img'), 'every part is escaped');
  const none = decode(brand.errorUrl(null, 'only a message'));
  assert.ok(!none.includes('<details') && !none.includes('info'), 'with no extra the page has no info icon');
});

t('wiring: main.js gathers the facts from its own events, asks start-error, and never reads the log for the page; Retry is handled', () => {
  const main = read('main.js');
  assert.ok(/startError\.describe\(/.test(main), 'main.js asks start-error for the text');
  assert.ok(/startFacts\.pythonMissing = true/.test(main) && /code === 'ENOENT'/.test(main), 'a missing Python is seen as a spawn error');
  assert.ok(/startFacts\.depsFailed = true/.test(main), 'a failed install step is recorded');
  assert.ok(/startFacts\.exitedEarly = true/.test(main), 'an early exit is recorded');
  assert.ok(/function portHeldByOther\(/.test(main) && /portBusy: await portHeldByOther\(\)/.test(main), 'a port held by another program is probed, not guessed');
  assert.ok(!/readFileSync\(\s*GATEWAY_LOG/.test(main) && !/readFile\([^)]*GATEWAY_LOG/.test(main), 'main.js never reads the gateway log');
  assert.ok(!/did not respond in time/.test(main), 'the old one-size message is gone');
  assert.ok(/cheaper-retry/.test(main), 'positive control: main.js handles the Retry scheme');
});

// Run the real savePdfReport text from main.js with stand-ins for Electron; an exception is planted in the load step.
async function runSavePdf(planted) {
  const main = read('main.js');
  const from = main.indexOf('async function savePdfReport() {');
  const to = main.indexOf('async function doInstall()');
  assert.ok(from > 0 && to > from, 'positive control: savePdfReport was found in main.js');
  const boxes = [];
  const dialog = {
    showMessageBox: (o) => { boxes.push(o); },
    showSaveDialog: async () => ({ canceled: false, filePath: '/tmp/x.pdf' }),
  };
  class BrowserWindow {
    constructor() { this.webContents = { once() {}, printToPDF: async () => Buffer.from('') }; }
    isDestroyed() { return false; }
    destroy() {}
  }
  const stubs = {
    isGatewayUp: () => true, dialog, BrowserWindow, fs: { writeFileSync() {} }, shell: { showItemInFolder() {} },
    tokenUrl: (p) => p, loadURLWithToken: () => { throw new Error(planted); },
  };
  const fn = new Function(...Object.keys(stubs), main.slice(from, to) + '\nreturn savePdfReport;')(...Object.values(stubs));
  const result = await fn();
  return { boxes, result };
}

t('the save-report dialog never shows the text of an exception, and says the FR-090 sentence', async () => {
  const planted = 'ECONNREFUSED 127.0.0.1:8787 at /Users/alice/secret.js:12 token=abc123';
  const { boxes, result } = await runSavePdf(planted);
  assert.ok(boxes.length >= 1, 'a dialog was shown');
  const all = JSON.stringify(boxes) + JSON.stringify(result);
  for (const bad of ['ECONNREFUSED', '127.0.0.1', 'alice', 'secret.js', 'token=', 'abc123']) assert.ok(!all.includes(bad), 'nothing of the exception: ' + bad);
  const box = boxes[boxes.length - 1];
  assert.strictEqual(box.message, 'Could not save the report');
  assert.strictEqual(box.detail, 'Choose another folder and try again. If the gateway is stopped, start it first.');
  assert.strictEqual(result.ok, false);
});

Promise.all(pending).then(() => {
  console.log(failed ? failed + ' failed' : 'all start-error tests passed');
  process.exit(failed ? 1 : 0);
});
