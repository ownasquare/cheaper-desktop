#!/usr/bin/env node
'use strict';
// The contract drift test. docs/account/account-contract-v1.json is a byte-identical copy of cheaper-web's file
// (the contract owner); this pins its sha256 and proves src/account/contract.js (what the shipped app uses, since docs/**
// is not packaged) still says what the JSON says. Change the JSON in cheaper-web FIRST, re-vendor, then update the pin.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const R = path.resolve(__dirname, '..');
const JSON_PATH = path.join(R, 'docs', 'account', 'account-contract-v1.json');
const PIN = '85e959c877dea518c9b11b5ef0a6952cb6a6872192879fb86996887d00ae7b7f'; // cheaper-web origin/dev 085ca8d
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const results = [];
function test(name, fn) {
  try { fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}

const bytes = fs.readFileSync(JSON_PATH);
const C = JSON.parse(bytes.toString('utf8'));
const K = require(path.join(R, 'src', 'account', 'contract.js'));
const route = (id) => C.native.routes.find((r) => r.id === id);

console.log('\n  account contract: drift and use');

test('the vendored contract is byte-identical to the pinned cheaper-web copy', () => {
  assert.strictEqual(sha(bytes), PIN, 'docs/account/account-contract-v1.json drifted from the pin');
});
test('the pin check can fail: one changed byte gives a different digest', () => {
  assert.notStrictEqual(sha(Buffer.concat([bytes, Buffer.from(' ')])), PIN);
});
test('the contract is non-empty (an empty parse would pass every comparison below)', () => {
  assert.ok(Object.keys(C.errors).length >= 20 && C.native.routes.length >= 7 && Object.keys(C.constants).length >= 15);
});
test('no billing field exists anywhere in the contract (board rule 3)', () => {
  const text = bytes.toString('utf8');
  assert.ok(!/"(plan|entitlements|tier|price)"\s*:/.test(text), 'a billing key is present');
  for (const k of K.BRIDGE_NEVER_PRESENT) assert.ok(C.bridge_view.never_present.includes(k), k);
});
test('regexes and limits equal the contract', () => {
  const c = C.constants;
  assert.strictEqual(K.RE.loopbackRedirect.source, new RegExp(c.loopback_redirect_regex).source);
  assert.strictEqual(K.RE.state.source, new RegExp(c.state_regex).source);
  assert.strictEqual(K.RE.code.source, new RegExp(c.code_regex).source);
  assert.strictEqual(K.RE.codeVerifier.source, new RegExp(c.code_verifier_regex).source);
  assert.strictEqual(K.RE.codeChallenge.source, new RegExp(c.code_challenge_regex).source);
  assert.strictEqual(K.RE.deviceToken.source, new RegExp(c.device_token_regex).source);
  assert.strictEqual(K.RE.deviceId.source, new RegExp(c.device_id_regex).source);
  assert.strictEqual(K.LIMITS.loopbackPortMin, c.loopback_port_min);
  assert.strictEqual(K.LIMITS.loopbackPortMax, c.loopback_port_max);
  assert.strictEqual(K.LIMITS.codeTtlSeconds, c.code_ttl_seconds);
  assert.strictEqual(K.LIMITS.deviceExpiresInSeconds, c.device_expires_in_seconds);
  assert.strictEqual(K.LIMITS.nativeBodyBytes, c.native_body_limit_bytes);
  assert.strictEqual(K.LIMITS.historyBodyBytes, c.history_body_limit_bytes);
  assert.strictEqual(K.LIMITS.historyMaxDays, c.history_max_days);
  assert.strictEqual(K.LIMITS.historyMinDay, c.history_min_day);
  assert.strictEqual(K.LIMITS.historyMaxFutureDays, c.history_max_future_days);
  assert.strictEqual(K.PRODUCTION_BASE, C.production_base);
  assert.ok(C.clients.includes(K.CLIENT_ID));
});
test('the error table (codes and statuses) equals the contract, in both directions', () => {
  const want = Object.fromEntries(Object.entries(C.errors).map(([k, v]) => [k, v.status]));
  assert.deepStrictEqual(K.ERRORS, want);
});
test('routes, request keys, hints and callback keys equal the contract', () => {
  for (const id of Object.keys(K.ROUTES)) {
    assert.strictEqual(K.ROUTES[id].method, route(id).method, id);
    assert.strictEqual(K.ROUTES[id].path, route(id).path, id);
  }
  assert.strictEqual(Object.keys(K.ROUTES).length, C.native.routes.length);
  assert.deepStrictEqual(K.TOKEN_REQUEST_KEYS, route('token').request_keys);
  assert.deepStrictEqual(K.TOKEN_DEVICE_KEYS, route('token').device_keys);
  assert.deepStrictEqual(K.PLATFORMS, route('token').platform_values);
  assert.deepStrictEqual(K.AUTHORIZE_QUERY_KEYS, C.browser.authorize_query_keys);
  assert.deepStrictEqual(K.SCREEN_HINTS, C.browser.screen_hint_values);
  assert.deepStrictEqual(K.CALLBACK_SUCCESS_KEYS, C.browser.callback_success_keys);
  assert.deepStrictEqual(K.CALLBACK_DENIED_KEYS, C.browser.callback_denied_keys);
});
test('the history schema, bases and forbidden fragments equal the contract', () => {
  const h = C.history;
  assert.strictEqual(K.HISTORY.schema, h.payload_schema_version);
  assert.deepStrictEqual(K.HISTORY.payloadKeys, h.payload_keys);
  assert.deepStrictEqual(K.HISTORY.clientKeys, h.client_keys);
  assert.deepStrictEqual(K.HISTORY.catalogKeys, h.catalog_keys);
  assert.deepStrictEqual(K.HISTORY.dayKeys, h.day_keys);
  assert.deepStrictEqual(K.HISTORY.bases, h.basis_values);
  assert.deepStrictEqual([K.HISTORY.scope], h.scope_values_v1);
  assert.strictEqual(K.HISTORY.scopeKey, h.scope_key_v1);
  assert.deepStrictEqual(K.HISTORY.forbiddenKeyFragments, h.forbidden_key_fragments);
  assert.strictEqual(h.counts_only, true);
});
test('the bridge view keys equal the contract and name no billing field', () => {
  assert.deepStrictEqual(K.BRIDGE_VIEW_KEYS, C.bridge_view.keys);
  assert.deepStrictEqual(K.BRIDGE_NEVER_PRESENT, C.bridge_view.never_present);
  for (const k of K.BRIDGE_VIEW_KEYS) assert.ok(!K.BRIDGE_NEVER_PRESENT.includes(k), k);
});
test('every contract error code maps to a customer-safe sentence of the desktop\'s own', () => {
  const codes = Object.keys(C.errors);
  assert.ok(codes.length >= 20, 'non-empty companion');
  for (const code of codes) {
    const m = K.messageFor(code);
    assert.ok(m && m !== K.GENERIC_MESSAGE, code + ' has no message of its own');
    assert.ok(m.length <= 80 && /[.]$/.test(m), code + ': one short sentence');
    assert.ok(!/password|https?:|\/|stack|exception|\bat\b .*:\d|\b[45]\d\d\b|sql|d1\b|worker|token/i.test(m), code + ': leaks detail: ' + m);
  }
});
test('client-side outcomes and unknown codes are customer-safe too, and server text is never used', () => {
  for (const c of ['network', 'timeout', 'bad_response', 'cancelled', 'denied', 'expired']) assert.ok(K.MESSAGES[c], c);
  assert.strictEqual(K.messageFor('nope_not_a_code'), K.GENERIC_MESSAGE);
  assert.strictEqual(K.messageFor('__proto__'), K.GENERIC_MESSAGE);
  assert.strictEqual(K.messageFor(undefined), K.GENERIC_MESSAGE);
});
test('S7: no password field, parameter, prompt or argument exists anywhere in src/account, welcome pages included (a password is typed only on the web pages)', () => {
  const dir = path.join(R, 'src', 'account');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 11, 'non-empty companion: ' + files.length + ' files scanned');
  let sawSlug = false;
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(src.length > 300, f + ' was read');
    // the only allowed occurrence is the contract's own error code slug, which a browser page can return
    if (/weak_password/.test(src)) sawSlug = true;
    assert.ok(!/passw/i.test(src.replace(/weak_password/g, '')), f + ': password wording outside the contract code slug');
  }
  assert.ok(sawSlug, 'positive control: the scan did see the slug before it was excluded');
  assert.ok(/passw/i.test('a planted password'), 'positive control: the pattern matches');
  const W = require(path.join(dir, 'welcome.js'));
  for (const u of W.buildPages({ host: 'x' }).all) assert.ok(!/passw|type=.password|<input|autocomplete/i.test(decodeURIComponent(u.slice(15))), 'a welcome page has no input of any kind');
});

console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account contract tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
process.exit(results.every(Boolean) ? 0 : 1);
