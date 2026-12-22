'use strict';
// The account contract (cheaper-web owns it) as the desktop uses it at run time.
//
// docs/account/account-contract-v1.json is the byte-identical vendored copy; docs/** is not shipped in the
// packaged app, so the values the client needs live here and scripts/test-account-contract.js proves they have
// not drifted from the JSON (it pins the JSON's sha256 and compares every value below).
//
// No billing field exists in this contract (board rule 3): no plan, no entitlements, no tier, no price.
// Clients require only the fields they use and ignore the rest.

const CLIENT_ID = 'cheaper-desktop';
const PRODUCTION_BASE = 'https://account.cheaper.app';
const PLATFORMS = Object.freeze(['darwin', 'win32', 'linux', 'other']);

const RE = Object.freeze({
  loopbackRedirect: /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/,
  state: /^[A-Za-z0-9_-]{16,128}$/,
  code: /^[A-Za-z0-9_-]{43}$/,
  codeVerifier: /^[A-Za-z0-9._~-]{43,128}$/,
  codeChallenge: /^[A-Za-z0-9_-]{43}$/,
  deviceToken: /^chd_[A-Za-z0-9_-]{43}$/,
  deviceId: /^dev_[A-Za-z0-9_-]{8,64}$/,
});

const LIMITS = Object.freeze({
  loopbackPortMin: 1024,
  loopbackPortMax: 65535,
  codeTtlSeconds: 60,
  deviceExpiresInSeconds: 2592000,
  nativeBodyBytes: 8192,
  historyBodyBytes: 262144,
  historyMaxDays: 100,
  historyMinDay: '2020-01-01',
  historyMaxFutureDays: 1,
});

// HTTP status per error code. The contract's own sentences are NOT shown to people (see MESSAGES).
const ERRORS = Object.freeze({
  bad_request: 400, invalid_email: 400, weak_password: 400, email_taken: 409, invalid_credentials: 401,
  unauthorized: 401, forbidden_origin: 403, forbidden_scope: 403, email_unverified: 403, turnstile_required: 403,
  not_found: 404, method_not_allowed: 405, payload_too_large: 413, unsupported_media_type: 415,
  invalid_grant: 400, invalid_client: 400, invalid_redirect: 400, invalid_token: 400, schema_rejected: 422,
  rate_limited: 429, mail_unavailable: 503, unavailable: 503,
});

const ROUTES = Object.freeze({
  token: { method: 'POST', path: '/api/v1/token' },
  me: { method: 'GET', path: '/api/v1/me' },
  revoke: { method: 'POST', path: '/api/v1/revoke' },
  history_put: { method: 'PUT', path: '/api/v1/history/days' },
  history_get: { method: 'GET', path: '/api/v1/history' },
  history_delete: { method: 'DELETE', path: '/api/v1/history' },
  health: { method: 'GET', path: '/api/v1/health' },
});

// Keys the desktop SENDS. Everything it reads from a response is checked field by field in client.js.
const TOKEN_REQUEST_KEYS = Object.freeze(['grant_type', 'code', 'code_verifier', 'client_id', 'redirect_uri', 'device']);
const TOKEN_DEVICE_KEYS = Object.freeze(['id', 'platform']);
const AUTHORIZE_QUERY_KEYS = Object.freeze(['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge',
  'code_challenge_method', 'screen_hint', 'platform']);
const SCREEN_HINTS = Object.freeze(['signup', 'login']);
const CALLBACK_SUCCESS_KEYS = Object.freeze(['code', 'state']);
const CALLBACK_DENIED_KEYS = Object.freeze(['error', 'state']);

const HISTORY = Object.freeze({
  schema: 1,
  payloadKeys: Object.freeze(['schema', 'client', 'catalog', 'days']),
  clientKeys: Object.freeze(['kind', 'version']),
  catalogKeys: Object.freeze(['digest', 'as_of']),
  dayKeys: Object.freeze(['day', 'scope', 'basis', 'calls', 'tokens', 'unpriced_calls', 'scope_key']),
  scope: 'all',
  scopeKey: '',
  bases: Object.freeze(['measured', 'estimated']),
  forbiddenKeyFragments: Object.freeze(['text', 'prompt', 'response', 'path', 'file', 'cwd', 'dir', 'snippet',
    'session', 'sess', 'request', 'message', 'event', 'reason', 'source', 'detail', 'install', 'secret', 'usd',
    'dollar', 'saved', 'spent', 'baseline', 'cost', 'tz', 'timezone', 'host']),
});

// The bridge view the dashboard gets (UI only, not an HTTP API). It never carries a billing field or a token.
const BRIDGE_VIEW_KEYS = Object.freeze(['enabled', 'signedIn', 'email', 'persisted', 'signInPending', 'upgradeAvailable']);
const BRIDGE_NEVER_PRESENT = Object.freeze(['tier', 'plan', 'entitlements', 'price', 'token', 'access_token']);

// What a person reads. These are the desktop's own sentences (never the server's text, which could be changed
// or spoofed), one per contract error code plus the client-side failures that have no contract code.
const MESSAGES = Object.freeze({
  bad_request: 'We could not complete that. Try again.',
  invalid_email: 'That email address was not accepted.',
  weak_password: 'Those details were not accepted.',
  email_taken: 'An account with that email already exists. Use Log in instead.',
  invalid_credentials: 'Those details were not right.',
  unauthorized: 'You are signed out. Sign in again to continue.',
  forbidden_origin: 'The account service refused this request.',
  forbidden_scope: 'This needs you to sign in on the web.',
  email_unverified: 'Confirm your email address first, then try again.',
  turnstile_required: 'Finish the check on the sign-in page, then try again.',
  not_found: 'The account service could not find that.',
  method_not_allowed: 'The account service refused this request.',
  payload_too_large: 'That was too large to send.',
  unsupported_media_type: 'The account service refused this request.',
  invalid_grant: 'The sign-in expired. Start again.',
  invalid_client: 'The account service did not recognise this app.',
  invalid_redirect: 'The return address was not accepted.',
  invalid_token: 'That link has expired or was already used.',
  schema_rejected: 'The account service did not accept that data.',
  rate_limited: 'Too many attempts. Try again in a little while.',
  mail_unavailable: 'Email is not available right now.',
  unavailable: 'We could not reach the account service.',
  // client-side outcomes with no contract code
  network: 'We could not reach the account service.',
  timeout: 'The account service did not answer in time.',
  bad_response: 'The account service sent something unexpected.',
  cancelled: 'Sign-in was cancelled.',
  denied: 'Sign-in was cancelled in the browser.',
  expired: 'The sign-in did not finish in time.',
});
const GENERIC_MESSAGE = 'Sign-in did not complete.';

function messageFor(code) {
  return Object.prototype.hasOwnProperty.call(MESSAGES, code) ? MESSAGES[code] : GENERIC_MESSAGE;
}

module.exports = {
  CLIENT_ID, PRODUCTION_BASE, PLATFORMS, RE, LIMITS, ERRORS, ROUTES, TOKEN_REQUEST_KEYS, TOKEN_DEVICE_KEYS,
  AUTHORIZE_QUERY_KEYS, SCREEN_HINTS, CALLBACK_SUCCESS_KEYS, CALLBACK_DENIED_KEYS, HISTORY, BRIDGE_VIEW_KEYS,
  BRIDGE_NEVER_PRESENT, MESSAGES, GENERIC_MESSAGE, messageFor,
};
