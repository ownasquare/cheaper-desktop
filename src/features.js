'use strict';
// Feature toggles for the desktop dashboard: the main-process half.
//
// WHAT THIS IS: the gateway (cheaper-app) keeps a registry of every token-saving feature and layer and
// serves it at GET /api/v1/features; PUT /api/v1/features/<id> changes one (`{"state":"off|shadow|on"}`,
// or null to return to the environment). This module fetches that registry, validates it field by field,
// and turns it into a display-ready view-model the renderer only prints (renderer/features.js). It never
// hard-codes a feature: a layer the gateway lists appears here with its own switch, and a layer the gateway
// does not list does not exist here. That is what keeps one toggle per layer true as layers are added.
//
// WHAT IT NEVER DOES: decide whether a switch is allowed. The gateway says `editable` (wired, live and not
// locked by the kill switch) and `locked_by`; this module shows that and refuses nothing the gateway allows.
// The PUT needs the header `x-cheaper-admin: 1` (the gateway's CSRF guard); a state change from this app is
// the same-origin, token-bearing caller that guard exists for. Free-vs-paid gating is NOT decided here:
// the billing contract belongs to cheaper-web, so `tier` is passed through untouched.

const PATH = '/api/v1/features';
const STATES = ['off', 'shadow', 'on'];
const MAX_FEATURES = 1000;
const STALE_AFTER_MS = 15000;

const isStr = (v) => typeof v === 'string';
const clip = (s, n) => (isStr(s) ? s.slice(0, n) : '');

// Why a switch cannot be flipped, in words a person can act on. '' when it can.
function reasonFor(f) {
  if (f.editable) return '';
  if (f.locked_by) return 'Locked by ' + f.locked_by + ' (the global kill switch is on)';
  if (!f.wired) return 'Not wired into the gateway yet, so a switch would do nothing';
  if (!f.live) return 'Read once when the gateway starts: change it in the environment and restart';
  return 'The gateway does not allow changing this one';
}

function itemOf(raw) {
  if (!raw || typeof raw !== 'object' || !isStr(raw.id) || !raw.id) return null;
  const states = Array.isArray(raw.states) ? raw.states.filter((s) => STATES.includes(s)) : [];
  if (!states.length) return null;
  const f = {
    id: clip(raw.id, 80), label: clip(raw.label, 120) || raw.id, group: clip(raw.group, 60) || 'Other',
    summary: clip(raw.summary, 400), states, state: STATES.includes(raw.state) ? raw.state : 'off',
    wired: raw.wired === true, live: raw.live === true, editable: raw.editable === true,
    locked_by: isStr(raw.locked_by) ? clip(raw.locked_by, 60) : '', proof: clip(raw.proof, 600),
    docs: clip(raw.docs, 200), tier: isStr(raw.tier) ? raw.tier : '', source: clip(raw.source, 20),
  };
  f.reason = reasonFor(f);
  return f;
}

// payload -> { state: 'ok', groups, counts, kill, storeError } | { state: 'unavailable', message }
function viewOf(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.features)) {
    return { state: 'unavailable', message: 'The gateway did not return a feature list.' };
  }
  const items = payload.features.slice(0, MAX_FEATURES).map(itemOf).filter(Boolean);
  const byGroup = new Map();
  for (const it of items) {
    if (!byGroup.has(it.group)) byGroup.set(it.group, []);
    byGroup.get(it.group).push(it);
  }
  const groups = [...byGroup.entries()].map(([name, list]) => ({ name, items: list }));
  const counts = { total: items.length, on: 0, shadow: 0, off: 0, editable: 0 };
  for (const it of items) { counts[it.state] += 1; if (it.editable) counts.editable += 1; }
  const store = payload.store && typeof payload.store === 'object' ? payload.store : {};
  return { state: 'ok', groups, counts, kill: payload.kill_switch === true,
           storeError: isStr(store.error) ? clip(store.error, 200) : '' };
}

const MESSAGES = {
  missing_admin_header: 'The gateway refused the change (admin header missing).',
  unknown_feature: 'The gateway does not know this feature (it may be a newer version).',
  bad_state: 'That state is not allowed for this feature.',
  not_wired: 'This feature is not wired into the gateway yet.',
  needs_restart: 'This feature is read once at start-up; change it in the environment and restart.',
  store_unwritable: 'The gateway could not save the change (its settings file is not writable).',
  bad_json: 'The change was not understood by the gateway.',
};
function errorText(status, body) {
  const code = body && isStr(body.error) ? body.error : '';
  if (MESSAGES[code]) return MESSAGES[code];
  if (status === 401 || status === 403) return 'The gateway refused the dashboard token.';
  if (status === 0) return 'The gateway is not reachable.';
  return 'The gateway could not apply the change (HTTP ' + status + ').';
}

// get(path, token) -> { status, body }   put(path, token, bodyObject) -> { status, body }   token() -> string
// Both resolve (never reject): status 0 means the gateway could not be reached.
function createClient({ get, put, token, now = Date.now, ttlMs = 2000 }) {
  let last = null;
  let lastAt = 0;
  let inflight = null;

  function down(message) {
    if (last) return { ...last, stale: true, message };
    return { state: 'gateway-down', message, stale: false };
  }

  async function fetchView() {
    let res;
    try { res = await get(PATH, token()); } catch (e) { res = { status: 0, body: null }; }
    if (res.status === 200) {
      const view = viewOf(res.body);
      if (view.state === 'ok') { last = view; lastAt = now(); return view; }
      return down(view.message);
    }
    if (res.status === 0) return down('The gateway is not running.');
    if (res.status === 401 || res.status === 403) return down('The gateway refused the dashboard token.');
    if (res.status === 404) return down('This gateway is too old to list features. Update Cheaper.');
    return down('The gateway answered HTTP ' + res.status + '.');
  }

  async function snapshot(force = false) {
    if (!force && last && now() - lastAt < ttlMs) return last;
    if (!inflight) inflight = fetchView().finally(() => { inflight = null; });
    return inflight;
  }

  // state: 'off' | 'shadow' | 'on', or null to return the feature to the environment's value.
  async function set(id, state) {
    if (!isStr(id) || !id || id.length > 80 || !/^[A-Za-z0-9_.-]+$/.test(id)) {
      return { ok: false, message: 'That is not a feature id.', view: last };
    }
    if (state !== null && !STATES.includes(state)) {
      return { ok: false, message: 'That state is not allowed.', view: last };
    }
    let res;
    try { res = await put(PATH + '/' + encodeURIComponent(id), token(), { state }); } catch (e) { res = { status: 0, body: null }; }
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, message: '', view: await snapshot(true) };
    }
    return { ok: false, message: errorText(res.status, res.body), view: last };
  }

  return { snapshot, set };
}

module.exports = { PATH, STATES, viewOf, itemOf, reasonFor, errorText, createClient };
