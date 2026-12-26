'use strict';
// The desktop's one door to the brand registry that ships inside the bundled CLI.
//
// WHAT IT DOES
//   1. cliDir(): where the bundled CLI is (moved out of main.js unchanged in order and meaning).
//   2. load(dir) / use(core) / current(): read <cli>/assets/gateway/app/brand_registry.json through the CLI's own shared
//      runtime (brand_core.js) once, and hand the initialised core to whoever asks. src/analytics.js asks for it to name
//      provider families and harnesses; nothing here holds a roster.
//   3. splashUrl(core) / errorUrl(core, msg): the two generated `data:` pages main.js shows while the gateway starts and when
//      it does not answer. Both are built ONCE at module load by main.js from the registry's own words and colours (wordmark,
//      name, token, accent per theme) and themed by CSS `prefers-color-scheme`.
//
// SAFETY
//   The splash page is a `data:` page that carries the preload bridge, so nothing from the registry reaches it unchecked:
//   every colour must be #rrggbb, every word must be a short run of letters, digits, space, dot and hyphen, and everything
//   is HTML-escaped. If the registry cannot be read or fails that check, the two pages fall back to the strings the app has
//   always shown (the block marked legacy-fallback below), so a broken bundle still opens a readable window.
//   The pages have no script of their own (the Retry button keeps the inline handler it always had), no remote URL, no
//   font and no image.
//
// WHERE THE BRAND COLOURS LIVE
//   Only in the registry. This file and main.js hold no brand colour literal outside the legacy-fallback block; the
//   neutral page colours (background, text, muted, card) are the gateway dashboard's own tokens, light and dark as separate
//   contracts. scripts/test-brand.js enforces both statements.

const fs = require('fs');
const path = require('path');

// ---- where the bundled CLI is -------------------------------------------------------------------------------------------------

// Packaged: <resources>/cli (electron-builder copies the installed `cheaper` package there). Dev: the installed
// node_modules/cheaper. There is deliberately NO environment override here: main.js executes code from this folder, so the
// folder is chosen by the build alone. Tests name a folder explicitly with load(dir).
function cliDir(opts) {
  const o = opts || {};
  const root = o.root || path.join(__dirname, '..');
  if (typeof o.resourcesPath === 'string' && o.resourcesPath) {
    const packaged = path.join(o.resourcesPath, 'cli');
    if (fs.existsSync(path.join(packaged, 'bin', 'cheaper.js'))) return packaged;
  }
  try { return path.dirname(require.resolve('cheaper/package.json', { paths: [root] })); }
  catch { return path.join(root, 'node_modules', 'cheaper'); }
}

// ---- the registry ---------------------------------------------------------------------------------------------------------------

let state = { dir: null, registryPath: null, etag: null, error: 'not loaded', core: null };

// Reads and initialises the registry under <dir>/assets/gateway/app. Returns the core, or null (and says why in status()).
function load(dir) {
  const next = { dir: dir || null, registryPath: null, etag: null, error: null, core: null };
  try {
    // absolute, so require() reads it as a file path and never as a package name
    const app = path.join(path.resolve(String(dir)), 'assets', 'gateway', 'app');
    next.registryPath = path.join(app, 'brand_registry.json');
    const core = require(path.join(app, 'brand_core.js'));
    const reg = JSON.parse(fs.readFileSync(next.registryPath, 'utf8'));
    if (!core.init(reg)) throw new Error('brand_core refused the registry');
    next.core = core;
    next.etag = typeof reg.etag === 'string' ? reg.etag : null;
  } catch (e) {
    next.error = String((e && e.message) || e);
    next.core = null;
  }
  state = next;
  return next.core;
}
// Tests: install a core (or null for "unreadable") without touching the disk.
function use(core) {
  state = { dir: null, registryPath: null, etag: null, error: core ? null : 'none installed', core: core || null };
  return state.core;
}
const current = () => state.core;
const status = () => Object.assign({}, state, { core: undefined, ready: !!state.core });

// ---- the generated pages --------------------------------------------------------------------------------------------------------

const HEX6 = /^#[0-9a-fA-F]{6}$/;
const WORD = /^[A-Za-z0-9][A-Za-z0-9 .\-]{0,23}$/;

// The registry's brand block, checked. null means "do not build from it".
function brandFrom(core) {
  try {
    if (!core || typeof core.ready !== 'function' || !core.ready()) return null;
    const reg = core.registry();
    const b = reg && reg.brand;
    if (!b || !b.wordmark || !b.colors) return null;
    const out = { name: b.name, token: b.token, head: b.wordmark.head, tail: b.wordmark.tail, themes: {} };
    for (const k of ['name', 'token', 'head', 'tail']) if (typeof out[k] !== 'string' || !WORD.test(out[k])) return null;
    for (const t of ['dark', 'light']) {
      const c = b.colors[t];
      if (!c || typeof c.accent !== 'string' || !HEX6.test(c.accent) || typeof c.accentText !== 'string' || !HEX6.test(c.accentText)) return null;
      out.themes[t] = { accent: c.accent, accentText: c.accentText };
    }
    return out;
  } catch { return null; }
}

// Page neutrals: the gateway dashboard's own tokens (dashboard.html :root, light by prefers-color-scheme), so the hand-off from
// the splash to the dashboard does not flash a different grey. Light and dark are separate contracts, each with its own pairs;
// scripts/test-brand.js computes the WCAG ratio of every pair from the CSS emitted below.
const PAGE = {
  dark: { bg: '#0a0a0c', card: '#141418', fg: '#f2f2f5', muted: '#9a9aa4' },
  light: { bg: '#f6f6f8', card: '#ffffff', fg: '#18181b', muted: '#5b616e' },
};

const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const vars = (p, t) => `--bg:${p.bg};--card:${p.card};--fg:${p.fg};--muted:${p.muted};--accent:${t.accent};--accent-text:${t.accentText}`;

// Dark is the default (the dashboard's default); a light OS flips it. The accent is a fill (the dot, 3:1); the accent TEXT colour
// is the one for words, the wordmark's tail and the focus ring (4.5:1).
function baseCss(b) {
  return `:root{${vars(PAGE.dark, b.themes.dark)};color-scheme:dark}
@media (prefers-color-scheme: light){:root{${vars(PAGE.light, b.themes.light)};color-scheme:light}}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:14px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
main{text-align:center}
.wm{font-size:22px;font-weight:800;letter-spacing:-.02em;margin-bottom:12px}.wm span{color:var(--accent-text)}`;
}
const SPLASH_CSS = `.dot{width:8px;height:8px;border-radius:50%;background:var(--accent);display:inline-block;margin-right:8px;animation:pulse 1.2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.3}50%{opacity:1}}
@media (prefers-reduced-motion: reduce){.dot{animation:none}}
@media (forced-colors: active){.dot{background:Highlight;forced-color-adjust:none}}`;
const ERROR_CSS = `.card{max-width:320px}.mut{color:var(--muted);font-size:12px;margin-top:6px}
button{margin-top:14px;border:1px solid var(--muted);background:var(--card);color:var(--fg);border-radius:9px;padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer}
button:hover{border-color:var(--fg)}button:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}
details.info{margin-top:10px}details.info summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;box-sizing:border-box;border:1px solid var(--muted);border-radius:50%;color:var(--muted);font-size:12px;font-weight:700}
details.info summary::-webkit-details-marker{display:none}details.info summary:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}
details.info .mut{word-break:break-all;max-height:5rem;overflow:auto}
@media (forced-colors: active){button,details.info summary{border-color:ButtonText}}`;

// The wordmark is two spans, so it carries the product token as its one accessible name.
const wordmark = (b) => `<div class="wm" role="img" aria-label="${esc(b.token)}">${esc(b.head)}<span>${esc(b.tail)}</span></div>`;
const page = (b, extraCss, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="dark light"><title>${esc(b.name)}</title>
<style>${baseCss(b)}
${extraCss}</style></head><body>${body}</body></html>`;
const dataUrl = (html) => 'data:text/html,' + encodeURIComponent(html);

function splashUrl(core) {
  const b = brandFrom(core);
  if (!b) return LEGACY_SPLASH_URL;
  try {
    return dataUrl(page(b, SPLASH_CSS, `<main>${wordmark(b)}<div role="status"><span class="dot" aria-hidden="true"></span>Starting ${esc(b.name)}…</div></main>`));
  } catch { return LEGACY_SPLASH_URL; }
}

// `extra` is optional: { next, logPath }. `next` is one more sentence (what to do); `logPath` is where the gateway's log file is,
// offered behind an info icon (a <details>, so it needs no script). Both are escaped. With no extra the markup is unchanged.
function extraHtml(extra) {
  const x = extra && typeof extra === 'object' ? extra : {};
  const next = typeof x.next === 'string' && x.next ? `\n<div class="mut">${esc(x.next)}</div>` : '';
  const log = typeof x.logPath === 'string' && x.logPath
    ? `\n<details class="info"><summary aria-label="Where the log file is" title="Where the log file is">i</summary><div class="mut">The log file is at ${esc(x.logPath)}</div></details>` : '';
  return next + log;
}

function errorUrl(core, msg, extra) {
  const b = brandFrom(core);
  if (!b) return legacyErrorUrl(msg, extra);
  try {
    return dataUrl(page(b, ERROR_CSS, `<main class="card">${wordmark(b)}<div>${esc(b.name)} couldn't reach the gateway</div>
<div class="mut">${esc(msg)}</div>${extraHtml(extra)}<button onclick="location.href='cheaper-retry://retry'">Retry</button></main>`));
  } catch { return legacyErrorUrl(msg, extra); }
}

// <legacy-fallback>
// Exactly the two pages the app showed before the registry existed, byte for byte (scripts/test-brand.js pins the splash's
// SHA-256). Reached only when the registry cannot be read or fails the checks in brandFrom(). This block is the ONLY place in
// the desktop's own code that still names the old amber; the registry-built pages never contain it.
const LEGACY_SPLASH_URL = `data:text/html,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:#0b0b0d;color:#ececf0;
font:14px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
.dot{width:8px;height:8px;border-radius:50%;background:#ff8a34;display:inline-block;margin-right:8px;
animation:pulse 1.2s ease-in-out infinite}@keyframes pulse{0%,100%{opacity:.3}50%{opacity:1}}</style>
</head><body><div><span class="dot"></span>Starting Cheaper…</div></body></html>`)}`;

function legacyErrorUrl(msg, extra) {
  return `data:text/html,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:#0b0b0d;color:#ececf0;
font:14px -apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
.card{text-align:center;max-width:320px}.mut{color:#8a8a94;font-size:12px;margin-top:6px}
button{margin-top:14px;border:1px solid #26262c;background:#1c1c22;color:#ececf0;border-radius:9px;
padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer}
</style></head><body><div class="card"><div>Cheaper couldn't reach the gateway</div>
<div class="mut">${esc(msg)}</div>${extraHtml(extra)}<button onclick="location.href='cheaper-retry://retry'">Retry</button></div></body></html>`)}`;
}
// </legacy-fallback>

module.exports = { cliDir, load, use, current, status, brandFrom, splashUrl, errorUrl };
