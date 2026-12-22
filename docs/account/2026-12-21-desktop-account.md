# Desktop optional account (lane D)

Written 2026-12-21 by the lane D build thread. Status: built and landed on `origin/dev` (see the commit list at the end); the packaged account base is
the empty string, so a shipped build shows and does nothing account-related until the owner fills it after the account service is deployed and read back.
Nothing here was deployed, no real account exists, no real email was sent, no real model was called, no hosted system was contacted.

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

## Files

| File | Purpose |
| --- | --- |
| `docs/account/account-contract-v1.json` | the vendored contract, byte-identical |
| `src/account/contract.js` | run-time constants and the customer-safe sentence for every contract error code |
| `src/account/{config,state,welcome,pkce,loopback,client,vault,flow,sync,index}.js` | base and kill switches, first-run state, the pages, PKCE, the loopback listener, the native client, the vault, one sign-in, history sync, the controller |
| `main.js`, `preload.js`, `package.json`, `.github/workflows/release.yml` | the seam (marked `ACCOUNT-BEGIN`/`ACCOUNT-END` where it can be removed), four bridge members, the test chain, an `npm test` step before any build |
| `scripts/test-account-{contract,state,welcome,signin,vault,skip,removal,flow,sync}.js` | the tests (below) |
| `scripts/lib/{fake-account-server,main-harness,net-spy,fake-safe-storage}.js` | the strict fake account service and fake browser, the recording electron harness, the zero-network spy, a real-AES safeStorage stand-in |
| `scripts/mutate-account.js`, `scripts/smoke-welcome-window.js` | the red-green-red driver (`npm run mutate:account`) and the real-window smoke (`npm run smoke:welcome`, needs Electron) |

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

## PKCE and the loopback listener (trio 3a)

`src/account/pkce.js`: a 32-byte verifier and an independent 32-byte `state` (43 base64url characters each, the contract shapes), the S256
challenge, a constant-time compare. The verifier lives only in the main process's memory for one sign-in and is sent once, in the body
of the token exchange; it is never persisted, logged, put in a URL or in an IPC payload.

`src/account/loopback.js`: the one-shot listener of RFC 8252. It binds `127.0.0.1` on an OS-chosen port only while a sign-in is pending
and accepts only `GET /callback` whose query is exactly `{code, state}` or `{error=access_denied, state}`, with the Host header the
listener itself owns (so a page on another origin cannot reach it by DNS rebinding), the right `state` (constant time) and a code of the
contract shape. The first valid callback wins and is answered with a static page (no script, `Referrer-Policy: no-referrer`,
`Cache-Control: no-store`); the listener then closes. Every other request gets an empty 404 and the listener stays open, so a stranger on
the machine cannot end the sign-in by knocking; a late callback after cancel, success or the 10-minute timeout meets a closed socket. The
module has no `console` call and never stores or throws the URL.

Tests: `scripts/test-account-signin.js` (12 cases so far; later sections add the client and the whole flow): the RFC 7636 appendix B known
answer (and a one-character variant that must not match), shapes, a fixed-rng known answer, 22 refused request shapes with the listener
staying open, first-valid-wins with a twin refused or reset, denied handling, timeout via injected timers (ten minutes), idempotent cancel,
no console in the modules and a silent full run (a positive control proves the pattern can match).

## The client and the fake account service (trio 3b)

`src/account/client.js` talks to the native routes only (`/api/v1/token`, `/me`, `/revoke`, `/history/days`, `/history`, `/health`): JSON, bearer
in the Authorization header, never a cookie, an Origin header or a secret in a URL, an 8-second total deadline, redirects never followed,
responses capped at 1 MiB, content type required. It validates ONLY the fields it uses (account id, email, verified flag, device id,
token shape; history counts) and returns a normalized object that contains nothing else, so a `plan`, `entitlements`, `tier` or price in a
response can never reach the bridge (errata A1). A failure is `{ok:false, code}` with a contract code or `network` / `timeout` /
`bad_response`; the server's own sentence is never read; people see `contract.messageFor(code)`. A token that is not of the device-token shape
never leaves the machine. The token request carries exactly the contract keys with `device` limited to the stored non-secret `id` and the
`platform` enum, so the server builds the label (errata A4); the client refuses a code, verifier or redirect that does not match the contract
shapes before sending anything.

`scripts/lib/fake-account-server.js` is the contract's strict side for tests: PKCE S256 checked, the one-time code spent by ANY exchange
attempt, the loopback redirect rule, any Origin refused on native routes (apex, www, null, loopback, the account origin itself), no CORS
header on any response (recorded per hit), exact token request keys, a re-presented device id reused when it belongs to the same account
(even if revoked) and replaced by a new device when it does not, and a closed history schema (forbidden key fragments, bad numbers, more
than 100 days, unverified email; summed per basis across devices, replaced per device and day). It also provides the fake browser that
performs the authorize GET and POST and the loopback callback, a blackhole listener, and `tamper` hooks (mutate, raw response, hang, rate limit,
clock skew).

Tests (`scripts/test-account-signin.js`, now 31 cases): a whole sign-in end to end, exact request keys and no label, device reuse and
no-inheritance across accounts, the code burned by a wrong verifier, wrong redirect and expired code, local refusal of malformed inputs,
deny, Origin matrix and CORS and cookie absence, `/me` and idempotent `/revoke`, malformed tokens never sent, extras dropped (plan,
entitlements, tier, price, nested), 11 malformed-field variants, all 22 contract error codes, 11 malformed answers (redirect not followed,
1.2 MB body), timeout versus network, rate limiting with retry-after, history counts-only with replace and cross-device sums, 11 refused
payloads plus unverified plus a mixed accept/reject, and sign-out then sign-in then sync leaving totals unchanged (with the negative control
that without the stored device id the totals double).

## The vault (trio 3c)

`src/account/vault.js` keeps the device token (and the email, which only the ciphertext holds) in `~/.cheaper/account/session.enc`, mode 0600,
as Electron `safeStorage` ciphertext, main process only. If safeStorage is missing, unavailable, throws, or on Linux selected the plain-text
`basic_text` backend (or has not yet chosen a backend, `unknown`), the session is kept in MEMORY ONLY and `persisted()` is false, which makes the
bridge say `persisted:false` so the dashboard prints its keychain notice; a plaintext file is never written, and a stale ciphertext file is removed
when a memory-only session replaces it. A symlink where the file should be is never written through; writes go to a temp file then rename; a
tampered, truncated or wrong-shape file reads as signed out and is deleted. The token is never returned through the bridge.

Tests: `scripts/test-account-vault.js` (12 cases) with a fake safeStorage that does real AES-256-GCM, so "no token or email in the clear" is a
statement about real ciphertext: the file is scanned for the token, the email (whole and local part), the account id, the device id and `chd_`
in clear, base64 and hex, with a positive control; round trip through a fresh vault object; modes (POSIX only, skipped and logged on win32);
six memory-only variants; stale-file removal; four corruption variants plus valid ciphertext of the wrong shape; refused wrong-shape save; idempotent
clear; a failing rename; a symlink (POSIX only); no console and no `dash.token` in the module. What this does NOT prove: real `safeStorage` on macOS,
Windows or Linux (unverified, manual check in the final section).

## The controller and the seam in main.js (trio 4)

`src/account/flow.js` is one browser sign-in, single-flight (errata C3): `start` binds the loopback listener, opens `<base>/authorize?...` (with
`screen_hint` and the `platform` enum) in the system browser, and a second `start` while one is pending reuses the same listener and re-opens the
browser at most once every 5 seconds; `cancel` closes the listener; the PKCE verifier lives in its closure only. `src/account/index.js` composes
config, state, vault, client, flow and the welcome pages into what main.js uses: `beginWelcome(reason)`, `navigate`, `input`, `loadFailed`,
`interrupt`, `windowClosed`, `bridge` (`act`, `sub`, `upgrade`), `trayItems`, `start`, `shutdown`, `accountView`.

What changed in the shared files (kept small, every account reference null-safe, the guarded require between `ACCOUNT-BEGIN`/`ACCOUNT-END`):
- `main.js`: `let accountView; let account = null;` and the guarded require; `showWindow(reason = 'silent')` (only `whenReady` can pass `'normal'`, through
  `launchReason`, which `open-url`, `second-instance` and a cold-start argv link set to `'deeplink'`); every call site passes a reason and the two direct
  references (`tray.on('click', ...)` and the menu item) are wrapped so Electron's first argument is never taken as one; the welcome branch at the seam
  (the skip path is the unchanged `win.loadURL(SPLASH_HTML); loadDashboard();`, and `startGateway()` still runs before `showWindow()`);
  `will-navigate` delegates `cheaper-welcome://` in one line; `before-input-event` and `did-fail-load` for the welcome; `trustedDataPages` gains the account
  pages by exact string; the tray gains one passive row only when the layer is active; `account:act|sub|upgrade|welcome` IPC handlers with sender checks
  (main window's own webContents, main frame, and a page under `http://localhost:<PORT>/` for the dashboard calls or the exact current welcome page for
  `account:welcome`; anything else gets the inert answer); `isPaidTier()` is now a positive match (`accountView().paid === true`, default false, errata A2);
  `gatewayGetJson` takes an optional timeout (sync will use a longer one). The existing `cheaper:token` and `open:external` handlers have NO sender check
  (they were not touched): flagged as a follow-up in the final section.
- `preload.js`: four bridge members between the markers: `account`, `subscription`, `upgrade`, `accountWelcome`.
- `.github/workflows/release.yml`: an `npm test` step before any build (the workflow ran no tests before).
- `scripts/check-deeplink.js`: the existing pins still match (the `will-navigate` pin has 400 characters of room and the new branch is one line); new checks
  (39 in all): `showWindow` reason rule, null-safe delegation, account pages in `trustedDataPages`, every welcome page carries exactly one inline script
  allowed by its hash (this replaces the earlier brief's "no `<script`" check: errata C1 requires the click relay). The `DEEP_LINK_TABS` pin is untouched.
- `scripts/test-main-analytics.js`: the electron stub gained `safeStorage`, `session`, `Tray.setTitle`, `app.getPath`, `app.getVersion`; the "no account layer"
  assertion became the seam table: 12 view shapes plus a throwing view are all locked, `{paid:true}` unlocks (positive control), and the real account views
  (disabled, signed out, skipped, signed in) never carry a billing field and stay locked. With `src/account/` absent the file stubs nothing and the original
  case (`accountView` undefined) runs, which the removal test relies on.

How "Skip never dead-ends" is built (errata C1): the welcome is shown only after the first-run state was written and read back. Every choice has three
independent routes (bridge call, form navigation to `cheaper-welcome://<choice>`, noscript links) and `main.js` handles Escape, and Enter when the page cannot
act on it (after 350 ms it probes the page: nothing focused or no answer within 300 ms means skip; a focused button or the info summary is left to the page),
with no page cooperation. Every one of these resolves the welcome as skipped and runs the same two calls: a rejected `loadURL` (ERR_ABORTED from a superseded
navigation excepted), a main-frame `did-fail-load` (code -3 and sub-frames excepted), a deep link, a second instance, a tray click, the tray's Open Cheaper, an
exception in the welcome code, a 20-minute watchdog. Closing the window records `closed`. `cheaper-welcome://` and `account:welcome` do nothing unless the
welcome is the current page, from the main frame of the main window.

Tests: `scripts/test-account-skip.js` (34 cases, real main.js under `scripts/lib/main-harness.js`, a real local gateway stand-in and the fake account service):
dormant variants (empty base, CHEAPER_ACCOUNT=0, the `disabled` file, packaged build, hostile base) produce the two plain loads with the gateway started first
and create nothing under `~/.cheaper/account`; first-launch, open-url-before-ready, cold-start link, NO_WELCOME, corrupt/wrong-version/unusable state;
11 ways out of the welcome; sender, sub-frame, exact-page and dashboard-origin attacks; the bridge view equals the contract's `bridge_view`; the navigation
allowlist (every account page allowed, an unlisted `data:` URL, lookalike hosts and `cheaper://` refused); the C2 static scan (with a positive control);
the G2 host-allowlist spy (skip, restart, idle, quit: only the gateway port, no armed timer, no `openExternal`, no electron `net`) and a control that proves
the spy can fail; G7 (account host blackholed, keychain unavailable, home unusable). `scripts/test-account-removal.js` (13 cases): a scratch copy without
`src/account/`, the preload lines and the guarded require passes every pre-existing script, and so does a copy with only the folder deleted; the load calls,
spawn-before-window order, `show` events, IPC handlers and tray menu are identical to the real tree (dormant) in 7 scenarios; the skip path ends in the same
two calls; a copy with one unguarded reference throws (negative control); preload exposes exactly four extra members.

## The sign-in flows through the real main.js (trio 5)

`scripts/test-account-flow.js` (10 cases) drives Create and Log in end to end: the welcome (or the dashboard's Sign in) opens the authorize URL
(exactly the contract's query keys, S256, `screen_hint`, the `platform` enum), a fake browser performs the authorize GET and POST and the
loopback callback, the app exchanges the code, stores the session in the vault, records the account id and the non-secret device id in
`state.json`, and finishes with the same splash and dashboard calls. Also: Cancel closes the listener and returns to the welcome; Deny shows the
"cancelled in the browser" screen and Retry repeats the same intent; a rate-limited exchange shows its own screen; sign-out revokes best effort and clears
within the 3-second budget even if the service never answers; a signed-in launch makes exactly one request, `GET /api/v1/me`, and arms no timer (this is
the positive control that proves the host-allowlist spy can fail); a 401 at launch clears the session silently with no dialog; an unreachable service
at launch changes nothing; signing in as a different account clears consent and deletes the cursor, the same account keeps its device and starts with
sync off.

G8 (no secret on disk, in IPC, in a log or in a gateway request): after a real sign-in every file under `~/.cheaper` is scanned for the device token, the
PKCE verifier, the code and the email, in clear, base64 and hex (with a positive control); `dash.token` is byte-identical; every bridge return value is
checked for the token, verifier, code, `state` and `chd_`; the gateway stand-in never saw an account token; no authorize URL carries the verifier or the
token; console output is captured for the whole flow and contains none of them.

A bug the first run found: `Retry` used the flow's current intent, which is empty once a flow has ended, so a Retry after Create became a Log in. The
controller now remembers the last chosen intent.

## History sync, phase 2, COUNTS ONLY (trio 6)

`src/account/sync.js` reads the local gateway's `GET /api/v1/reports/trend?bucket=day` through a `gatewayGet(route)` closure that `main.js` injects (30 s,
the token as a header); no file under `src/account/` touches `dash.token` (a test greps for it, with `main.js` as the positive control). It uploads, for each
calendar day and each basis, three counts: `calls`, `tokens`, `unpriced_calls`. The contract's day row is `(day, scope, scope_key, basis, calls, tokens,
unpriced_calls)`: one row per day and basis, so `measured` and `estimated` are never combined and a basis that drops to zero is sent as zeros (replace-the-day).
It does not send `events`, `dollars_suppressed`, money, a timezone, a timestamp below a day, or any id.

Classification of the gateway's accumulator keys (`store._mk_acc`, checked against the real source when it is present next to this checkout):
`calls` and `tokens` are counts and are sent; `credited` and `offset` are counts of rows with a positive or negative saving, derived from money and not in the
contract, so not sent; `saved`, `spent`, `baseline`, `gross`, `extra` are money (`reporting._DOLLAR_FIELDS`) and are never read. `calls` is rows PRICED and
`events.<basis>` is rows SEEN, so `unpriced_calls` per basis is `events - calls`; the gateway's day-level `unpriced_calls` must equal the sum over the two
bases or that day is not uploaded. Not uploaded either: the trailing `undated` point, a day outside 2020-01-01 to tomorrow, a duplicate bucket, any point whose
counts are not non-negative integers; and NOTHING is uploaded (and the cursor does not move) when the response says `gateway.truncated` is not exactly false, or
`catalog.digest` is missing, `sha256:unavailable` or not of the Worker's shape, or `catalog.as_of` is not a calendar day (the Worker requires all of them).

Matches the real Worker (`workers/account/src/history.mjs`, read 2026-12-21): the limit of 100 is on ROWS, so a request carries at most 50 days; the client version
must be semver; structure faults (unknown or forbidden key, bad envelope, unparseable day, duplicate day and basis, over 100 rows, bad JSON) are a 422
`schema_rejected` that stores nothing, while out-of-range values on a well-formed row go in `rejected` and the good rows are accepted. The fake account service
mirrors exactly that split.

Consent (design 11.1, 11.4): off after every sign-in and sign-out. The tray's "Savings sync: off. Turn on..." checks `/me`; an unverified email gets a dialog offering
the account page and nothing is sent; otherwise a native dialog shows the LITERAL payload for the most recent days (`Not now` is the default) and `Turn on`
records `{enabled, accountId, consentedAt, consentVersion, sinceDay: today}` in `state.json`. It syncs forward only; "Upload earlier days..." shows the day range and
count and needs its own confirmation. Consent is bound to the opaque account id; a different account clears consent and deletes the cursor. Schedule: the first cycle 60 s
after consent or launch, then every 6 hours; timers are unref'd, nothing is armed while sync is off. 401 clears the session silently and stops; 429 waits the larger of
a minute and `Retry-After`; a network or 5xx answer waits for the next regular cycle. The cursor `~/.cheaper/account/sync-state.json` (0600) holds per-day hashes and the
last result only; today is re-sent whenever its counts change.

Tests: `scripts/test-account-sync.js` (26 cases): known-answer rows; sentinels in every money field never reach the payload; the key classification checked against the
fixture and the real gateway source; 14 bad points dropped and counted; 12 trend responses that upload nothing; 19 closed-schema violations refused before any send;
no consent no request; the literal-payload dialog; forward-only first cycle; unchanged days not re-sent, today re-sent, lower totals replace, a vanished day is kept;
401, 429 and bad-answer scheduling; 120 days in three requests of at most 100 rows; another account's consent; Turn off; earlier days; sign-out, sign-in, sync leaves
the server totals unchanged (with the doubling negative control); tray rows; and four cases through the real `main.js` (tray, dialog, header token, restart, sign-out).

## Tests and results

All plain node (stubbed electron, a local gateway stand-in, a strict fake account service on loopback); run through heavy-run on a remote host at the merged tip
of `origin/dev` on 2026-12-21: `test-account-contract` 12, `-state` 24, `-welcome` 16, `-signin` 31, `-vault` 12, `-skip` 34, `-removal` 13, `-flow` 10, `-sync` 27 (all
passed), plus the pre-existing `check-deeplink` (39 checks), `check-workflows`, `test-features`, `test-main-analytics` (8), `test-gateway-deps` and `test-gateway-log` from other lanes, all green.
`test-analytics` passes (86 tests) when `CHEAPER_CLI_DIR` points at the cheaper-app `cli` folder (run on this Mac). On a remote heavy-run host (no `node_modules/cheaper`) it exits 2 after the brand-registry lane's
merge (`src/analytics.js` now requires `src/brand.js`, which reads `brand_core.js` from the cheaper-app CLI): "the brand registry cannot be read ... link node_modules/cheaper or set CHEAPER_CLI_DIR". That is not caused by
the account layer: `test-account-removal` runs it in the real tree and in both removal copies and they fail identically (same status, same first line), and the removal test now compares every pre-existing script with
its own control instead of assuming green. **The control is an unmodified copy built by the same `copyTree` as the two removal copies, never the real tree** (a review point: after `npm install` the real tree has
`node_modules/cheaper`, which the splash and `test-analytics` read through the brand registry, while the copies skip `node_modules`; comparing the real tree with the copies would have gone red on every release runner for a reason
that is not the account layer). All three trees share one layout, and `CHEAPER_CLI_DIR` is passed to the spawned scripts when the real tree resolves a CLI folder, so `test-analytics` is covered where the CLI exists. The skip test
likewise compares the splash with the one `main.js` builds (`brand.splashUrl(brand.load(brand.cliDir(...)))`) instead of a literal.

The exact `npm test` list at the tip (17 scripts, printed from `package.json`), run through heavy-run on a remote host: 15 exit 0, including all nine account scripts and the removal test; `test-analytics` and `test-brand` (the brand lane's)
exit 2 there for the registry prerequisite above. **`npm test` end to end with `node_modules/cheaper` present was NOT run** (heavy-run's local slot refused twice for load: exit 75), so that layout is `unverified`; what was run
locally on this Mac is `test-analytics` alone with `CHEAPER_CLI_DIR` (86 tests, passed). The seven skip-test mutations (M20 to M26) were re-run after the splash change: 7 of 7 killed; the full 37 were killed at the previous tip. The control for the shared files: `test-main-analytics` at `origin/dev` 11190db before this lane, with no local changes,
printed "all 6 main.js analytics tests passed" on the same host; it now has 8 (the "no account layer" case is reworded and the seam table and real-view cases added).

The guarantees of design section 10, where each is proved:
- **G1** decision table: `test-account-state` (state-file rows) and `test-account-skip` (launch reasons, open-url before ready, cold-start link, NO_WELCOME, unreadable state, unusable home).
- **G2** zero network: `test-account-skip` (host-allowlist spy over `http`, `https`, `net`, `Socket#connect`, `fetch`, plus `openExternal`, electron `net`/`session` and armed timers:
  skip, restart, idle, quit touch only the gateway port) with its positive controls (the spy catches a direct request; `test-account-flow`: a SIGNED-IN launch trips it with exactly
  `GET /api/v1/me` and arms no timer).
- **G3** order: `startGateway()` (the pip/python spawn) precedes the window on the dormant, skip and welcome paths; the skip path ends in the same two load calls as the removed copy.
- **G4/G5** byte identity and removal: `test-account-removal`.
- **G7** blackhole: `test-account-skip` (account host never answers, safeStorage unavailable, `~/.cheaper` a plain file: the app reaches the dashboard; Create against a blackhole ends in the error screen
  and Skip still reaches the dashboard).
- **G8** no secret on disk, in IPC, in a log or at the gateway: `test-account-flow` (scan of every file under `~/.cheaper` for the token, verifier, code and email in clear, base64 and hex;
  `dash.token` byte-identical; every bridge return value; the gateway stand-in's request log; captured console) and `test-account-vault` (real AES ciphertext).
- **S7** no password anywhere: `test-account-contract` greps every file in `src/account` and every welcome page (a planted string proves the pattern matches).

### Mutations (`node scripts/mutate-account.js`, run on a remote host; 37 mutations, one guarded line each)

The driver copies the tree, requires the anchor to occur exactly once and the file to change, runs the named test and requires it to go RED on the named case; a control run proves every test is
green first. First run: 35 of 37 killed, and the two survivors were real gaps, fixed and re-run (both then killed): **M28** (removing the single-flight early return in `flow.js`) survived
because the old test only counted browser opens, so the test now counts listeners bound for three Sign in clicks (exactly one); **M32** (the forbidden-fragment walk in `assertClosed`) survived because
every level is already an exact-key check, so the walk is now its own exported function with a known-answer test that exercises every contract fragment.

| ID | Guarded line | Test that went red |
| --- | --- | --- |
| M01 | state: the read-back must equal what was written | state: a read-back that does not return what was written |
| M02 | state: only ENOENT means absent | state: read errors other than "absent" |
| M03 | state: file mode 0600 | state: the file is 0600 |
| M04 | config: a packaged build ignores the override | state: a packaged build ignores CHEAPER_ACCOUNT_BASE |
| M05 | config: the loopback base is anchored at the end | state: hostile or malformed overrides |
| M06 | welcome: Skip has autofocus | welcome: screen A: three real buttons |
| M07 | welcome: the CSP hash is of the real script | welcome: exactly one inline script |
| M08 | welcome: muted text contrast in dark | welcome: light and dark are separate contracts |
| M09 | loopback: the state must match | signin: anything but the exact callback |
| M10 | loopback: the Host header must be the listener's | signin: anything but the exact callback |
| M11 | client: a malformed token is never sent | signin: a malformed token never leaves |
| M12 | client: the access token shape is validated | signin: a response missing a field |
| M13 | client: extra response fields are dropped | signin: extra response fields |
| M14 | client: no Origin header | signin: a whole sign-in against the fake service |
| M15 | vault: ciphertext, never the plain JSON | vault: with an OS store: persisted |
| M16 | vault: the plain-text Linux backend is refused | vault: without an OS store |
| M17 | index: the account view never carries `paid` | main-analytics: the account layer's own views never say paid |
| M18 | main: `isPaidTier` is a positive match | main-analytics: isPaidTier is false for every view |
| M19 | main: `showWindow` defaults to silent | check-deeplink: showWindow() takes a reason |
| M20 | index: only 'normal' may ask | skip: an open-url that arrives BEFORE whenReady |
| M21 | index: `cheaper-welcome://` only from the exact welcome page | skip: a dashboard page cannot trigger |
| M22 | main: the welcome IPC needs the main frame | skip: a dashboard page cannot trigger |
| M23 | main: the dashboard IPC needs a localhost page | skip: the dashboard bridge answers only |
| M24 | index: Escape skips | skip: welcome resolved by Escape |
| M25 | index: the 20-minute watchdog | skip: the 20-minute watchdog |
| M26 | index: Enter with nothing focused skips | skip: Enter with nothing focused |
| M27 | main: account pages in `trustedDataPages` | check-deeplink: trustedDataPages |
| M28 | flow: single-flight | flow: single-flight (after the fix) |
| M29 | index: a different account clears consent | flow: DIFFERENT account |
| M30 | index: Retry repeats the last intent | flow: Deny in the browser |
| M31 | sync: a truncated read uploads nothing | sync: a truncated read |
| M32 | sync: the forbidden-fragment scan | sync: the forbidden-fragment scan (after the fix) |
| M33 | sync: no consent, no request | sync: NO CONSENT, NO REQUEST |
| M34 | sync: day-level and per-basis unpriced must agree | sync: the trailing undated point |
| M35 | sync: forward only | sync: Turn on records consent |
| M36 | sync: Not now is the default button | sync: the consent dialog shows the LITERAL payload |
| M37 | the vendored contract is byte-identical | contract: byte-identical |

The removal test has its own negative control (a copy with one unguarded `account` reference throws) and the spy tests have positive controls; those are inside the tests and need no driver.

## Real-window smoke (Electron 31.7.7, from the cache already on this Mac; nothing was downloaded)

`scripts/smoke-welcome-window.js` runs under a real Electron with the REAL `preload.js` and `src/account` and the same will-navigate, before-input-event and `account:welcome` wiring as `main.js` (that handler is
a copy), against hidden windows, a loopback base and a recording shell; it never touches safeStorage. It checks: the data: page loads and `getURL()` equals the exact string; the bridge is exposed; autofocus lands on
Skip; a REAL mouse click on Skip resolves through the bridge and `senderFrame` is the main frame; with no preload the same click on Create is a form navigation seen by `will-navigate` and starts the sign-in; Escape and
Enter reach `before-input-event` and skip; a dashboard-origin page calling `accountWelcome` gets `false`. RESULT: **NOT RUN (unverified: no real-window check was performed).** I unzipped the cached `electron-v31.7.7-darwin-arm64.zip` (from `~/Library/Caches/electron`, no download) into the session scratchpad and asked heavy-run for a local slot
(`--local --reason`, 15-minute wait); this Mac's load stayed at 28 or more (23 to 89), heavy-run ended with "NOT RUN ... load at 28 or more. Report this rather than retrying" (exit 75), and I did not bypass it. The extracted binary was
removed afterwards. The script passes `node --check` but has never executed. **This is a blocker line for filling the base constant**: run it once, as `unzip` the same cached zip into an empty folder and then
`<folder>/Electron.app/Contents/MacOS/Electron scripts/smoke-welcome-window.js` through `heavy-run.py --local --reason "..."` on a quiet machine, read every PASS or FAIL line, and fix `welcome.js` or `index.js` for any FAIL before release.
Until then these remain assumptions: that a click on a `data:` page reaches the bridge or `will-navigate` for the `formaction` fallback, that `webContents.getURL()` returns the exact string loaded, that `autofocus` lands on a button, that
`event.senderFrame.parent` is null for the main frame on Electron 31, and that `sendInputEvent` Enter and Escape reach `before-input-event`. Skip does not depend on any one of them: Escape, the watchdog, a deep link, a second
instance, a tray click and a failed load each resolve the welcome with no page cooperation, and each is tested against the stub.

## Decisions, deviations and open questions

- **Errata won over the brief** where they differ: no `plan`, `entitlements`, `tier` or price anywhere (the client validates only the fields it uses and drops the rest; the bridge view never carries them);
  `isPaidTier()` is a positive match on `paid === true`; `showWindow` defaults to silent and only `whenReady` passes `'normal'`; the welcome page has ONE inline script, allowed by its sha256 hash, so the brief's
  "welcome page has no `<script`" check became "exactly one hashed script, no external script" (errata C1 needs the click relay); the device label is never sent; a stable device id is re-presented.
- **Copy.** Design 7.4 and 13.3 are used verbatim, so the welcome says "An optional free account keeps your savings history and will unlock paid features later" and its info panel says "An account is free and optional ...
  It will also unlock paid features when they exist." The banned list is price, plan names, discount, subscription and upgrade wording (design 7.4); "free" and "paid features" are not on it. If the owner reads
  "paid features" as announcing a paid tier before billing is ratified (board rule 3), delete those words from `welcome.js`; the test would still pass.
- **A flaw in the contract worth a decision:** none found that blocks this lane. The contract's note "a device token gets forbidden_scope on password change" still mentions a route that does not exist (coordinator FYI); the
  desktop never calls it.
- **`~/.cheaper` existence (errata section E).** In `cheaper-app/cli/src` and `cli/bin` (43 files mentioning "cheaper"; positive control: the scan found the definition and every use) nothing treats the existence of
  `~/.cheaper` or `~/.cheaper/account` as "installed" or "first run": the only `existsSync(P.CHEAPER_DIR)` is `uninstall.js:404`, run after a purge to prove it was removed; `install.js:100` and `launch.js:91` create the folder. No
  `isdir`/`exists` check on a `.cheaper` path was found in the gateway's Python (`assets/gateway/app/*.py`, my grep did not match). The welcome therefore does not change what anything else concludes; it only creates `~/.cheaper/account`
  a little earlier than before (at the first window instead of after the first gateway start). The desktop itself creates `~/.cheaper` in `writePidFile` and `refreshPeek`.

## What is NOT verified (and what would verify it)

Unverified, in this environment: everything hosted (no account service is deployed; nothing here contacted one); real `safeStorage` on macOS, Windows and Linux (the vault is proved against a real-AES stand-in only; a real
keychain write was deliberately not exercised, since it creates a keychain item); the whole of `npm test` on the Windows and arm64 Linux release runners (POSIX-only assertions skip themselves and say so on win32,
but nothing was run there); a signed, packaged build; the dashboard rendering of the bridge view (cheaper-app lane C owns the dashboard gate on `upgradeAvailable`; until it lands, a signed-in dashboard reads `tier`, which the bridge no longer
supplies, so its Plan row and badge are blank, no Upgrade pill or button shows, and the actions row shows "Manage plan", which only opens the account page; this is read from the dashboard source, not run); that the existing `cheaper:token` and `open:external` IPC handlers have NO sender check (not touched;
they predate this work and are reachable by any page the window loads: a follow-up for the main-process owner).

### Manual checks before the base constant is filled (blocker list)

1. Real window, Electron 31: the three buttons, Enter and Escape on the welcome in a real window (`npm run smoke:welcome`; see the smoke section for what was and was not run). Repeat once on a packaged build.
2. `safeStorage`: sign in on macOS (Keychain), Windows (DPAPI) and Linux with a real secret service, and with none (the notice and `persisted:false`); confirm `session.enc` holds ciphertext.
3. The https-to-loopback redirect after Allow in Chrome, Safari and Firefox (the Worker's page script follows `redirect_url`).
4. A deep-link launch (macOS `open-url` before ready, Windows second-instance) with a fresh `~/.cheaper`: no welcome, and the next ordinary launch shows it once.
5. The Windows and arm64 Linux `npm test` steps in `release.yml`.

## Pillars (App Development Mandate)

| Pillar | What this change does | Measured |
| --- | --- | --- |
| Speed (UI) | The welcome is a static data page: no network, no gateway wait; the gateway starts before the window; the skip path is the original two calls | unverified: no timing taken |
| Reliability (UI) | Every way out of the welcome ends in the dashboard path; every state-file, vault or network failure resolves to anonymous; timeouts on every request (8 s, revoke 3 s) | covered by 34 + 13 + 10 tests; no field measurement |
| Convenience | One prompt, once; Skip is the default focus (Enter and Escape skip); the same account page serves Create and Log in; sync is per device and opt-in; the stored device id keeps history under one device | N/A for prefill: nothing is known before sign-in |
| Consistency | Splash and error tokens, light and dark as separate contracts with contrast computed per theme (7 pairs each), the existing Account tab and bridge contract | contrast computed from the emitted CSS in the test; no visual diff taken |
| Speed (service client) | One request per action; sync reads one local route and sends only changed days in requests of at most 50 days | unverified: no latency measured |
| Reliability (service client) | Bounded timeouts, closed-schema validation both ways, backoff on 429 and 5xx, 401 clears silently, sync never advances its cursor on a partial read | tested with injected faults |
| Consistency (service client) | Counts only and never combining bases; the vendored contract is pinned by digest; a different account never inherits consent or a cursor | drift and identity tests |
| Redundancy | The account is on no critical path: with the base empty, the host dead, the keychain absent or the home unusable the app is today's app | G7 blackhole test |

## Must-nots recorded for the other lanes (errata A5)

- `account.cheaper.app` is never listed in `CHEAPER_ADMIN_ORIGINS` (the gateway's admin CORS allowlist), and the account pages never live on the apex origin `https://cheaper.app` or on `www`: the native routes refuse any
  Origin, and the fake service is tested with the apex, `www`, `null`, the loopback and the account origin itself.
- No account code is imported by the gateway, and the gateway's `Feature.tier` stays None; nothing here defines a price, plan, tier or entitlement.

## Commits on `origin/dev` (read back with the lander)

`067a150` contract and pin, `be650bf` base and state, `5161cde` welcome pages, `e6c4faa` PKCE and loopback, `23e4090` client and fake service, `f541280` vault, `cdda4a3` controller and seam (merged as `87d4d60`),
`34e20fd` flows and G8, `2d6f9a0` sync (merged as `e66720e`), `5b3704b` mutation driver, S7 and the smoke script (merged as `bf04f3d`), `0b0ec31` the removal control. Merges of other lanes' work kept both sides each time
(`package.json`'s `test` chain was the only conflict, three times).
