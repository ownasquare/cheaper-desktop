# Desktop optional account (lane D)

Written 2026-12-21 by the lane D build thread. Status: in progress, updated with each landed trio. Nothing here was deployed, no real
account exists, no real email was sent, no real model was called, and the packaged account base is the empty string, so a shipped build shows
and does nothing account-related.

## What it does and why

Cheaper keeps working with no login. The optional account tracks the user's token-savings history (opt-in, counts only) and unlocks
paid features later. This lane is the desktop-app side: a once-only welcome screen with Skip as the default, a browser sign-in over PKCE
and a one-shot loopback listener, a device token held only in the OS keychain (Electron safeStorage), a passive tray row, the
dashboard Account bridge, and the phase 2 history sync client. The design is `account-design-final.md`; the errata
(`account-build-errata.md`) win where they differ. The contract is cheaper-web's `account-contract-v1.json`.

## Contract

`docs/account/account-contract-v1.json` is a byte-identical copy of cheaper-web `origin/dev` at 085ca8d. Its sha256 is pinned in
`scripts/test-account-contract.js` (the drift test): `85e959c877dea518c9b11b5ef0a6952cb6a6872192879fb86996887d00ae7b7f`. The earlier pin
(`66a78aa5...`, commit 985c3bd) is dead. `docs/**` is not packaged into the app, so the values the client needs at run time live in
`src/account/contract.js`, and the same test proves they equal the JSON (regexes, limits, error codes and statuses, routes, request keys,
history schema, bridge view keys).

Errata applied (A1): no billing field anywhere. The contract has no `plan`, `entitlements`, `tier` or price; the client requires only
the fields it uses and ignores extras; the bridge view never carries `tier`, `plan`, a token or a price. (A4): the device label is built by
the server; the client sends only the stored non-secret `device.id` and the `platform` enum.

## Files (this trio)

| File | Purpose |
| --- | --- |
| `docs/account/account-contract-v1.json` | the vendored contract, byte-identical |
| `src/account/contract.js` | run-time constants and the customer-safe sentence for every contract error code |
| `scripts/test-account-contract.js` | the drift test and the message table test (12 cases) |

## Base, kill switches and the state file (trio 2a)

`src/account/config.js`: `PACKAGED_BASE = ''` (S10). `resolveBase({env, isPackaged})` returns `https://account.cheaper.app` or an
`http://127.0.0.1:<port>` / `http://localhost:<port>` loopback origin and nothing else; every other string (userinfo, path, query,
fragment, another host or port, another case, a non-string) resolves to `''`. A packaged build ignores `CHEAPER_ACCOUNT_BASE`
entirely (errata A3). `CHEAPER_ACCOUNT=0` and the file `~/.cheaper/account/disabled` turn the layer off; `CHEAPER_NO_WELCOME=1`
bypasses only the first screen.

`src/account/state.js` keeps `~/.cheaper/account/state.json` (directory 0700, file 0600, temp file then rename). Shape: `v`, `welcome`
(`shownAt`, `outcome`), `account` (opaque `id`, non-secret `deviceId`), `sync` (consent, bound to the opaque account id). No email, no
token. `decideWelcome()` implements the table of design 7.3: the welcome is asked only when the file was absent, the directory was
writable, `shownAt` was written and the READ-BACK returned what was written; a present file, a corrupt or wrong-shape file, an unknown
version, any other read error, a failed write or a mismatching read-back all mean no welcome, and a corrupt file is never repaired
(S5: unknown is silent). `mutate()` creates an absent file already marked shown (an account made from the dashboard needs no welcome
afterwards) and refuses to touch a corrupt one. The first recorded outcome wins; signing in is always recorded.

Tests: `scripts/test-account-state.js` (24 cases, G1 for the state-file rows plus the config rules): absent/ask with write-then-read order,
second launch, every outcome, corrupt/truncated/empty/wrong-shape bodies (10 listed, never repaired), EACCES/EIO/EISDIR/EPERM reads,
EROFS/ENOSPC/EACCES writes with no temp file left, a plain file where the directory should be, a read-back mismatch, a really read-only
directory (skipped on win32 and as root), modes 0600/0700 (POSIX only, skipped on win32), atomic rename, no email or token in the file,
a corrupt file is never mutated, base resolution (packaged ignores the override, 20 hostile overrides are empty, 5 accepted shapes).

## The first-run screens (trio 2b)

`src/account/welcome.js` generates three `data:` pages: A (Skip for now, Create account, Log in), B (waiting: Skip for now, Reopen browser,
Cancel) and C (error: Skip for now, Retry), a finite set (`buildPages({host})`: welcome, waiting, 8 error kinds), so `main.js` can put every
exact string in `trustedDataPages`. Design points:

- **Skip never dead-ends (errata C1).** Each choice is a real `<button>` with three independent routes: (1) a one-line inline script calls the
  preload bridge `accountWelcome(choice)`; (2) the same button carries `formaction="cheaper-welcome://<choice>"`, so with no script (or no
  bridge) a click is a form submission that `main.js` sees as a main-frame navigation, and a `<noscript>` block lists the same actions as
  links; (3) `main.js` itself handles Enter and Escape in `before-input-event` plus the watchdog, with no page cooperation (index.js, below).
- **CSP.** `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-<hash of the one script>'; form-action cheaper-welcome:`. The
  page has no network access of its own. The test recomputes the hash from the emitted script bytes.
- **Layout.** Three equal buttons (one `.btn` rule, flex 1 1 0, 42 px; only `order` differs per button), Skip first in the DOM and the only
  `autofocus`, visually last. Keyboard order is Skip, Create, Log in.
- **Consistency.** Splash and error tokens (bg, text, accent, card) with a light variant under `prefers-color-scheme`; the border and muted
  colours were chosen so every text pair is at least 4.5:1 and borders and the focus ring at least 3:1 per theme (computed from the CSS by the
  test, no opacity or alpha anywhere, no motion, so reduced motion is trivially respected).
- **Copy.** Design 7.4 and 13.3 verbatim, including "free" and "paid features", which design-final states as final copy. The banned list is
  price, plan names, discount, subscription and upgrade wording; `paid` and `free` are not on it. Flagged in the report in case the owner
  prefers to drop them.
- **Escaping (C6).** Every interpolated string goes through `esc()`; the only dynamic text is the base host on screen B, and a hostile host is
  tested. `errorPageHtml` in main.js is not extended with account text.

Tests: `scripts/test-account-welcome.js` (16 cases): finite page set, exactly one script allowed by hash (hash recomputed; can fail), button
order and focus, equal sizing, B and C keep Skip, noscript links only, the click relay run in a `vm` with and without the bridge, contrast per
theme (7 pairs x 2 themes) with a failing control, no opacity or motion, CSS-only info panel, no price or plan wording and no password field,
hostile host escaped, and only screen B depends on the host.

## Tests

`node scripts/test-account-contract.js` (plain node, no Electron): pin, pin can fail, non-empty companion, no billing key, regexes and
limits, error table both directions, routes and keys, history schema, bridge keys, every contract error code has a short customer-safe
sentence of the desktop's own (the server's text is never shown), client-side outcomes, no password-like wording in the module.
Ran green through heavy-run on 2026-12-21 (12 of 12). Mutation results are listed in the final section when the mutation driver lands.

## What is not verified

Everything hosted. Real-window behaviour (see the manual checks list in the final doc revision). Mutation results for this file: pending.
