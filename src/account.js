'use strict';
// Account session + subscription client for the Cheaper desktop app.
//
// WHAT THIS IS: the only code in this repo that talks to the Own a Square
// subscription API. It owns four things -- the OS-keychain-backed session
// (saveSession / loadSession / clearSession / refreshSession), a read-only
// subscription fetch, the checkout URL the Upgrade button opens in the user's
// real browser, and the pure savings-versus-fee arithmetic.
//
// WHAT THIS MUST NEVER BE: a billing surface. No card field, no Stripe/processor
// SDK, no payment form. Payment happens on the Own a Square web checkout; desktop
// only reads the resulting subscription state.
//
// WHERE THE SECRETS LIVE: the refresh token (and access token) are written to the
// OS keychain through `keytar` (service "cheaper-desktop") and never leave the main
// process. publicView() is the ONLY shape that is allowed to cross to the renderer.
//
// THE API CONTRACT BELOW IS ASSUMED, NOT VERIFIED. When this was written no Own a
// Square subscription API existed in any sibling repo (cheaper-web is a waitlist
// only). Every URL is therefore overridable by environment variable, and the shapes
// the code accepts are validated field by field (normalizeSession /
// normalizeSubscription) so a server that disagrees fails closed instead of
// producing a half-valid session. See docs/paid-tier/ for the contract this assumes.

const SERVICE = 'cheaper-desktop';
const KEY = 'session';

const TIERS = ['free', 'saver', 'pro', 'team'];
// Monthly fee in whole dollars. Used only when the subscription object does not
// carry its own `priceMonthly`; the server's number always wins.
const FEES = { saver: 19, pro: 49, team: 129 };

const DEFAULT_BASE = 'https://ownasquare.com';
const PATHS = {
  token: '/api/cheaper/token',
  device: '/api/cheaper/device',
  subscription: '/api/cheaper/subscription',
  checkout: '/cheaper/checkout',
  manage: '/cheaper/account',
};
const REQUEST_TIMEOUT_MS = 10000;
// A session this close to expiry is treated as expired, so a request never goes out
// with a token that dies in flight.
const EXPIRY_SKEW_MS = 30 * 1000;

// Injection seam. Production uses the real keytar + global fetch; the test suite
// replaces them. Nothing else in this module touches the OS or the network.
const deps = {
  keytar: undefined, // undefined = not tried yet, null = tried and unavailable
  fetch: (...a) => globalThis.fetch(...a),
  now: () => Date.now(),
  env: process.env,
};
// When the OS keychain cannot be loaded (native module missing, no libsecret on a
// headless Linux box) the session lives in memory for this run only. Losing a
// login on restart is acceptable; writing a refresh token to a plain file is not.
let memory = null;
let persisted = true;

function configure(overrides) {
  Object.assign(deps, overrides || {});
  if (overrides && 'keytar' in overrides) deps.keytar = overrides.keytar;
  memory = null;
  persisted = true;
}

function keytar() {
  if (deps.keytar !== undefined) return deps.keytar;
  try { deps.keytar = require('keytar'); }
  catch { deps.keytar = null; }
  return deps.keytar;
}

// ---- configuration ----------------------------------------------------------

function isLoopback(host) { return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'; }

// Refresh tokens are bearer credentials; refuse to send one over plaintext HTTP to a
// non-loopback host, whatever the environment says.
function apiBase() {
  const raw = (deps.env.CHEAPER_ACCOUNT_API || DEFAULT_BASE).replace(/\/+$/, '');
  let u;
  try { u = new URL(raw); } catch { throw new Error('CHEAPER_ACCOUNT_API is not a valid URL'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) {
    throw new Error('CHEAPER_ACCOUNT_API must be https (http only for localhost)');
  }
  return u.origin;
}
const endpoint = (name) => apiBase() + PATHS[name];

// OFF BY DEFAULT. When this was written the Own a Square side of the paid tier did not
// exist (cheaper-web is a waitlist: "No payment processing yet"), so a visible
// "Sign in…" would always fail against the live domain. The whole account surface --
// tray rows, sign-in, upgrade, polling, keychain access -- stays dormant until either
// CHEAPER_PAID_TIER=1 or CHEAPER_ACCOUNT_API is set. Flip the default here once the
// backend ships.
function enabled() {
  const e = deps.env || {};
  return e.CHEAPER_PAID_TIER === '1' || !!e.CHEAPER_ACCOUNT_API;
}

// ---- validation -------------------------------------------------------------

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
function validIso(v) { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : ''; }
function tierOf(v) { const t = String(v || '').toLowerCase(); return TIERS.includes(t) ? t : 'free'; }

// Accepts the object shape from the spec (accountId, email, tier, expiresAt,
// refreshToken) plus an accessToken. Anything that is not a complete session is
// rejected whole -- never repaired -- so a partial response cannot become a login.
function normalizeSession(o) {
  if (!o || typeof o !== 'object') return null;
  const accountId = str(o.accountId), email = str(o.email), refreshToken = str(o.refreshToken);
  const expiresAt = validIso(o.expiresAt);
  if (!accountId || !email || !refreshToken || !expiresAt) return null;
  return { accountId, email, tier: tierOf(o.tier), expiresAt, refreshToken, accessToken: str(o.accessToken) };
}

// The ONLY session shape the renderer may receive. No token of either kind.
function publicView(s) {
  return s ? { accountId: s.accountId, email: s.email, tier: s.tier, expiresAt: s.expiresAt } : null;
}

const isExpired = (s) => !s || Date.parse(s.expiresAt) - deps.now() <= EXPIRY_SKEW_MS;

// ---- keychain-backed session ------------------------------------------------

async function saveSession(account) {
  const s = normalizeSession(account);
  if (!s) throw new Error('saveSession: not a complete session');
  memory = s;
  const kt = keytar();
  if (kt) {
    try { await kt.setPassword(SERVICE, KEY, JSON.stringify(s)); persisted = true; }
    catch { persisted = false; }
  } else {
    persisted = false;
  }
  return publicView(s);
}

// Returns the FULL session (tokens included) to the main process, or null.
async function loadSession() {
  const kt = keytar();
  if (kt) {
    try {
      const raw = await kt.getPassword(SERVICE, KEY);
      if (raw) {
        const s = normalizeSession(JSON.parse(raw));
        if (s) { memory = s; return s; }
      }
    } catch { /* corrupt entry or keychain locked: fall through to memory */ }
  }
  return memory;
}

async function clearSession() {
  memory = null;
  const kt = keytar();
  if (kt) { try { await kt.deletePassword(SERVICE, KEY); } catch { /* nothing stored */ } }
  return true;
}

function isPersisted() { return persisted; }

// ---- network ----------------------------------------------------------------

async function request(url, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await deps.fetch(url, {
      ...init,
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...((init && init.headers) || {}) },
    });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON error page */ }
    return { status: res.status, ok: res.ok, body };
  } finally { clearTimeout(timer); }
}

// Rotates the session. Three outcomes, kept distinct on purpose:
//   - the server REJECTS the grant (400/401/403)  -> the login is dead: clear it, return null
//   - the server is unreachable / 5xx / malformed  -> keep the session, report the error
//   - success                                      -> save the rotated tokens, return the full session
// The spec says "if refresh fails, clear the session". Taken literally that signs a
// user out every time their laptop wakes up offline, so only a definitive rejection
// clears; a transient failure leaves the stored login to be retried later.
async function refreshSession(session) {
  const cur = session || await loadSession();
  if (!cur) return { session: null, cleared: false };
  let r;
  try {
    r = await request(endpoint('token'), {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: cur.refreshToken }),
    });
  } catch (e) {
    return { session: cur, cleared: false, error: 'network' };
  }
  if ([400, 401, 403].includes(r.status)) { await clearSession(); return { session: null, cleared: true }; }
  const next = r.ok ? normalizeSession(r.body) : null;
  if (!next) return { session: cur, cleared: false, error: r.ok ? 'bad-response' : 'server' };
  await saveSession(next);
  return { session: next, cleared: false };
}

// Returns a session whose access token is usable now, refreshing if needed.
// null means "logged out" (no session, or the server rejected the refresh).
async function freshSession() {
  const s = await loadSession();
  if (!s) return null;
  if (!isExpired(s)) return s;
  const r = await refreshSession(s);
  if (r.session && !isExpired(r.session)) return r.session;
  return r.error ? s : null; // transient failure: hand back the stale session; the caller's request will fail soft
}

// ---- subscription (read-only) ----------------------------------------------

function normalizeSubscription(o) {
  if (!o || typeof o !== 'object') return null;
  const price = Number(o.priceMonthly);
  return {
    tier: tierOf(o.tier),
    status: str(o.status) || 'unknown',
    renewsAt: validIso(o.renewsAt) || null,
    priceMonthly: Number.isFinite(price) && price >= 0 ? price : null,
  };
}

// GET the subscription. Never mutates anything server-side. Returns
// { subscription } | { error: 'logged-out' | 'unauthorized' | 'network' | 'server' | 'bad-response' }.
async function fetchSubscription() {
  const s = await freshSession();
  if (!s) return { error: 'logged-out' };
  let r;
  try {
    r = await request(endpoint('subscription'), { method: 'GET', headers: { authorization: 'Bearer ' + s.accessToken } });
  } catch { return { error: 'network' }; }
  if (r.status === 401 || r.status === 403) return { error: 'unauthorized' };
  if (!r.ok) return { error: 'server' };
  const sub = normalizeSubscription(r.body);
  return sub ? { subscription: sub } : { error: 'bad-response' };
}

// ---- checkout URL -----------------------------------------------------------

// The URL the Upgrade button hands to shell.openExternal. Carries the accountId so
// Own a Square can bind the subscription to the right account; carries nothing else
// sensitive. Built with URL/searchParams so no value is ever string-interpolated.
function buildCheckoutUrl(accountId, tier) {
  const id = str(accountId);
  if (!id) throw new Error('buildCheckoutUrl: accountId required');
  const plan = FEES[tier] ? tier : 'saver';
  const u = new URL(PATHS.checkout, apiBase() + '/');
  u.searchParams.set('plan', plan);
  u.searchParams.set('accountId', id);
  u.searchParams.set('source', 'desktop');
  return u.toString();
}

// Where a signed-in user manages or downgrades their plan: a web page, opened in the
// OS browser. Carries no identifier at all -- the web session identifies the user.
function buildManageUrl() { return new URL(PATHS.manage, apiBase() + '/').toString(); }

// ---- device sign-in (RFC 8628 shaped) --------------------------------------
// The spec defines no sign-in flow, and deep-link changes are out of scope, so
// sign-in uses the device-authorization pattern: ask the server for a device code,
// send the user to a verification URL in their browser, then poll the token
// endpoint until they approve. No token ever travels in a URL.

async function startDeviceSignIn() {
  let r;
  try { r = await request(endpoint('device'), { method: 'POST', body: JSON.stringify({ client: 'cheaper-desktop' }) }); }
  catch { return { error: 'network' }; }
  const b = r.body || {};
  const deviceCode = str(b.deviceCode), verificationUrl = str(b.verificationUrl);
  if (!r.ok || !deviceCode || !verificationUrl) return { error: r.ok ? 'bad-response' : 'server' };
  let u;
  try { u = new URL(verificationUrl); } catch { return { error: 'bad-response' }; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) return { error: 'bad-response' };
  const interval = Math.min(Math.max(Number(b.interval) || 5, 2), 30);
  const expiresIn = Math.min(Math.max(Number(b.expiresIn) || 600, 30), 900);
  return { deviceCode, verificationUrl: u.toString(), userCode: str(b.userCode), interval, expiresIn };
}

// One poll. -> { status: 'pending' | 'approved' | 'denied' | 'error', session? }
async function pollDeviceSignIn(deviceCode) {
  let r;
  try {
    r = await request(endpoint('token'), {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'device_code', device_code: deviceCode }),
    });
  } catch { return { status: 'error' }; }
  if (r.ok) {
    const s = normalizeSession(r.body);
    if (!s) return { status: 'error' };
    await saveSession(s);
    return { status: 'approved', session: s };
  }
  const code = r.body && r.body.error;
  if (r.status === 428 || code === 'authorization_pending' || code === 'slow_down') return { status: 'pending' };
  if (r.status === 400 || r.status === 401 || r.status === 403) return { status: 'denied' };
  return { status: 'error' };
}

// ---- savings vs fee ---------------------------------------------------------

const cents = (n) => Math.round(n * 100) / 100;
// Below this many downgradable calls the peek has too little signal to put a
// dollar claim in front of a user.
const PITCH_MIN_DOWNGRADABLE = 10;

// Pure. `totals` is the peek report's `totals`; `sinceDays` is the window the peek
// was run with (0 = all history); `tier`/`feeOverride` come from the subscription.
// Monthly savings is a linear rescale of the window to 30 days, or annualized/12 for
// all history -- an ESTIMATE from local logs and illustrative list prices, and the
// UI labels it as one.
function computeComparison({ totals, sinceDays, tier, feeOverride } = {}) {
  const T = totals || {};
  const days = Number(sinceDays) || 0;
  let monthly = null;
  if (days > 0 && Number.isFinite(+T.dollarsSaved)) monthly = (+T.dollarsSaved / days) * 30;
  else if (days === 0 && Number.isFinite(+T.annualizedSaved)) monthly = +T.annualizedSaved / 12;
  // A scan that saw NO calls measured nothing. Reporting its zero as "$0.00 saved" would
  // be the absent-as-zero claim the dashboard's own "No dollar figure is claimed" banner
  // exists to refuse, printed two inches below it. `calls` absent = an older peek.json:
  // keep the figure it does carry.
  const scanned = Number(T.calls);
  if (T.calls !== undefined && T.calls !== null && Number.isFinite(scanned) && scanned === 0) monthly = null;
  if (monthly != null) monthly = cents(Math.max(0, monthly));

  const t = tierOf(tier);
  const paid = !!FEES[t];
  const fee = paid ? (Number.isFinite(+feeOverride) && feeOverride !== null ? +feeOverride : FEES[t]) : 0;
  const net = monthly == null ? null : cents(monthly - fee);
  const downgradable = Number(T.downgradable) || 0;

  let state = 'free';
  if (paid) state = net == null ? 'paid-unmeasured' : net >= 0 ? 'net-positive' : 'net-negative';

  // Free-tier pitch. Fires only on the user's own measured data. `monthly` is what routing
  // ALREADY saves on the free plan, so it is never presented as what Saver adds and the pitch
  // carries no "pays for itself" verdict (cheaper-web's pricing page makes the same point).
  // The dashboard words the sentence; this only supplies the figure and the plan fee.
  let pitch = null;
  if (!paid && monthly != null && monthly > 0 && downgradable > PITCH_MIN_DOWNGRADABLE) {
    pitch = { monthly, saverFee: FEES.saver };
  }
  return { tier: t, paid, state, monthly, fee, net, pitch };
}

module.exports = {
  // the four the spec names
  saveSession, loadSession, clearSession, refreshSession,
  // everything else the main process needs
  freshSession, fetchSubscription, buildCheckoutUrl, buildManageUrl, enabled,
  startDeviceSignIn, pollDeviceSignIn,
  computeComparison, publicView, normalizeSession, isPersisted, isExpired,
  TIERS, FEES, SERVICE,
  configure, // test seam
};
