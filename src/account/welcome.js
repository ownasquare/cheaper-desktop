'use strict';
// The first-run screens, as generated `data:` pages (the same mechanism as the splash and error pages in main.js).
//
//   A  welcome : Skip for now (default focus), Create account, Log in
//   B  waiting : Reopen browser, Cancel, Skip for now
//   C  error   : Retry, Skip for now
//
// SKIP MUST NEVER DEAD-END (errata C1), so every choice has three routes that do not depend on one another:
//   1. a real <button> whose click calls the preload bridge member accountWelcome(choice) (one tiny inline script);
//   2. the same <button> carries formaction=cheaper-welcome://<choice>, so with no script a click is a form
//      submission that main.js sees as a navigation, and a <noscript> block lists the same actions as links;
//   3. main.js itself handles Enter and Escape and the watchdog (see index.js and main.js), with no page cooperation.
// The page has no network access of its own: the CSP allows only that one script by its sha256 hash, inline styles
// and form submission to the cheaper-welcome: scheme. No price, plan name, discount or upgrade wording appears.
// Every interpolated string is HTML-escaped.

const crypto = require('crypto');
const { messageFor } = require('./contract');

const SCHEME = 'cheaper-welcome:';
const CHOICES = Object.freeze(['skip', 'create', 'login', 'cancel', 'retry', 'reopen']);

// Light and dark are separate contracts. The values are the shared token file's (docs/brand/ui-tokens.json, a byte copy of
// cheaper-app docs/design/ui-tokens.json; spec 009 FR-005, contract C3): bg, text (fg), muted, card, accent, on-accent and
// focus (ring). `edge` is the role `muted`: the token `line` is a quiet divider (about 1.2:1), and a control that is told apart
// by its border alone needs 3:1. Text pairs are checked at 4.5:1 and the edge and focus colours at 3:1 per theme, and every value
// is compared with the token copy, by scripts/test-account-welcome.js, computed from the CSS this file emits.
const DARK = { bg: '#0a0a0c', fg: '#f2f2f5', muted: '#9a9aa4', card: '#141418', edge: '#9a9aa4', accent: '#34d399', onaccent: '#04130b', ring: '#f2f2f5' };
const LIGHT = { bg: '#f6f6f8', fg: '#18181b', muted: '#5b616e', card: '#ffffff', edge: '#5b616e', accent: '#047857', onaccent: '#ffffff', ring: '#18181b' };
const vars = (t) => `--bg:${t.bg};--fg:${t.fg};--muted:${t.muted};--card:${t.card};--edge:${t.edge};--accent:${t.accent};--onaccent:${t.onaccent};--ring:${t.ring}`;

// The info panel sits in the page flow (spec 009 FR-072, review K2): below the text and above the buttons, it pushes the buttons
// down instead of dropping over them, and it has no fixed height, only a ceiling (the token panel height, 14rem), so a line is
// never cut in the middle. `main{margin:auto}` centres the page and still lets a tall page scroll from its top.
const CSS = `:root{${vars(DARK)};color-scheme:dark light}
@media (prefers-color-scheme: light){:root{${vars(LIGHT)}}}
html,body{margin:0;min-height:100%;background:var(--bg);color:var(--fg);font:14px -apple-system,Segoe UI,Roboto,sans-serif}
body{display:flex;min-height:100vh;padding:16px;box-sizing:border-box}
main{width:min(460px,86vw);margin:auto}
h1{margin:0;font-size:20px;font-weight:650}
p{margin:8px 0 0;line-height:1.45}
.muted{color:var(--muted)}
.row{display:flex;gap:10px;margin-top:22px}
.btn{flex:1 1 0;min-width:0;height:42px;display:flex;align-items:center;justify-content:center;box-sizing:border-box;
border:1px solid var(--edge);background:var(--card);color:var(--fg);border-radius:9px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.btn:hover{border-color:var(--fg)}
.btn:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.btn[data-c=create]{order:1}.btn[data-c=login]{order:2}.btn[data-c=skip]{order:3}
.info{margin-top:12px}
.info summary{list-style:none;cursor:pointer;width:24px;height:24px;border:1px solid var(--edge);border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--fg);font-weight:700;font-size:13px}
.info summary::-webkit-details-marker{display:none}
.info summary:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.info[open] summary{background:var(--accent);border-color:var(--accent);color:var(--onaccent)}
.tip{margin-top:8px;max-height:14rem;overflow:auto;box-sizing:border-box;padding:10px 12px;
background:var(--card);color:var(--fg);border:1px solid var(--edge);border-radius:9px;line-height:1.45;font-size:13px}`;

// The whole script. It reacts to a click on a button that carries data-c; with the bridge present it asks main to act
// (and stops the form submission), without it the form submission to cheaper-welcome:// goes ahead as a navigation.
const SCRIPT = "(function(){document.addEventListener('click',function(e){var b=e.target&&e.target.closest&&e.target.closest('button[data-c]');"
  + "if(!b)return;var a=window.cheaper;if(a&&typeof a.accountWelcome==='function'){e.preventDefault();a.accountWelcome(b.getAttribute('data-c'));}});})();";
const SCRIPT_HASH = 'sha256-' + crypto.createHash('sha256').update(SCRIPT, 'utf8').digest('base64');
const CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src '${SCRIPT_HASH}'; form-action ${SCHEME}`;

const TIP = 'Cheaper works fully without an account. An account is free and optional. It lets you sign in on more than one computer '
  + 'and, if you turn it on, keep your savings history. It will also unlock paid features when they exist. Your prompts and responses '
  + 'never leave your computer, with or without an account. Skip now and you can create an account later from the Cheaper menu.';

const LABEL = { skip: 'Skip for now', create: 'Create account', login: 'Log in', cancel: 'Cancel', retry: 'Retry', reopen: 'Reopen browser' };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function buttons(choices) {
  return choices.map((c) => `<button type="submit" class="btn" data-c="${c}" formaction="${SCHEME}//${c}"${c === 'skip' ? ' autofocus' : ''}>${esc(LABEL[c])}</button>`).join('');
}
function noscriptLinks(choices) {
  return `<noscript><p class="muted">Scripts are off. These links do the same:</p><div class="row">${choices.map((c) => `<a class="btn" data-c="${c}" href="${SCHEME}//${c}">${esc(LABEL[c])}</a>`).join('')}</div></noscript>`;
}

function html({ title, lead, sub, choices, info }) {
  const infoHtml = info ? `<details class="info"><summary aria-label="About accounts"><span aria-hidden="true">i</span></summary><div class="tip" role="note" tabindex="0">${esc(TIP)}</div></details>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="dark light">
<meta http-equiv="Content-Security-Policy" content="${CSP}"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(lead)}</p>${sub ? `<p class="muted">${esc(sub)}</p>` : ''}${infoHtml}
<form method="get" action="${SCHEME}//skip"><div class="row">${buttons(choices)}</div></form>${noscriptLinks(choices)}
<script>${SCRIPT}</script></main></body></html>`;
}

const toUrl = (h) => 'data:text/html,' + encodeURIComponent(h);

// The finite set of pages for one base. `host` is the only dynamic text and is escaped.
const ERROR_KINDS = Object.freeze(['network', 'timeout', 'denied', 'expired', 'bad_response', 'invalid_grant', 'rate_limited', 'generic']);

function buildPages({ host } = {}) {
  const h = host ? String(host) : 'the account page';
  const welcome = toUrl(html({
    title: 'Welcome to Cheaper', lead: 'Cheaper works right now. No account needed.',
    sub: 'An optional free account keeps your savings history and will unlock paid features later.',
    choices: ['skip', 'create', 'login'], info: true,
  }));
  const waiting = toUrl(html({ title: 'Finish in your browser', lead: `We opened ${h}.`, sub: 'Come back here when you are done.', choices: ['skip', 'reopen', 'cancel'] }));
  const errors = {};
  for (const kind of ERROR_KINDS) {
    errors[kind] = toUrl(html({ title: 'Sign-in did not finish', lead: kind === 'generic' ? messageFor('generic') : messageFor(kind), sub: '', choices: ['skip', 'retry'] }));
  }
  const all = [welcome, waiting, ...Object.values(errors)];
  return { welcome, waiting, errors, all, errorFor: (code) => errors[ERROR_KINDS.includes(code) ? code : 'generic'] };
}

module.exports = { SCHEME, CHOICES, LABEL, DARK, LIGHT, CSS, SCRIPT, SCRIPT_HASH, CSP, TIP, ERROR_KINDS, esc, html, buildPages };
