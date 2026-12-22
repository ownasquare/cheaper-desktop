'use strict';
const assert = require('assert');
const { resolvePort, loginItemFromArgv } = require('../src/desktop-launch');

const record = (text) => () => text;
const missing = () => { throw new Error('ENOENT'); };

assert.strictEqual(resolvePort({ env: {}, home: '/h', readFile: missing }), '8787');
assert.strictEqual(resolvePort({ env: {}, home: '/h', readFile: record('{"port":9123}') }), '9123');
assert.strictEqual(resolvePort({ env: { CHEAPER_PORT: '7000' }, home: '/h', readFile: record('{"port":9123}') }), '7000');
for (const bad of ['not json', '{"port":0}', '{"port":70000}', '{"port":"9123"}', 'null']) {
  assert.strictEqual(resolvePort({ env: {}, home: '/h', readFile: record(bad) }), '8787', bad);
}
let asked = null;
resolvePort({ env: {}, home: '/h', readFile: (p) => { asked = p; return '{}'; } });
assert.strictEqual(asked, require('path').join('/h', '.cheaper', 'desktop.json'));

assert.strictEqual(loginItemFromArgv(['app', '--login-item=on']), true);
assert.strictEqual(loginItemFromArgv(['app', '--login-item=off']), false);
assert.strictEqual(loginItemFromArgv(['app']), null);
assert.strictEqual(loginItemFromArgv(['app', '--login-item=maybe']), null);

// main.js has to use both, or the CLI's record and flag do nothing.
const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
assert.ok(/const PORT = resolvePort\(\);/.test(main), 'main.js resolves its port here');
assert.ok(/loginItemFromArgv\(process\.argv\)/.test(main), 'main.js reads the login-item flag here');
console.log('desktop launch: ok');
