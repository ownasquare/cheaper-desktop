#!/usr/bin/env node
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { figure, windowSize, NONE } = require('../src/tray-savings');

const m = (saved, priced, basis) => ({ dollars: { saved }, measurement: { priced_calls: priced, dollars_basis: basis } });
assert.equal(figure(m(80.52, 96, 'estimated')).title, '~$80.52');
assert.equal(figure(m(4.2, 3, 'measured')).title, '$4.20');
assert.equal(figure(m(-15.82, 3, 'estimated')).title, '~-$15.82', 'a loss is shown as a loss');
assert.equal(figure(m(0, 0, 'estimated')).title, NONE, 'nothing priced is not $0');
assert.equal(figure(null).title, NONE);
assert.deepEqual(windowSize({ width: 2000, height: 1200 }), { width: 1280, height: 900 });
assert.deepEqual(windowSize({ width: 1024, height: 700 }), { width: 1024, height: 700 });

// The icon is Cheaper's own picture, not the old download arrow, at both sizes.
for (const [file, side] of [['trayTemplate.png', 22], ['trayTemplate@2x.png', 44]]) {
  const png = fs.readFileSync(path.join(__dirname, '..', 'assets', file));
  assert.equal(png.readUInt32BE(16), side, file);
  assert.equal(png.readUInt32BE(20), side, file);
}
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
assert.ok(/tray\.setTitle\(/.test(main) && /windowSize\(/.test(main), 'main.js sets the title and the wide window');
console.log('tray savings: ok');
