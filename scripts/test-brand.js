#!/usr/bin/env node
'use strict';
// Gate G13: the desktop prints the same brand words and colours as the CLI and the gateway dashboard, because it reads them from
// the brand registry that ships in the bundled CLI and writes none of its own.
//
// WHAT IS CHECKED (each has a red control further down: a mutated copy of the desktop must turn exactly that check red)
//   registry-bundle         the registry file exists, is the size the registry promises (>= 10 providers, >= 55 harnesses), and
//                           its coreSha256 is the SHA-256 of the brand_core.js beside it. The etag is printed.
//   splash-page             the splash carries the registry wordmark, name, token and accent for BOTH themes, is themed by
//                           prefers-color-scheme, and holds no remote URL, script, image, font or @import (decoded first: the page
//                           is URL-encoded, so a check on the raw string could never see "https://").
//   error-page              the same, plus the message is HTML-escaped and Retry still navigates to cheaper-retry://.
//   contrast                every text pair and every UI-boundary pair of both pages, in dark and in light, measured from the
//                           CSS the page really carries (WCAG: text 4.5, large or boundary 3).
//   page-tokens             the page neutrals (bg, card, text, muted; dark and light) equal docs/brand/ui-tokens.json, the copy of the
//                           shared token file (spec 009 FR-005, contract C3).
//   fallback-exact          with no registry, an unreadable one, or one whose colours or words are hostile, both pages are the
//                           strings the app showed before (SHA-256 of the original splash and error page).
//   main-brand-colour       main.js holds no brand colour (the legacy amber, or any colour the registry names); src/brand.js holds
//                           none either, except the legacy amber inside its marked fallback block.
//   main-wiring             the REAL main.js, run under the recording electron stub: the first page it loads is the registry
//                           splash, the splash stays an allowed navigation (the exact-string Set still matches), the error page
//                           does not; with no registry in reach it loads the legacy splash.
//   peekview-key            peekView keeps the CLI's stable key.
//   labels-equal-registry   every provider family and every harness label the desktop prints equals the registry's.
//   verify-bundle-coverage  scripts/verify-bundle.js hashes the subtrees the new brand files live in, and the hash really covers them.
//   window-loads-dashboard-only  main.js never calls loadFile: the window shows the gateway dashboard, not a local page (see docs/brand).
//
// CHEAPER_CLI_DIR (tests only; the app has no such override) names the cheaper-app cli folder when node_modules/cheaper is not
// linked. If the registry path does not exist this script EXITS NON-ZERO naming it: it never skips and never passes over nothing.
//
// MUTATION CONTROLS run after the checks (set CHEAPER_BRAND_NO_MUTATIONS=1 to skip them while iterating): each one edits a scratch
// copy of the desktop, requires the edit to have landed (grep for the effect), runs the checks on the copy and requires the NAMED check
// to be red. The final lines say which mutation turned which check red.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { loadMain, startGateway } = require('./lib/main-harness');

const R = path.resolve(__dirname, '..');
const realBrand = require(path.join(R, 'src', 'brand.js'));
const CLI = path.resolve(process.env.CHEAPER_CLI_DIR || realBrand.cliDir({ root: R }));
const REG_PATH = path.join(CLI, 'assets', 'gateway', 'app', 'brand_registry.json');
const CORE_PATH = path.join(CLI, 'assets', 'gateway', 'app', 'brand_core.js');

if (!fs.existsSync(REG_PATH)) {
  console.error('test-brand: the brand registry does not exist at ' + REG_PATH);
  console.error('  This check never skips. Link node_modules/cheaper (npm install) or set CHEAPER_CLI_DIR to the cheaper-app cli folder.');
  process.exit(2);
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
// The original pages, measured from origin/dev's main.js at commit 87d4d60 (the splash, and the error page for the one message main.js uses).
const LEGACY_MSG = 'The routing gateway did not respond in time.';
const LEGACY_SPLASH_SHA = 'cffa3ecd74a3eb8b926377c004ef5350ba1c1a3fc316aa28f73d913af5514f33';
const LEGACY_ERROR_SHA = 'a0d18dc1036a00a8f726b0ae21edaebd5e25a725b17290a0cf2c532e4bc6d1b1';
const AMBER = '#ff8a34';

// ---- helpers -------------------------------------------------------------------------------------------------------------------
const decode = (url) => { assert.ok(typeof url === 'string' && url.startsWith('data:text/html,'), 'a data:text/html URL'); return decodeURIComponent(url.slice('data:text/html,'.length)); };
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const parseVars = (block) => Object.fromEntries(block.split(';').map((s) => s.split(':')).filter((p) => p.length === 2 && p[0].trim().startsWith('--')).map(([k, v]) => [k.trim().slice(2), v.trim()]));
function themes(html) {
  const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1];
  assert.ok(style, 'the page has a <style> block');
  const dark = style.match(/^:root\{([^}]*)\}/m), light = style.match(/@media \(prefers-color-scheme: light\)\{:root\{([^}]*)\}\}/);
  assert.ok(dark && light, 'a dark :root block and a prefers-color-scheme: light override');
  return { style, dark: parseVars(dark[1]), light: parseVars(light[1]) };
}
const copyDir = (src, dst) => {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(a, b); else if (e.isFile()) fs.copyFileSync(a, b);
  }
};
// The part of the desktop the checks read or run: main.js, preload.js, package.json, src/ and verify-bundle.js.
function scratchCopy(root, tag, withCli) {
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-brand-' + tag + '-'));
  for (const f of ['main.js', 'preload.js', 'package.json']) fs.copyFileSync(path.join(root, f), path.join(dst, f));
  copyDir(path.join(root, 'src'), path.join(dst, 'src'));
  fs.mkdirSync(path.join(dst, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'verify-bundle.js'), path.join(dst, 'scripts', 'verify-bundle.js'));
  fs.mkdirSync(path.join(dst, 'docs', 'brand'), { recursive: true }); // the token copy the page-tokens check reads (spec 009 T043)
  fs.copyFileSync(path.join(root, 'docs', 'brand', 'ui-tokens.json'), path.join(dst, 'docs', 'brand', 'ui-tokens.json'));
  // The production lookup (require.resolve('cheaper/package.json')) finds the CLI through node_modules, exactly as in a dev checkout.
  if (withCli) { fs.mkdirSync(path.join(dst, 'node_modules')); fs.symlinkSync(withCli, path.join(dst, 'node_modules', 'cheaper'), 'dir'); }
  return dst;
}

// ---- the checks ---------------------------------------------------------------------------------------------------------------
// ctx: { root, cli, runtime }. Returns [{ name, ok, detail }] and prints nothing itself.
async function runChecks(ctx) {
  const out = [];
  const add = async (name, fn) => {
    try { const note = await fn(); out.push({ name, ok: true, note: note || '' }); }
    catch (e) { out.push({ name, ok: false, detail: String((e && e.message) || e).split('\n')[0].slice(0, 220) }); }
  };
  const read = (rel) => fs.readFileSync(path.join(ctx.root, rel), 'utf8');
  const brand = require(path.join(ctx.root, 'src', 'brand.js'));
  const A = require(path.join(ctx.root, 'src', 'analytics.js'));
  const core = brand.load(ctx.cli);
  if (!core) { out.push({ name: 'registry-bundle', ok: false, detail: 'brand.load failed: ' + brand.status().error }); return out; }
  const reg = core.registry();
  const B = reg.brand;

  await add('registry-bundle', () => {
    assert.ok(reg.providers.length >= 10, 'at least 10 providers, got ' + reg.providers.length);
    assert.ok(reg.harnesses.length >= 55, 'at least 55 harnesses, got ' + reg.harnesses.length);
    assert.strictEqual(sha256(fs.readFileSync(path.join(ctx.cli, 'assets', 'gateway', 'app', 'brand_core.js'))), reg.coreSha256, 'coreSha256 equals the SHA-256 of brand_core.js');
    assert.ok(typeof reg.etag === 'string' && reg.etag, 'the registry carries an etag');
    return 'etag ' + reg.etag + ', coreSha256 ' + reg.coreSha256.slice(0, 12) + ', ' + reg.providers.length + ' providers, ' + reg.harnesses.length + ' harnesses';
  });

  const noRemote = (html) => {
    assert.ok(!/https?:\/\//i.test(html), 'no http(s) URL in the page');
    // (an href ATTRIBUTE has white space before it; the Retry button's `location.href=` is script text and is allowed)
    for (const bad of [/<script/i, /<img/i, /<link/i, /<iframe/i, /<a[\s>]/i, /url\(/i, /@import/i, /@font-face/i, /\ssrc=/i, /\shref=/i])
      assert.ok(!bad.test(html), 'the page holds no ' + bad);
  };
  const brandChecks = (html) => {
    const t = themes(html);
    assert.ok(html.includes('>' + B.wordmark.head + '<span>' + B.wordmark.tail + '</span>'), 'the registry wordmark (' + B.wordmark.head + '|' + B.wordmark.tail + ')');
    assert.ok(html.includes('aria-label="' + B.token + '"'), 'the registry token is the wordmark name');
    assert.ok(html.includes('<title>' + B.name + '</title>'), 'the title is the registry name');
    assert.ok(html.includes(B.name), 'the registry name');
    // accent per theme: dark in the default block, light in the prefers-color-scheme: light block, and in no other place
    for (const th of ['dark', 'light']) {
      assert.strictEqual(t[th].accent.toLowerCase(), B.colors[th].accent.toLowerCase(), th + ' accent');
      assert.strictEqual(t[th]['accent-text'].toLowerCase(), B.colors[th].accentText.toLowerCase(), th + ' accent text');
    }
    assert.ok(!html.toLowerCase().includes(AMBER), 'the registry page never carries the legacy amber');
    assert.ok(/\.wm span\{color:var\(--accent-text\)\}/.test(t.style), 'the wordmark tail uses the accent TEXT colour');
    return t;
  };

  await add('splash-page', () => {
    const html = decode(brand.splashUrl(core));
    noRemote(html);
    brandChecks(html);
    assert.ok(html.includes('Starting ' + B.name + '\u2026'), 'the status text');
    assert.ok(/background:var\(--accent\);/.test(html), 'the dot is the accent fill');
    assert.ok(/prefers-reduced-motion: reduce\)\{\.dot\{animation:none\}/.test(html), 'reduced motion stops the pulse');
    return html.length + ' bytes decoded';
  });

  await add('error-page', () => {
    const hostile = '<b>x</b>&"\'';
    const html = decode(brand.errorUrl(core, hostile));
    noRemote(html);
    brandChecks(html);
    assert.ok(html.includes(B.name + ' couldn\'t reach the gateway'), 'the headline');
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;&amp;&quot;&#39;') && !html.includes('<b>x'), 'the message is HTML-escaped');
    assert.ok(html.includes("onclick=\"location.href='cheaper-retry://retry'\""), 'Retry still navigates to cheaper-retry://retry');
    assert.ok(/button:focus-visible\{outline:2px solid var\(--accent-text\)/.test(html), 'a visible keyboard focus ring');
    // spec 009 T042: the optional next step and the log place behind an info icon (a <details>, no script), 24 by 24 px, escaped
    const rich = decode(brand.errorUrl(core, 'm', { next: 'Do this.', logPath: '~/.cheaper/<x>.log' }));
    noRemote(rich);
    assert.ok(rich.includes('Do this.'), 'the next step is on the page');
    assert.ok(/<details class="info"><summary aria-label="Where the log file is"[^>]*>i<\/summary><div class="mut">The log file is at ~\/\.cheaper\/&lt;x&gt;\.log<\/div><\/details>/.test(rich), 'the log place is behind an escaped info icon');
    assert.ok(/details\.info summary\{[^}]*width:24px;height:24px/.test(rich), 'the info icon is 24 by 24 px');
    assert.ok(!html.includes('<details'), 'with no extra the registry page has no info icon');
    return html.length + ' bytes decoded';
  });

  await add('contrast', () => {
    const PAIRS = [
      ['text', 'fg', 'bg', 4.5], ['muted text', 'muted', 'bg', 4.5], ['button text', 'fg', 'card', 4.5],
      ['wordmark tail', 'accent-text', 'bg', 4.5], ['focus ring', 'accent-text', 'card', 3], ['dot', 'accent', 'bg', 3], ['button border', 'muted', 'bg', 3],
    ];
    let n = 0; const mins = { dark: 99, light: 99 };
    for (const [pageName, html] of [['splash', decode(brand.splashUrl(core))], ['error', decode(brand.errorUrl(core, 'x'))]]) {
      const t = themes(html);
      // the pairs measured are the pairs rendered: each role below is wired to the variable the pair names
      assert.ok(/\.mut\{color:var\(--muted\)/.test(t.style) || pageName === 'splash', 'muted text uses --muted');
      assert.ok(/button\{[^}]*border:1px solid var\(--muted\);background:var\(--card\);color:var\(--fg\)/.test(t.style) || pageName === 'splash', 'the button uses --muted/--card/--fg');
      assert.ok(/html,body\{[^}]*background:var\(--bg\);color:var\(--fg\)/.test(t.style), 'the page uses --bg/--fg');
      for (const th of ['dark', 'light']) for (const [what, fg, bg, min] of PAIRS) {
        const a = t[th][fg], b = t[th][bg];
        assert.ok(/^#[0-9a-f]{6}$/i.test(a) && /^#[0-9a-f]{6}$/i.test(b), pageName + ' ' + th + ' ' + what + ' colours are #rrggbb (' + a + ', ' + b + ')');
        const r = ratio(a, b);
        assert.ok(r >= min, pageName + ' ' + th + ' ' + what + ' ' + a + ' on ' + b + ' is ' + r.toFixed(2) + ':1, needs ' + min);
        mins[th] = Math.min(mins[th], r); n++;
      }
    }
    assert.strictEqual(n, 28, 'all 28 pairs were measured (2 pages x 2 themes x 7 pairs)');
    return n + ' pairs, lowest ' + mins.dark.toFixed(2) + ':1 dark, ' + mins.light.toFixed(2) + ':1 light';
  });

  // spec 009 T043 (FR-005, contract C3): the neutral page colours are the shared token file's, role by role, in both themes.
  // docs/brand/ui-tokens.json is a byte copy of cheaper-app docs/design/ui-tokens.json (scripts/test-account-welcome.js compares it with the source).
  await add('page-tokens', () => {
    const tk = JSON.parse(read('docs/brand/ui-tokens.json'));
    const roleOf = { bg: 'bg', card: 'card', fg: 'text', muted: 'muted' };
    let n = 0;
    for (const [pageName, html] of [['splash', decode(brand.splashUrl(core))], ['error', decode(brand.errorUrl(core, 'x'))]]) {
      const t = themes(html);
      for (const th of ['dark', 'light']) for (const [cssName, role] of Object.entries(roleOf)) {
        assert.ok(tk.roles[role] && /^#[0-9a-f]{6}$/.test(tk.roles[role][th]), 'the token ' + role + ' ' + th + ' exists');
        assert.strictEqual(t[th][cssName], tk.roles[role][th], pageName + ' ' + th + ' --' + cssName + ' is ' + t[th][cssName] + ', the token ' + role + ' is ' + tk.roles[role][th]);
        n++;
      }
    }
    assert.strictEqual(n, 16, 'all 16 values were compared (2 pages x 2 themes x 4 roles)');
    return n + ' values equal the tokens';
  });

  await add('fallback-exact', () => {
    assert.strictEqual(sha256(brand.splashUrl(null)), LEGACY_SPLASH_SHA, 'no registry: the original splash, byte for byte');
    assert.strictEqual(sha256(brand.errorUrl(null, LEGACY_MSG)), LEGACY_ERROR_SHA, 'no registry: the original error page, byte for byte');
    assert.ok(decode(brand.splashUrl(null)).includes('Starting Cheaper\u2026'));
    // a registry that is unreadable on disk
    assert.strictEqual(brand.load(path.join(os.tmpdir(), 'cheaper-no-such-cli-dir')), null);
    assert.ok(/brand_core|brand_registry|Cannot find|ENOENT/.test(brand.status().error || ''), 'the reason is kept');
    assert.strictEqual(sha256(brand.splashUrl(brand.current())), LEGACY_SPLASH_SHA, 'unreadable registry: the original splash');
    brand.load(ctx.cli);
    // hostile registries: a colour that is not #rrggbb, a word that could carry markup
    const fake = (mut) => { const c = JSON.parse(JSON.stringify(reg)); mut(c.brand); return { ready: () => true, registry: () => c }; };
    const hostile = [
      ['dark accent is CSS', (b) => { b.colors.dark.accent = 'red;}body{display:none'; }],
      ['light accent text is not hex', (b) => { b.colors.light.accentText = 'url(https://example.test/x)'; }],
      ['tail carries markup', (b) => { b.wordmark.tail = '<script>alert(1)</script>'; }],
      ['name carries a quote', (b) => { b.name = 'Cheaper" onload="x'; }],
      ['token is empty', (b) => { b.token = ''; }],
      ['colours are missing', (b) => { delete b.colors; }],
    ];
    for (const [what, mut] of hostile) {
      assert.strictEqual(sha256(brand.splashUrl(fake(mut))), LEGACY_SPLASH_SHA, 'hostile registry (' + what + '): the original splash');
      assert.strictEqual(sha256(brand.errorUrl(fake(mut), LEGACY_MSG)), LEGACY_ERROR_SHA, 'hostile registry (' + what + '): the original error page');
    }
    // the same fake with NO mutation is accepted, so the rows above fail for their mutation and not for the fake itself
    assert.notStrictEqual(sha256(brand.splashUrl(fake(() => {}))), LEGACY_SPLASH_SHA, 'an unmutated fake registry builds the registry page');
    return hostile.length + ' hostile registries all fall back';
  });

  await add('main-brand-colour', () => {
    const main = read('main.js'), src = read(path.join('src', 'brand.js'));
    const colours = [];
    for (const th of ['dark', 'light']) for (const k of ['accent', 'accentText', 'onAccent']) colours.push(B.colors[th][k]);
    assert.ok(colours.length === 6 && colours.every((c) => /^#[0-9a-f]{6}$/i.test(c)), 'the registry names six brand colours');
    const has = (text, hex) => text.toLowerCase().includes(hex.toLowerCase());
    assert.ok(!has(main, AMBER), 'main.js holds no legacy amber');
    for (const c of colours) assert.ok(!has(main, c), 'main.js holds no registry brand colour (' + c + ')');
    assert.ok(/const SPLASH_HTML = brand\.splashUrl\(BRAND\);/.test(main), 'SPLASH_HTML is built from the registry, once, as a module constant');
    assert.ok(/return brand\.errorUrl\(BRAND, msg, extra\);/.test(main), 'the error page is built from the registry');
    assert.ok(/new Set\(\[SPLASH_HTML\]\)/.test(main), 'the trusted set is still the exact splash string');
    // src/brand.js: the amber only inside the marked fallback, and no registry brand colour at all
    const m = src.match(/\/\/ <legacy-fallback>[\s\S]*?\/\/ <\/legacy-fallback>/);
    assert.ok(m, 'src/brand.js marks its legacy fallback block');
    assert.ok(has(m[0], AMBER), 'the legacy amber is inside the marked block (positive control for this scan)');
    const outside = src.replace(m[0], '');
    assert.ok(!has(outside, AMBER), 'src/brand.js holds the amber only inside its legacy fallback block');
    for (const th of ['dark', 'light']) for (const k of ['accent', 'accentText']) assert.ok(!has(outside, B.colors[th][k]), 'src/brand.js holds no registry brand colour (' + B.colors[th][k] + ')');
    return 'main.js: 0 of 7 brand hexes; src/brand.js: amber only in the fallback block';
  });

  await add('peekview-key', () => {
    const row = (o) => Object.assign({ label: 'Stale Label', status: 'supported', calls: 10, downgradable: 2, dollarsSaved: 1, examples: [] }, o);
    const v = (r) => A.peekView({ harnesses: [r], totals: {} }).harnesses[0];
    assert.strictEqual(v(row({ key: 'claude-code' })).key, 'claude-code', 'the CLI key survives');
    assert.strictEqual(v(row({ key: 'codex', label: 'Whatever' })).key, 'codex');
    assert.strictEqual(v(row({ label: 'Mystery Tool' })).key, 'Mystery Tool', 'no key from an older CLI: the cleaned label');
    assert.strictEqual(v(row({ key: 7, label: 'Mystery Tool' })).key, 'Mystery Tool', 'a key that is not a string is ignored');
    const o = { key: 'codex' };
    assert.deepStrictEqual(v(row({ key: 'codex', brand: o })).brand, o, 'a plain brand object is passed through');
    for (const bad of [null, undefined, 'x', 3, ['a']]) assert.strictEqual(v(row({ brand: bad })).brand, null, 'brand ' + JSON.stringify(bad) + ' becomes null');
    return 'key and brand pass-through';
  });

  await add('labels-equal-registry', () => {
    const keys = reg.providers.map((p) => p.key);
    for (const k of ['google', 'moonshot', 'microsoft']) assert.ok(keys.includes(k), k + ' is a registry provider');
    for (const p of reg.providers) assert.deepStrictEqual(A.familyInfo(p.key), { label: p.label, hue: p.hue }, 'provider ' + p.key);
    const row = (o) => Object.assign({ status: 'supported', calls: 5, downgradable: 1, dollarsSaved: 1, examples: [] }, o);
    const label = (r) => A.peekView({ harnesses: [r], totals: {} }).harnesses[0].label;
    let n = 0;
    for (const h of reg.harnesses) {
      assert.strictEqual(label(row({ key: h.key, label: 'stale ' + h.key })), h.label, 'harness ' + h.key + ' by its key');
      assert.strictEqual(label(row({ label: h.label })), h.label, 'harness ' + h.key + ' by its label (an older CLI sends no key)');
      n++;
    }
    assert.ok(n >= 55, 'checked at least 55 harnesses, checked ' + n);
    assert.strictEqual(label(row({ key: 'no-such-tool', label: 'Some Tool' })), 'Some Tool', 'a harness the registry does not know keeps the CLI label');
    assert.strictEqual(label(row({ key: 'constructor', label: 'Odd Tool' })), 'Odd Tool', 'a prototype name is not a harness');
    return reg.providers.length + ' providers, ' + n + ' harnesses (by key and by label)';
  });

  await add('verify-bundle-coverage', () => {
    const vb = read(path.join('scripts', 'verify-bundle.js'));
    assert.ok(/\['src',/.test(vb) && /\['assets\/gateway',/.test(vb), 'verify-bundle.js compares the src and assets/gateway subtrees');
    const { hashDir } = require(path.join(ctx.cli, 'src', 'freshness'));
    const files = { src: ['brand.js', 'brand/registry.json', 'peek/marks.js', 'peek/marks.data.js'], 'assets/gateway': ['app/brand_core.js', 'app/brand_registry.json', 'app/brand.py'] };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-brand-cover-'));
    try {
      let n = 0;
      for (const [sub, list] of Object.entries(files)) for (const rel of list) {
        const srcFile = path.join(ctx.cli, sub, rel);
        assert.ok(fs.existsSync(srcFile), 'the CLI has ' + sub + '/' + rel);
        const dir = path.join(tmp, sub.replace('/', '_') + '_' + n), dst = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(path.join(dir, 'anchor.txt'), 'x');
        fs.copyFileSync(srcFile, dst);
        const before = hashDir(dir);
        assert.ok(hashDir(dir, { only: new RegExp('^' + rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[/\\\\]') + '$') }), sub + '/' + rel + ' is walked by hashDir');
        const buf = fs.readFileSync(dst); buf[0] = buf[0] ^ 1; fs.writeFileSync(dst, buf);
        assert.notStrictEqual(hashDir(dir), before, 'flipping a byte of ' + sub + '/' + rel + ' changes the hash verify-bundle compares');
        n++;
      }
      // control: a file hashDir ignores (a compiled cache) does not move the hash, so the assertion above can fail
      const ign = path.join(tmp, 'ignored'); fs.mkdirSync(path.join(ign, '__pycache__'), { recursive: true }); fs.writeFileSync(path.join(ign, 'a.txt'), 'x');
      const h0 = hashDir(ign); fs.writeFileSync(path.join(ign, '__pycache__', 'brand.cpython-312.pyc'), 'y');
      assert.strictEqual(hashDir(ign), h0, 'control: a .pyc under __pycache__ is not hashed');
      return n + ' brand files covered by the src and assets/gateway hashes';
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await add('window-loads-dashboard-only', () => {
    const main = read('main.js');
    assert.ok((main.match(/loadURL\(/g) || []).length >= 2, 'positive control: main.js does call loadURL');
    assert.ok(!/loadFile\s*\(/.test(main), 'main.js has no loadFile');
    assert.ok(!/index\.html/.test(main), 'main.js never names an index.html page');
    return 'the window loads URLs only, never a local page';
  });

  if (ctx.runtime) {
    await add('main-wiring', async () => {
      const scratchOn = scratchCopy(ctx.root, 'on', ctx.cli), scratchOff = scratchCopy(ctx.root, 'off', null);
      const gw = await startGateway();
      const home = (t) => fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-brand-home-' + t + '-'));
      const homes = [];
      try {
        // registry in reach: the production lookup finds the CLI through node_modules and main.js builds the registry splash
        const h = await loadMain({ root: scratchOn, home: (homes[0] = home('on')), port: gw.port });
        try {
          await h.ready();
          const first = h.rec.loads[0];
          assert.ok(first && first.kind === 'win', 'the first load is win.loadURL');
          const html = decode(first.url);
          brandChecks(html);
          assert.ok(html.includes('Starting ' + B.name + '\u2026'), 'it is the splash');
          assert.strictEqual(h.nav(first.url).prevented, false, 'the splash is still an allowed navigation (the exact-string Set matches)');
          assert.strictEqual(h.nav(brand.errorUrl(core, 'x')).prevented, true, 'the error page is NOT a trusted navigation target');
          assert.strictEqual(h.nav('data:text/html,' + encodeURIComponent('<p>other</p>')).prevented, true, 'another data: page is refused');
        } finally { h.cleanup(); }
        // no registry in reach: the legacy splash
        const h2 = await loadMain({ root: scratchOff, home: (homes[1] = home('off')), port: gw.port });
        try {
          await h2.ready();
          const first = h2.rec.loads[0];
          assert.strictEqual(sha256(first.url), LEGACY_SPLASH_SHA, 'no registry: main.js loads the original splash');
          assert.strictEqual(h2.nav(first.url).prevented, false, 'and it is an allowed navigation');
        } finally { h2.cleanup(); }
        return 'registry splash loaded and trusted; legacy splash when the CLI is out of reach';
      } finally {
        await gw.close();
        for (const d of [scratchOn, scratchOff, ...homes]) fs.rmSync(d, { recursive: true, force: true });
      }
    });
  }
  brand.load(ctx.cli);
  return out;
}

// ---- mutation controls ---------------------------------------------------------------------------------------------------------
const MUTATIONS = (reg) => [
  { id: 'M1', file: 'main.js', expect: 'main-brand-colour', what: 'reintroduce the legacy amber in main.js',
    find: 'const BRAND = brand.load(CLI);', replace: "const BRAND = brand.load(CLI); const DOT = '" + AMBER + "';" },
  { id: 'M2', file: 'main.js', expect: 'main-brand-colour', what: 'write a registry accent colour in main.js',
    find: 'const BRAND = brand.load(CLI);', replace: "const BRAND = brand.load(CLI); const DOT = '" + reg.brand.colors.dark.accent + "';" },
  { id: 'M3', file: 'src/brand.js', expect: 'main-brand-colour', what: 'put the amber in src/brand.js outside the fallback block',
    find: 'const HEX6 =', replace: "const OLD = '" + AMBER + "'; const HEX6 =" },
  { id: 'M4', file: 'src/brand.js', expect: 'splash-page', what: 'drop the wordmark tail from the splash',
    find: '${esc(b.head)}<span>${esc(b.tail)}</span>', replace: '${esc(b.head)}' },
  { id: 'M5', file: 'src/brand.js', expect: 'splash-page', what: 'add the registry loveUrl (a remote https link) to the splash',
    find: '<div role="status">', replace: '<div role="status"><a href="${esc(core.registry().brand.loveUrl)}">x</a>' },
  { id: 'M6', file: 'src/brand.js', expect: 'splash-page', what: 'delete the prefers-color-scheme: light block',
    find: '@media (prefers-color-scheme: light){:root{${vars(PAGE.light, b.themes.light)};color-scheme:light}}\n', replace: '' },
  { id: 'M7', file: 'src/brand.js', expect: 'contrast', what: 'dark muted text #9a9aa4 -> #3a3a42',
    find: "muted: '#9a9aa4'", replace: "muted: '#3a3a42'" },
  { id: 'M8', file: 'src/brand.js', expect: 'contrast', what: 'light muted text #5b616e -> #c8c8d0',
    find: "muted: '#5b616e'", replace: "muted: '#c8c8d0'" },
  { id: 'M19', file: 'src/brand.js', expect: 'page-tokens', what: 'dark page background drifts from the token (#0a0a0c -> #0b0b0d)',
    find: "dark: { bg: '#0a0a0c'", replace: "dark: { bg: '#0b0b0d'" },
  { id: 'M20', file: 'src/brand.js', expect: 'page-tokens', what: 'light card drifts from the token (#ffffff -> #fafafa)',
    find: "card: '#ffffff'", replace: "card: '#fafafa'" },
  { id: 'M9', file: 'src/brand.js', expect: 'fallback-exact', what: 'stop validating the accent as #rrggbb',
    find: '!HEX6.test(c.accent)', replace: 'false' },
  { id: 'M10', file: 'src/brand.js', expect: 'fallback-exact', what: 'change the fallback splash wording',
    find: 'Starting Cheaper\u2026</div></body></html>', replace: 'Starting\u2026</div></body></html>' },
  { id: 'M11', file: 'src/brand.js', expect: 'error-page', what: 'stop escaping the error message in the registry page',
    find: '<div class="mut">${esc(msg)}</div>${extraHtml(extra)}<button onclick="location.href=\'cheaper-retry://retry\'">Retry</button></main>', replace: '<div class="mut">${msg}</div>${extraHtml(extra)}<button onclick="location.href=\'cheaper-retry://retry\'">Retry</button></main>' },
  { id: 'M12', file: 'src/analytics.js', expect: 'peekview-key', what: 'peekView derives key from the label again (drops the CLI key)',
    find: "key: cleanStr(h.key, 60) || cleanStr(String(h.label || ''), 60) || 'harness',", replace: "key: cleanStr(String(h.label || ''), 60) || 'harness'," },
  { id: 'M13', file: 'src/analytics.js', expect: 'labels-equal-registry', what: 'familyInfo ignores the registry for canonical provider keys',
    find: 'const p = core.providerByKey(k);', replace: 'const p = null;' },
  { id: 'M14', file: 'src/analytics.js', expect: 'labels-equal-registry', what: 'peekView prints the CLI label instead of the registry label',
    find: '      label: name.label,', replace: "      label: cleanStr(String(h.label || ''), 60) || 'Unknown'," },
  { id: 'M15', file: 'scripts/verify-bundle.js', expect: 'verify-bundle-coverage', what: "drop the assets/gateway subtree from verify-bundle.js",
    find: "['assets/gateway', 'bundled gateway'],", replace: '' },
  { id: 'M16', file: 'main.js', expect: 'window-loads-dashboard-only', what: 'plant a loadFile call in main.js',
    find: 'const BRAND = brand.load(CLI);', replace: "const BRAND = brand.load(CLI); const LOAD_LOCAL = () => win.loadFile('page.html');" },
  { id: 'M17', file: 'main.js', expect: 'main-wiring', runtime: true, what: 'main.js loads an inline splash instead of the registry one',
    find: 'const SPLASH_HTML = brand.splashUrl(BRAND);', replace: "const SPLASH_HTML = 'data:text/html,' + encodeURIComponent('<p>Starting</p>');" },
  { id: 'M18', file: 'main.js', expect: 'main-wiring', runtime: true, what: 'the trusted-pages Set no longer holds the splash',
    find: 'const trustedDataPages = new Set([SPLASH_HTML]);', replace: 'const trustedDataPages = new Set([]);' },
];

async function runMutations() {
  const reg = realBrand.current().registry();
  const list = MUTATIONS(reg);
  const lines = [];
  for (const m of list) {
    const scratch = scratchCopy(R, m.id, null);
    try {
      const target = path.join(scratch, m.file);
      const before = fs.readFileSync(target, 'utf8');
      const hits = before.split(m.find).length - 1;
      assert.strictEqual(hits, 1, m.id + ': the anchor must occur exactly once in ' + m.file + ' (found ' + hits + ')');
      const after = before.replace(m.find, () => m.replace);
      assert.notStrictEqual(after, before, m.id + ': the edit changed nothing');
      fs.writeFileSync(target, after);
      // grep for the effect: the replacement text is now in the file
      assert.ok(fs.readFileSync(target, 'utf8').includes(m.replace) || m.replace === '', m.id + ': the replacement did not land');
      const results = await runChecks({ root: scratch, cli: CLI, runtime: !!m.runtime });
      const named = results.find((r) => r.name === m.expect);
      assert.ok(named, m.id + ': the check ' + m.expect + ' did not run');
      assert.ok(!named.ok, m.id + ' (' + m.what + '): the check ' + m.expect + ' stayed GREEN');
      lines.push('  \u2713 ' + m.id + ' ' + m.what + '  ->  ' + m.expect + ' RED (' + named.detail + ')');
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
  // controls that are not an edit to the desktop
  // C1: the registry path missing exits non-zero naming the path
  const missing = path.join(os.tmpdir(), 'cheaper-no-such-cli-dir');
  const r = spawnSync(process.execPath, [__filename], { env: Object.assign({}, process.env, { CHEAPER_CLI_DIR: missing, CHEAPER_BRAND_NO_MUTATIONS: '1' }), encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0, 'C1: a missing registry must exit non-zero');
  assert.ok(r.stderr.includes(path.join(missing, 'assets', 'gateway', 'app', 'brand_registry.json')), 'C1: stderr names the registry path');
  lines.push('  \u2713 C1 registry path missing  ->  exit ' + r.status + ', stderr names ' + path.join(missing, 'assets', 'gateway', 'app', 'brand_registry.json'));
  // C2: a registry whose core was changed fails the coreSha256 check
  const cli2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cheaper-brand-cli-'));
  try {
    const app = path.join(cli2, 'assets', 'gateway', 'app'); fs.mkdirSync(app, { recursive: true });
    for (const f of ['brand_core.js', 'brand_registry.json']) fs.copyFileSync(path.join(CLI, 'assets', 'gateway', 'app', f), path.join(app, f));
    fs.appendFileSync(path.join(app, 'brand_core.js'), '\n// changed\n');
    const res = await runChecks({ root: R, cli: cli2, runtime: false });
    const bundle = res.find((x) => x.name === 'registry-bundle');
    assert.ok(bundle && !bundle.ok && /coreSha256/.test(bundle.detail), 'C2: a changed brand_core.js turns registry-bundle red (' + (bundle && bundle.detail) + ')');
    lines.push('  \u2713 C2 brand_core.js changed after the registry was generated  ->  registry-bundle RED (' + bundle.detail + ')');
  } finally { fs.rmSync(cli2, { recursive: true, force: true }); realBrand.load(CLI); }
  return lines;
}

// ---- run ------------------------------------------------------------------------------------------------------------------------
(async () => {
  console.log('\n  desktop brand checks (registry ' + REG_PATH + ')');
  const results = await runChecks({ root: R, cli: CLI, runtime: true });
  let bad = 0;
  for (const r of results) {
    if (r.ok) console.log('  \u2713 ' + r.name + (r.note ? '  (' + r.note + ')' : ''));
    else { bad++; console.log('  \u2717 ' + r.name + '\n      ' + r.detail); }
  }
  assert.ok(results.length >= 11, 'ran at least 11 checks, ran ' + results.length);
  if (bad) { console.log('\n  ' + bad + ' of ' + results.length + ' brand checks FAILED'); process.exit(1); }
  console.log('\n  all ' + results.length + ' brand checks passed');
  if (process.env.CHEAPER_BRAND_NO_MUTATIONS === '1') { console.log('  (mutation controls skipped by CHEAPER_BRAND_NO_MUTATIONS=1)\n'); process.exit(0); }
  console.log('\n  mutation controls: each edit to a scratch copy must turn its named check red');
  let lines;
  try { lines = await runMutations(); }
  catch (e) { console.log('  \u2717 ' + String((e && e.stack) || e).split('\n').slice(0, 4).join('\n      ')); console.log('\n  MUTATION CONTROL FAILED'); process.exit(1); }
  for (const l of lines) console.log(l);
  console.log('\n  all ' + lines.length + ' mutation controls turned their named check red\n');
  process.exit(0);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
