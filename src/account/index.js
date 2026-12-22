'use strict';
// The optional account layer, as main.js uses it. Everything here is dormant unless a valid base is configured
// (S10: the packaged base is the empty string), and removing src/account/ plus the guarded lines in main.js and preload.js leaves
// the app exactly as it was (the removal test).
//
//   Dormant (no base, CHEAPER_ACCOUNT=0, or the `disabled` file): no welcome, no tray row, no file read, no network;
//   the bridge answers {enabled:false} so the dashboard hides the Account tab.
//   SKIP NEVER DEAD-ENDS: beginWelcome() only ever returns true after the first-run state was written and read back;
//   every failure while the welcome is up (rejected load, did-fail-load, deep link, second instance, tray click, thrown error,
//   a 20-minute watchdog, Escape, Enter with nothing focused, a closed window) resolves it and falls through to the splash
//   and dashboard path. Nothing in this module can hold the dashboard back.
//   Billing: no plan, tier, entitlement or price exists here (board rule 3); the bridge view never carries one.

const os = require('os');
const path = require('path');
const nodeFs = require('fs');
const config = require('./config');
const K = require('./contract');
const { createState } = require('./state');
const { createVault } = require('./vault');
const { createClient } = require('./client');
const { createFlow } = require('./flow');
const { createSync } = require('./sync');
const { buildPages, CHOICES } = require('./welcome');

const DEFAULT_TIMEOUTS = Object.freeze({ request: 8000, listen: 600000, watchdog: 20 * 60 * 1000, openGap: 5000, revoke: 3000, probeDelay: 350, probeWait: 300 });
const PROBE = "(function(){var a=document.activeElement;if(!a||a===document.body)return 'none';"
  + "if(a.tagName==='BUTTON'&&a.hasAttribute('data-c'))return 'button';return a.tagName==='SUMMARY'?'summary':'none';})()";
const ERROR_KIND = (code) => (['network', 'timeout', 'denied', 'expired', 'bad_response', 'invalid_grant', 'rate_limited'].includes(code) ? code : 'generic');

function create(deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || nodeFs;
  const dir = config.accountDir(deps.home || os.homedir());
  const timers = deps.timers || { setTimeout, clearTimeout };
  const now = deps.now || (() => new Date());
  const ui = deps.ui || {};
  const electron = deps.electron || {};
  const platform = deps.platform || process.platform;
  const timeouts = Object.assign({}, DEFAULT_TIMEOUTS, deps.timeouts);
  const base = config.resolveBase({ env, isPackaged: !!deps.isPackaged });

  const st = createState({ fs, dir, now });
  const pages = buildPages({ host: config.hostOf(base) });
  const vault = createVault({ safeStorage: electron.safeStorage, fs, dir });
  const client = base ? createClient({ base, timeoutMs: timeouts.request, timers }) : null;
  const active = () => base !== '' && !config.killSwitch({ env, fs, dir });
  const safe = (fn) => { try { return fn(); } catch { return undefined; } };

  let cache; // undefined = not read yet, null = signed out
  const session = () => { if (cache === undefined) cache = vault.load(); return cache; };

  // ---- opening the browser: only ever a URL under the validated base
  const openExternal = (url) => {
    if (typeof url !== 'string' || !url.startsWith(base + '/')) return;
    const p = electron.shell && electron.shell.openExternal && electron.shell.openExternal(url);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  };

  // ---- the welcome (first-run) controller
  let welcome = null; // {timer}
  let lastIntent = 'login';
  const welcomePageUrls = () => pages.all;

  function resolveWelcome(outcome) {
    if (!welcome) return false;
    const w = welcome; welcome = null;
    if (w.timer) timers.clearTimeout(w.timer);
    flow.cancel();
    if (outcome) st.markOutcome(outcome);
    safe(() => ui.finish());
    return true;
  }
  const showPage = (url) => { if (welcome) safe(() => ui.showPage(url)); };

  function beginWelcome(reason) {
    try {
      if (reason !== 'normal' || !active() || config.noWelcome(env)) return false;
      if (st.decideWelcome().action !== 'ask') return false;
      welcome = { timer: timers.setTimeout(() => resolveWelcome('skipped'), timeouts.watchdog) };
      if (welcome.timer && welcome.timer.unref) welcome.timer.unref();
      return true;
    } catch { welcome = null; return false; }
  }

  // ---- sign-in
  function finishSignIn(r) {
    const s = { v: 1, token: r.token, accountId: r.account.id, email: r.account.email, emailVerified: r.account.emailVerified, deviceId: r.deviceId };
    vault.save(s); cache = s;
    st.mutate((x) => {
      if (x.sync.accountId && x.sync.accountId !== r.account.id) { // a different account: nothing from the old one may upload to the new one
        x.sync = { enabled: false, accountId: null, consentedAt: null, consentVersion: null, sinceDay: null };
        try { fs.unlinkSync(path.join(dir, 'sync-state.json')); } catch { /* no cursor */ }
      }
      x.sync.enabled = false; // after every sign-in sync is off until the person turns it on
      x.account.id = r.account.id; x.account.deviceId = r.deviceId;
      x.welcome.outcome = 'signed_in';
    });
  }
  function onFlowDone(r) {
    if (r.ok) { finishSignIn(r); if (welcome) resolveWelcome('signed_in'); safe(() => ui.changed()); return; }
    if (welcome) showPage(pages.errorFor(ERROR_KIND(r.code)));
    safe(() => ui.changed());
  }
  const flow = createFlow({
    base, client, openExternal, platform, timers, now, timeouts, onDone: onFlowDone,
    getDeviceId: () => { const s = st.get(); return s && s.account.deviceId; },
  });
  // Phase 2 history sync (counts only, off until the person turns it on through a native dialog). It reads the local gateway through the
  // injected `gatewayGet(route)`; this module never touches the gateway token.
  const sync = client && deps.gatewayGet ? createSync({
    fs, dir, now, timers, client, session, state: st, gatewayGet: deps.gatewayGet, dialog: electron.dialog, version: deps.version,
    openAccountPage: () => openExternal(base + '/account'),
    onUnauthorized: () => { vault.clear(); cache = null; st.mutate((x) => { x.sync.enabled = false; }); sync.stop(); safe(() => ui.changed()); },
    onChange: () => safe(() => ui.changed()),
  }) : null;

  async function signOut() {
    const s = session();
    flow.cancel();
    if (s && client) {
      let t;
      await Promise.race([client.revoke(s.token), new Promise((r) => { t = timers.setTimeout(r, timeouts.revoke); })]).catch(() => {});
      if (t) timers.clearTimeout(t);
    }
    vault.clear(); cache = null;
    st.mutate((x) => { x.sync.enabled = false; });
    if (sync) sync.stop();
    safe(() => ui.changed());
  }
  // GET /api/v1/me: at launch and on an explicit refresh only, never on a timer. A 401 clears the session silently.
  async function refresh() {
    const s = session();
    if (!s || !client) return;
    const r = await client.me(s.token);
    if (r.ok) {
      if (r.account.emailVerified !== s.emailVerified || r.account.email !== s.email) { cache = Object.assign({}, s, { email: r.account.email, emailVerified: r.account.emailVerified }); vault.save(cache); safe(() => ui.changed()); }
    } else if (r.code === 'unauthorized') {
      vault.clear(); cache = null; st.mutate((x) => { x.sync.enabled = false; }); if (sync) sync.stop(); safe(() => ui.changed());
    }
  }

  // ---- the bridge the dashboard sees (contract bridge_view: no tier, plan, price or token)
  function view() {
    if (!active()) return { enabled: false };
    const s = session();
    const v = { enabled: true, signedIn: !!s, upgradeAvailable: false };
    if (s) { v.email = s.email; v.persisted = vault.persisted(); } else if (flow.pending()) v.signInPending = {};
    return v;
  }
  async function act(action) {
    if (!active()) return { enabled: false };
    if (action === 'signin') { if (!session()) await flow.start('login'); return view(); }
    if (action === 'manage') { openExternal(base + '/account'); return view(); }
    if (action === 'clear') { await signOut(); return view(); }
    if (action === 'refresh') { await refresh(); return view(); }
    return view();
  }
  const sub = async (opts) => { if (!active()) return { account: { enabled: false }, comparison: null }; if (opts && opts.refresh) await refresh(); return { account: view(), comparison: null }; };
  const upgrade = async () => ({ ok: false, reason: 'not_available' });

  // ---- welcome choices (from the bridge, a cheaper-welcome:// navigation, or a key)
  async function choose(choice) {
    if (!welcome || !CHOICES.includes(choice)) return false;
    try {
      if (choice === 'skip') resolveWelcome('skipped');
      else if (choice === 'create' || choice === 'login' || choice === 'retry') {
        if (choice !== 'retry') lastIntent = choice === 'create' ? 'signup' : 'login'; // Retry repeats whatever was chosen last
        const ok = await flow.start(lastIntent);
        showPage(ok ? pages.waiting : pages.errorFor('network'));
      } else if (choice === 'cancel') { flow.cancel(); showPage(pages.welcome); }
      else if (choice === 'reopen') flow.reopen();
    } catch { resolveWelcome('skipped'); }
    return true;
  }
  const isFlowPage = (url) => !!welcome && welcomePageUrls().includes(url);

  // will-navigate: consume every cheaper-welcome:// URL. It is honoured only for the exact current welcome page, in the main frame;
  // from any other page (the dashboard included) it does nothing at all.
  function navigate(e, url, wc) {
    if (typeof url !== 'string' || !url.startsWith('cheaper-welcome:')) return false;
    if (e && e.preventDefault) e.preventDefault();
    let ok = false;
    try { ok = !!welcome && e.isMainFrame !== false && isFlowPage(wc.getURL()); } catch { ok = false; }
    if (ok) { let c = ''; try { c = new URL(url).hostname; } catch { /* unparseable: ignored */ } choose(c); }
    return true;
  }
  // The preload bridge member accountWelcome(choice): main.js has already checked sender, main frame and the exact page.
  const bridgeWelcome = (choice) => choose(choice);

  // before-input-event: Escape skips; Enter skips only when the page cannot act on it (nothing focused, or the page is unresponsive).
  function input(e, key, wc) {
    if (!welcome || !key || key.type !== 'keyDown' || key.alt || key.control || key.meta) return;
    if (key.key === 'Escape') { if (e && e.preventDefault) e.preventDefault(); resolveWelcome('skipped'); return; }
    if (key.key !== 'Enter' || key.isAutoRepeat) return;
    let at; try { at = wc.getURL(); } catch { at = null; }
    const t = timers.setTimeout(async () => {
      if (!welcome) return;
      let now1; try { now1 = wc.getURL(); } catch { now1 = null; }
      if (now1 !== at) return; // a button did its job: the page moved on
      let kind = 'dead';
      try {
        let w;
        kind = await Promise.race([wc.executeJavaScript(PROBE), new Promise((r) => { w = timers.setTimeout(() => r('dead'), timeouts.probeWait); })]);
        if (w) timers.clearTimeout(w);
      } catch { kind = 'dead'; }
      if (welcome && (kind === 'none' || kind === 'dead')) resolveWelcome('skipped');
    }, timeouts.probeDelay);
    if (t && t.unref) t.unref();
  }

  function windowClosed() {
    if (welcome) { if (welcome.timer) timers.clearTimeout(welcome.timer); welcome = null; flow.cancel(); st.markOutcome('closed'); }
  }
  // A page of the welcome failed to load, or a deep link / second launch / tray click arrived: fall through to the dashboard.
  // (-3 is ERR_ABORTED: one page of the welcome superseding another is not a failure.)
  const loadFailed = (code, isMainFrame) => { if (welcome && isMainFrame !== false && code !== -3) resolveWelcome('skipped'); };

  function trayItems() {
    if (!active()) return [];
    const items = [];
    if (session()) items.push({ label: 'Account\u2026', click: () => act('manage') });
    else items.push({ label: 'Sign in / Create account\u2026', click: () => act('signin') });
    if (sync) items.push(...sync.trayItems());
    return items;
  }

  // At launch: one GET /api/v1/me when signed in; if the person turned sync on for THIS account, its first cycle is armed (60 s out).
  function start() {
    if (!active() || !session()) return;
    refresh().catch(() => {});
    if (sync && sync.active()) sync.start();
  }
  function shutdown() { flow.cancel(); if (sync) sync.stop(); if (welcome && welcome.timer) timers.clearTimeout(welcome.timer); welcome = null; }

  return {
    base, active, view, bridge: { act, sub, upgrade }, trayItems, start, shutdown,
    beginWelcome, welcomeActive: () => !!welcome, welcomeUrl: () => pages.welcome, trustedPages: () => pages.all, isFlowPage,
    navigate, bridgeWelcome, input, windowClosed, loadFailed, interrupt: () => resolveWelcome('skipped'),
    // The seam main.js's isPaidTier() reads. It NEVER carries `paid` (this module defines no paid state), so the seam stays false.
    accountView: () => ({ enabled: active(), signedIn: !!(active() && session()) }),
    _internal: { st, vault, flow, client, pages },
  };
}

module.exports = { create, DEFAULT_TIMEOUTS, PROBE };
