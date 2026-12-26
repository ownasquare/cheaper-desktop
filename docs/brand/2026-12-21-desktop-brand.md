# Desktop brand: the splash and error pages and the family and harness names come from the registry

> **2026-12-26 (spec 009, T041):** the `renderer/` folder this page describes was never loaded by any window and has been deleted, together with the tests that only tested it. The main-process halves (`src/analytics.js`, `src/features.js`, their IPC handlers and the preload bridge) are unchanged and still tested. Read the page-side parts below as history. See `docs/desktop/2026-12-26-renderer-removed.md`.

Written 2026-12-21 (branch `wt/brand-logos`). This is the cheaper-desktop part of the Cheaper brand registry
(`docs/branding/2026-12-21-brand-registry.md` in cheaper-app, design sections 9.2 and 10 gate G13). Files:
`src/brand.js` (new), `main.js`, `src/analytics.js`, `scripts/test-brand.js` (new), `scripts/test-analytics.js`, `package.json`.

## What the Electron window actually loads (Step 0, read from the code)

* `showWindow()` loads the generated splash `data:` page, then `loadDashboard()` loads the gateway's own `/dashboard`
  (`loadURLWithToken(win.webContents, dashUrl(tab))`), or the generated error page when the gateway does not answer.
  The gateway dashboard carries the logo chips (cheaper-app's part). The native chrome is the desktop's job: the window
  title, the tray tooltip and the two generated pages. The title and the tooltip are text and stay text.
* **`renderer/index.html`, `renderer/analytics.js`, `renderer/features.js` are not loaded by anything.** Observed:
  `grep -c 'loadFile' main.js` is 0 (positive control: `grep -c 'loadURL' main.js` is 10), and `index.html` appears 0 times in
  `main.js` and in `preload.js`. `docs/analytics/2026-12-20-workstream-7-visualization.md` says the same ("`renderer/index.html` is
  not what the window loads", replaced in `c4a45bb`). The gateway dashboard's only use of the preload bridge is
  `window.cheaper.account/subscription/upgrade` (`dashboard.html` lines 4776 to 4790); nothing calls `peek`, `analytics` or
  `features`. Consequence worth knowing: the **Features panel (commit `11155a2`) and the analytics charts are in `renderer/` and are
  therefore not visible to a user today**; only their main-process halves (IPC handlers) are live. That is a product decision
  recorded elsewhere, not made here. `renderer/*` is not edited (design 9.2), so it draws no brand chips.
* **`src/analytics.js` is live code**: `main.js` requires it, and `peek:scan` (via `peekView`) and `analytics:get` (via
  `familyInfo`) are registered handlers. No loaded page calls them yet, but any page in the window could through the bridge, so
  its names must already be the registry's. That is the part changed here.

## What changed

1. **`src/brand.js`** (new). `cliDir()` (the bundled-CLI lookup moved out of `main.js`, same order, no environment override because
   `main.js` runs code from that folder), `load(dir)` / `current()` (the registry through the CLI's own shared runtime
   `brand_core.js`), and `splashUrl(core)` / `errorUrl(core, msg)`.
2. **Splash and error page** (`main.js`): `const SPLASH_HTML = brand.splashUrl(BRAND)` is built once at module load, so the exact-string
   `new Set([SPLASH_HTML])` still matches. They show the registry wordmark (`Cheap` + accent `er`, product token `Cheaper.app` as its
   accessible name), the registry name, and the registry accent for each theme. They follow `prefers-color-scheme` (dark by default,
   as the dashboard is, light on a light OS), have no remote URL, script, font or image, honour reduced motion and forced colours, and
   the error message is now HTML-escaped. Page neutrals are the gateway dashboard's own tokens so the hand-off to the dashboard does
   not flash a different grey. Every registry value is checked before it is used (`#rrggbb` colours, short plain words); the page
   carries the preload bridge, so nothing unchecked reaches it. **If the registry cannot be read or fails that check, both pages are
   the strings the app showed before, byte for byte** (SHA-256 pinned).
3. **`src/analytics.js`**: the 13-key `FAMILIES` table is gone. `familyInfo` asks the registry: a canonical provider key gives the
   registry label and hue (so `google`, `moonshot`, `microsoft`, which were hashed before, now match the CLI and dashboard); an alias
   the gateway might send (`grok`, `codex`, `gemini`, `kimi`, `claude`, `composer`) keeps the word it was sent (what the existing tests
   pin) and takes its family's hue; anything else keeps the old unknown path (capitalised name, stable hash hue). `peekView` keeps the
   CLI's stable `key` (`h.key`, label only as a fallback for a CLI that sends none), prints the registry label for that key (or for the
   label an older CLI sent), and passes through a plain-object `brand` the CLI attached.
4. **`scripts/test-brand.js`** (new, in the `test` chain and as `npm run test:brand`), **`scripts/test-analytics.js`** (loads the registry
   first and exits 2 if it cannot; three new cases), **`package.json`**.

## Rules this implements

Design 9.2 and G13; the owner's "one source, the same words everywhere"; no hard-coded provider roster outside the registry
(`FAMILIES` removed); light and dark as separate contracts with contrast computed from the emitted CSS; no remote URL on the pages;
`CHEAPER_CLI_DIR` only in test code. Board rule 3 (billing belongs to cheaper-web): nothing billing-shaped is touched.

## What else it affects

* Anything that loads `main.js` (`test-main-analytics.js`, `test-account-skip.js`, `test-account-removal.js`, `check-deeplink.js`) now
  also loads `src/brand.js`. With no resolvable CLI they get the legacy pages and still pass; `test-account-skip.js` pins
  `Starting%20Cheaper` in the splash URL and both versions contain it.
* `npm test` needs the CLI to resolve (as `npm start` always did): `test-brand.js` and `test-analytics.js` fail closed, naming the
  registry path, instead of skipping. CI already checks out cheaper-app beside the desktop; **its `ref` is the release tag or the
  default branch**, so a tag or default branch that predates the registry turns `npm test` red there, by design.
* With the registry unreadable, `familyInfo` prints capitalised names (`Openai`, `Xai`) because it no longer holds a roster. The
  bundle check (`verify-bundle.js`) and `test-brand.js` refuse that state at build and test time.

## Tests, and how each can fail

`scripts/test-brand.js` (11 checks, then 18 mutation controls and 2 more controls). The checks decode the page before asserting
(the data URL is percent-encoded, so an assertion on the raw string could never see `https://`). Mutations edit a scratch copy, require
the edit to have landed, and require the named check to go red:

| Check | Red control (mutation) |
|---|---|
| `main-brand-colour` | M1 amber in main.js, M2 a registry accent in main.js, M3 amber in src/brand.js outside the fallback block |
| `splash-page` | M4 drop the wordmark tail, M5 add the registry `loveUrl` (https), M6 delete the light theme block |
| `contrast` | M7 dark muted text darkened, M8 light muted text lightened |
| `fallback-exact` | M9 stop validating the accent, M10 change the fallback wording |
| `error-page` | M11 stop escaping the message |
| `peekview-key` | M12 key derived from the label again |
| `labels-equal-registry` | M13 `familyInfo` ignores the registry, M14 `peekView` prints the CLI label |
| `verify-bundle-coverage` | M15 drop `assets/gateway` from `verify-bundle.js` |
| `window-loads-dashboard-only` | M16 a `loadFile` call is planted in `main.js` (was `renderer-not-loaded`) |
| `main-wiring` | M17 inline splash in main.js, M18 splash removed from the trusted Set |
| `registry-bundle` | C1 registry path missing (exit non-zero naming the path), C2 `brand_core.js` changed after the registry was generated |

`verify-bundle.js` already hashes `src` and `assets/gateway` of the vendored CLI against the repo (`hashDir` ignores only `.pyc`, `.pyo`,
`.log`, `.db` and cache folders), so the new brand files (`src/brand.js`, `src/brand/registry.json`, `src/peek/marks*.js`,
`assets/gateway/app/brand_core.js`, `brand_registry.json`, `brand.py`) are covered; `verify-bundle-coverage` proves it for each file by
flipping a byte in a scratch copy and seeing the hash move, with a `__pycache__` control that does not move it.

## What was run (2026-12-21, through heavy-run)

Run on `fmp-2022-1` (the local gate held this Mac's queue for 25 minutes at load 37 to 90, over the limit of 28), against a byte-identical
copy (`cmp`) of the brand subset of the cheaper-app cli (`src/freshness.js`, `src/paths.js`, `src/brand.js`, `src/brand/registry.json`,
`src/peek/marks*.js`, `assets/gateway/app/brand_core.js`, `brand_registry.json`, `brand.py`; cheaper-app at `e6a61d74`, registry etag
`b3fce26ac59e`) staged beside the tests, because a remote host cannot read the cheaper-app folder. Results read from the output:

* `node scripts/test-brand.js`: 11 of 11 checks passed (contrast: 28 pairs, lowest 7.10:1 dark and 3.49:1 light), then all 20 mutation controls
  turned their named check red; exit 0.
* `test-analytics.js` 86 passed, `test-main-analytics.js` 8 passed, `check-deeplink.js` 32 passed, `test-features.js`, `test-gateway-deps.js`,
  `test-gateway-log.js`, `test-account-welcome.js` 16 passed, `test-account-skip.js` 34 passed, `test-account-removal.js` 13 passed, `check-workflows.js` OK.
* A first run of `test-account-removal.js` and `check-workflows.js` failed in a sparse worktree without `.github/`: `check-workflows: found no
  workflow files ... a pass here would be vacuous`. Adding `.github` to the sparse checkout and rerunning the same two scripts made both pass, so the
  cause is the missing folder in that tree, not this change.
* Not run: `test-account-contract.js`, `test-account-state.js`, `test-account-signin.js`, `test-account-vault.js` (judged not to reach the files changed
  here; that is an inference from their names and imports, not a run). Not run against the live cheaper-app folder on this Mac (queue never opened).

## Not verified, and follow-ups

* **No real Electron window was run, and the two pages were not rendered in a browser** (the browser pane refuses `data:` URLs).
  What is verified: the emitted HTML and CSS, contrast computed from that CSS, and the real `main.js` under the recording electron stub.
* Forced-colors and reduced-motion rules are present in the CSS and asserted for reduced motion only; neither was seen on screen.
* `src/account/welcome.js` (the account thread's file) still hard-codes the old amber (`#ff8a34`, `#b34700`) for its first-run pages.
  Left alone; its accent should come from the registry the same way.
* `renderer/index.html` still defines `--amber:#ff8a34`. It is never loaded.
* The shared core `brand_core.js` answers `harness('constructor')`, `provider('__proto__')` and `harnessByKey('constructor')` with a
  known entity whose label is `undefined` (names are looked up in plain objects). The desktop guards against it; the fix belongs in
  `brand_core.js` (cheaper-app).
* The design asks to coordinate with a local-only `fix/desktop-paid-tier` branch that deletes `src/analytics.js` (D13). That branch is
  not on `origin`, so it could not be checked from here.
* Tray icon and app icon stay as they are until the owner approves Cheaper's own artwork (D2).
