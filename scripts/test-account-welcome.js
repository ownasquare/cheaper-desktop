#!/usr/bin/env node
'use strict';
// The first-run pages (src/account/welcome.js), inspected as the bytes main.js will load: one script allowed by hash,
// three equal buttons with Skip first and focused, light and dark contrast computed from the emitted CSS (4.5:1 text,
// 3:1 borders and focus ring), no dimmed text, a CSS-only info panel, no price or plan wording, every string escaped.

const vm = require('vm');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const W = require(path.resolve(__dirname, '..', 'src', 'account', 'welcome.js'));

const results = [];
function test(name, fn) {
  try { fn(); results.push(true); console.log('  \u2713 ' + name); }
  catch (e) { results.push(false); console.log('  \u2717 ' + name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
const decode = (u) => { assert.ok(u.startsWith('data:text/html,'), 'a data:text/html page'); return decodeURIComponent(u.slice('data:text/html,'.length)); };
const P = W.buildPages({ host: 'account.cheaper.app' });
const A = decode(P.welcome), B = decode(P.waiting), C = decode(P.errors.network);
const pages = { A, B, C };

// WCAG relative luminance and contrast ratio
const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const themeOf = (css, block) => Object.fromEntries([...block.matchAll(/--([a-z]+):(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
function themes(html) {
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const dark = /:root\{([^}]*)\}/.exec(css)[1];
  const light = /prefers-color-scheme: light\)\{:root\{([^}]*)\}/.exec(css)[1];
  return { css, dark: themeOf(css, dark), light: themeOf(css, light) };
}

console.log('\n  welcome pages (src/account/welcome.js)');

test('the page set is finite, distinct, and every entry is a data: page', () => {
  assert.strictEqual(P.all.length, 2 + W.ERROR_KINDS.length);
  assert.strictEqual(new Set(P.all).size, P.all.length);
  P.all.forEach((u) => decode(u));
  assert.strictEqual(P.errorFor('unknown-code'), P.errors.generic);
  assert.strictEqual(P.errorFor('timeout'), P.errors.timeout);
});
test('exactly one inline script, no src, no network or dynamic code, and the CSP allows only that script by hash', () => {
  for (const [n, h] of Object.entries(pages)) {
    assert.strictEqual((h.match(/<script/g) || []).length, 1, n + ': one script');
    assert.ok(!/<script[^>]*\bsrc\b/i.test(h), n + ': no external script');
    const body = /<script>([\s\S]*?)<\/script>/.exec(h)[1];
    assert.strictEqual(body, W.SCRIPT);
    assert.ok(!/fetch|XMLHttpRequest|WebSocket|eval|Function\(|import\(|document\.write|innerHTML|location|\.src\b/.test(body), n + ': script is only a click relay');
    const csp = /Content-Security-Policy" content="([^"]*)"/.exec(h)[1];
    assert.ok(csp.includes("default-src 'none'") && csp.includes("script-src '" + W.SCRIPT_HASH + "'") && csp.includes('form-action cheaper-welcome:'), csp);
    assert.ok(!/unsafe-eval|script-src[^;]*unsafe-inline|https?:/.test(csp), 'no wide script source');
    assert.strictEqual('sha256-' + crypto.createHash('sha256').update(body, 'utf8').digest('base64'), W.SCRIPT_HASH, 'hash matches the script bytes');
  }
});
test('the hash check can fail: one changed character gives a different hash', () => {
  const other = 'sha256-' + crypto.createHash('sha256').update(W.SCRIPT + ' ', 'utf8').digest('base64');
  assert.notStrictEqual(other, W.SCRIPT_HASH);
});
test('screen A: three real buttons, Skip first in the DOM and the only autofocus, all one class', () => {
  const btns = [...A.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)];
  assert.strictEqual(btns.length, 3);
  assert.deepStrictEqual(btns.map((m) => /data-c="(\w+)"/.exec(m[1])[1]), ['skip', 'create', 'login']);
  assert.deepStrictEqual(btns.map((m) => m[2]), ['Skip for now', 'Create account', 'Log in']);
  assert.strictEqual((A.match(/\bautofocus\b/g) || []).length, 1);
  assert.ok(/autofocus/.test(btns[0][1]), 'Skip has default focus');
  btns.forEach((m) => assert.ok(/class="btn"/.test(m[1]) && /type="submit"/.test(m[1])));
  btns.forEach((m) => assert.ok(new RegExp('formaction="cheaper-welcome://' + /data-c="(\w+)"/.exec(m[1])[1] + '"').test(m[1]), 'no-script route'));
});
test('the three buttons are equal size: one sizing rule, no per-button size or space override', () => {
  const { css } = themes(A);
  const sizing = css.match(/[^{}]*\.btn[^{}]*\{[^}]*\}/g);
  assert.ok(sizing.length >= 4, 'non-empty companion: the .btn rules were found');
  for (const rule of sizing.filter((r) => /data-c/.test(r))) assert.ok(!/(width|height|padding|margin|flex|font|border)/.test(rule.replace(/^[^{]*/, '')), 'only ordering on a single button: ' + rule);
  assert.ok(/\.btn\{flex:1 1 0;min-width:0;height:42px/.test(css));
  assert.ok(/\.btn\[data-c=skip\]\{order:3\}/.test(css), 'visual order Create, Log in, Skip while the DOM and Tab order stay Skip first');
});
test('screens B and C keep Skip enabled, first and focused', () => {
  const b = [...B.matchAll(/<button\b[^>]*data-c="(\w+)"[^>]*>/g)].map((m) => m[1]);
  const c = [...C.matchAll(/<button\b[^>]*data-c="(\w+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepStrictEqual(b, ['skip', 'reopen', 'cancel']);
  assert.deepStrictEqual(c, ['skip', 'retry']);
  for (const h of [B, C]) { assert.strictEqual((h.match(/\bautofocus\b/g) || []).length, 1); assert.ok(!/\bdisabled\b/.test(h)); }
});
test('the same actions exist as cheaper-welcome:// links inside <noscript> only', () => {
  const ns = /<noscript>([\s\S]*?)<\/noscript>/.exec(A)[1];
  assert.deepStrictEqual([...ns.matchAll(/href="cheaper-welcome:\/\/(\w+)"/g)].map((m) => m[1]), ['skip', 'create', 'login']);
  assert.ok(!/<a\b/.test(A.replace(/<noscript>[\s\S]*?<\/noscript>/, '')), 'no link outside noscript');
});
test('the click relay: with the bridge it blocks the submission and calls accountWelcome; without it, nothing is blocked', () => {
  const run = (bridge, target) => {
    let handler = null; const log = { prevented: 0, calls: [] };
    const window = bridge ? { cheaper: { accountWelcome: (c) => log.calls.push(c) } } : {};
    const document = { addEventListener: (t, fn) => { if (t === 'click') handler = fn; } };
    vm.runInNewContext(W.SCRIPT, { window, document });
    assert.ok(handler, 'a click listener was registered');
    handler({ target, preventDefault: () => { log.prevented++; } });
    return log;
  };
  const btn = { closest: (sel) => (sel === 'button[data-c]' ? { getAttribute: () => 'skip' } : null) };
  const other = { closest: () => null };
  assert.deepStrictEqual(run(true, btn), { prevented: 1, calls: ['skip'] });
  assert.deepStrictEqual(run(false, btn), { prevented: 0, calls: [] }, 'form navigation to cheaper-welcome://skip proceeds');
  assert.deepStrictEqual(run(true, other), { prevented: 0, calls: [] });
  assert.deepStrictEqual(run(true, {}), { prevented: 0, calls: [] });
});
test('light and dark are separate contracts: text at 4.5:1 and borders and focus ring at 3:1, computed per theme from the CSS', () => {
  const t = themes(A);
  for (const name of ['dark', 'light']) {
    const c = t[name];
    assert.deepStrictEqual(Object.keys(c).sort(), ['accent', 'bg', 'card', 'fg', 'line', 'muted'], name + ' tokens found');
    for (const [a, b, min] of [['fg', 'bg', 4.5], ['muted', 'bg', 4.5], ['fg', 'card', 4.5], ['muted', 'card', 4.5], ['line', 'bg', 3], ['accent', 'bg', 3], ['line', 'card', 3]]) {
      const r = ratio(c[a], c[b]);
      assert.ok(r >= min, `${name}: ${a} on ${b} is ${r.toFixed(2)}:1, needs ${min}`);
    }
  }
  assert.notDeepStrictEqual(t.dark, t.light);
  assert.ok(/color-scheme" content="dark light"/.test(A));
});
test('the contrast check can fail: a muted colour too close to the background is caught', () => {
  assert.ok(ratio('#55555f', '#0b0b0d') < 4.5);
  assert.ok(ratio('#ececf0', '#0b0b0d') > 14);
});
test('no text is dimmed with opacity, and there is no motion to reduce', () => {
  for (const h of Object.values(pages)) {
    const { css } = themes(h);
    assert.ok(css.length > 800, 'read the real css');
    assert.ok(!/opacity/i.test(css) && !/rgba?\(|hsla\(|#[0-9a-fA-F]{8}\b/.test(css), 'no opacity or alpha colour');
    assert.ok(!/animation|transition|@keyframes/.test(css));
  }
});
test('long text sits behind a CSS-only info control with a fixed-height scrolling panel', () => {
  assert.ok(/<details class="info"><summary aria-label="About accounts">/.test(A));
  assert.ok(A.includes(W.esc(W.TIP)));
  const { css } = themes(A);
  assert.ok(/\.tip\{[^}]*height:7\.5em;overflow:auto/.test(css));
  assert.ok(!/<details/.test(B) && !/<details/.test(C));
  assert.ok(/never leave your computer/.test(W.TIP));
});
test('no price, plan name, discount, subscription or upgrade wording on any screen, and no password field', () => {
  for (const h of Object.values(pages)) {
    const text = h.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<script>[\s\S]*?<\/script>/, '').replace(/<[^>]+>/g, ' ');
    assert.ok(text.length > 80, 'non-empty companion');
    assert.ok(!/\$|\d\s*\/\s*mo|\bprice|pricing|\bplan\b|saver|\bpro\b|\bteam\b|discount|upgrade|subscri|billing|checkout|\btier\b|free trial|\bcoupon/i.test(text), text);
    assert.ok(!/passw|type="password"|<input/i.test(h));
  }
  assert.ok(/\bplan\b|upgrade/i.test('Upgrade your plan'), 'positive control: the pattern matches');
});
test('every interpolated string is escaped: a hostile host cannot inject markup or script', () => {
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const hp = W.buildPages({ host: evil });
  const out = decode(hp.waiting);
  assert.ok(!out.includes('<img'), 'raw tag leaked');
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;'), 'escaped form present');
  assert.strictEqual((out.match(/<script/g) || []).length, 1);
  assert.strictEqual(W.esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});
test('the host in screen B is the only dynamic text: screens A and C do not change with the host', () => {
  const other = W.buildPages({ host: 'localhost:9' });
  assert.strictEqual(other.welcome, P.welcome);
  assert.deepStrictEqual(other.errors, P.errors);
  assert.notStrictEqual(other.waiting, P.waiting);
});
test('error screens use the desktop\'s own sentences and never an unknown server string', () => {
  assert.ok(decode(P.errors.timeout).includes('The account service did not answer in time.'));
  assert.ok(decode(P.errors.generic).includes('Sign-in did not complete.'));
  assert.ok(decode(P.errors.network).includes('We could not reach the account service.'));
});

console.log('\n  ' + (results.every(Boolean) ? 'all ' + results.length + ' account welcome tests passed' : results.filter((x) => !x).length + ' FAILED of ' + results.length));
process.exit(results.every(Boolean) ? 0 : 1);
