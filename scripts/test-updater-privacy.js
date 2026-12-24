#!/usr/bin/env node
'use strict';
// The update check must not identify this install (docs/privacy/2026-12-24-update-check-id.md). Plain node, no Electron.
// 1. Wiring: the real main.js, packaged, with a recording updater that does what electron-updater 6.8.9 does.
// 2. Library: the real AppUpdater with a stubbed app and HTTP executor. Skipped OUT LOUD when not installed.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMain, startGateway } = require('./lib/main-harness');

const ZERO = '00000000-0000-0000-0000-000000000000';
const OLD = '11111111-2222-5333-8444-555555555555';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-updid-'));

async function wiring() {
  const home = tmp();
  const idFile = path.join(home, '.updaterId');
  fs.writeFileSync(idFile, OLD);
  const checks = [];
  const autoUpdater = {
    requestHeaders: null,
    on() {},
    async getOrCreateStagingUserId() {
      if (!fs.existsSync(idFile)) fs.writeFileSync(idFile, OLD);
      return fs.readFileSync(idFile, 'utf8');
    },
    // AppUpdater.js 386-387: the id header first, requestHeaders merged over it.
    checkForUpdates() {
      const self = this;
      const p = (async () => ({ 'x-user-staging-id': await self.getOrCreateStagingUserId(), ...self.requestHeaders }))();
      checks.push(p);
      return p;
    },
  };
  const gw = await startGateway();
  const h = await loadMain({ home, port: gw.port, isPackaged: true, autoUpdater });
  try {
    await h.ready();
    assert.ok(checks.length >= 1, 'the packaged app still checks for updates');
    assert.strictEqual((await checks[0])['x-user-staging-id'], ZERO, 'the first update check sends the shared id');
    assert.ok(!fs.existsSync(idFile), 'the stored id is deleted and not made again');
  } finally { h.cleanup(); await gw.close(); fs.rmSync(home, { recursive: true, force: true }); }
  console.log('ok - main.js sends the shared id and keeps no .updaterId');
}

async function library() {
  let AppUpdater; let Lazy;
  try {
    AppUpdater = require('electron-updater/out/AppUpdater').AppUpdater;
    Lazy = require(require.resolve('lazy-val', { paths: [path.dirname(require.resolve('electron-updater'))] })).Lazy;
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    console.log('NOT RUN - real electron-updater check: the library is not installed here');
    return;
  }
  const { anonymizeUpdater } = require('../src/updater-privacy');
  async function request(anonymize) {
    const dir = tmp();
    const sent = [];
    class Updater extends AppUpdater { doDownloadUpdate() {} quitAndInstall() {} }
    const u = new Updater(null, { version: '0.4.1', name: 'cheaper', isPackaged: true, userDataPath: dir, baseCachePath: dir,
      appUpdateConfigPath: path.join(dir, 'app-update.yml'), whenReady: async () => {}, onQuit() {}, quit() {} });
    u.logger = null;
    u.configOnDisk = new Lazy(async () => ({ provider: 'github', owner: 'ownasquare', repo: 'cheaper-desktop' }));
    u.httpExecutor = { request: async (o) => { sent.push(o); throw new Error('stop after the first request'); } };
    if (anonymize) anonymizeUpdater(u, dir);
    await assert.rejects(u.getUpdateInfoAndProvider(), /stop after the first request/);
    const stored = fs.existsSync(path.join(dir, '.updaterId'));
    const staged = await u.isStagingMatch({ stagingPercentage: 1 });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.ok(sent.length >= 1, 'the library made a request');
    return { id: sent[0].headers['x-user-staging-id'], stored, staged };
  }
  const before = await request(false);
  assert.ok(before.id && before.id !== ZERO && before.stored, 'control: the library alone sends and stores a random id');
  const after = await request(true);
  assert.deepStrictEqual(after, { id: ZERO, stored: false, staged: true });
  console.log('ok - real electron-updater sends the shared id and writes no .updaterId');
}

(async () => { await wiring(); await library(); process.exit(0); })().catch((e) => { console.error(e); process.exit(1); });
