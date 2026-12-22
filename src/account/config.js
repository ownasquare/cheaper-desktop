'use strict';
// Where the account lives and whether anything account-related may appear at all.
//
// S10: the packaged base is the EMPTY STRING until the account service is deployed and read back. Empty means
// no welcome, no tray row, no network, and the bridge says `{enabled:false}` so the dashboard hides the tab.
// This file is read at call time (never cached at load), so a test or a kill switch takes effect at once.

const path = require('path');
const { PRODUCTION_BASE } = require('./contract');

const PACKAGED_BASE = '';

// Exactly the production origin, or an http loopback origin with a port (tests). No userinfo, path, query,
// fragment, other host or other port can pass: the whole string must equal one of these two shapes.
const LOOPBACK_BASE = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;

function normalizeBase(raw) {
  if (typeof raw !== 'string') return '';
  if (raw === PRODUCTION_BASE) return raw;
  const m = LOOPBACK_BASE.exec(raw);
  return m && Number(m[2]) <= 65535 ? raw : '';
}

// A packaged build ignores CHEAPER_ACCOUNT_BASE entirely. An unpackaged build honours it only when it is one of
// the two accepted shapes; a hostile or malformed override resolves to '' (nothing account-related is shown).
function resolveBase({ env, isPackaged } = {}) {
  const e = env || process.env;
  const raw = e.CHEAPER_ACCOUNT_BASE;
  if (!isPackaged && typeof raw === 'string' && raw !== '') return normalizeBase(raw);
  return normalizeBase(PACKAGED_BASE);
}

const accountDir = (home) => path.join(home, '.cheaper', 'account');
const hostOf = (base) => { try { return new URL(base).host; } catch { return ''; } };

// CHEAPER_ACCOUNT=0 or the file ~/.cheaper/account/disabled turns the whole layer off (no welcome, no tray row, no network).
function killSwitch({ env, fs, dir }) {
  const e = env || process.env;
  if (e.CHEAPER_ACCOUNT === '0') return true;
  try { return fs.existsSync(path.join(dir, 'disabled')); } catch { return false; }
}

// CHEAPER_NO_WELCOME=1 bypasses only the first screen (for end-to-end harnesses); everything else stays.
const noWelcome = (env) => (env || process.env).CHEAPER_NO_WELCOME === '1';

const platformEnum = (platform) => (['darwin', 'win32', 'linux'].includes(platform) ? platform : 'other');

module.exports = { PACKAGED_BASE, normalizeBase, resolveBase, accountDir, hostOf, killSwitch, noWelcome, platformEnum };
