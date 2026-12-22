# Feature evidence: the desktop deep link and tray row (2026-12-21)

Work package A6 (desktop half) of the Feature Evidence build, per `design-final.md` section 10.2. Branch `wt/feature-evidence`
(sparse worktree under `/Volumes/General-Cache/worktrees/ownasquare/cheaper-desktop/feature-evidence`), cut from `origin/dev` 87d4d60.

## What changed

- `main.js`: `DEEP_LINK_TABS` gains `'features'`, so `cheaper://features` is accepted and routed like the four existing tabs. The tray
  menu gains the row **Feature evidence…**, which calls `handleDeepLink('cheaper://features')`, the same handler as **View logs…** and
  **View reports…**, so the allowlist, the pending-link queue for a cold start and the `executeJavaScript` call exist exactly once.
- `scripts/check-deeplink.js`: the pinned tab-array regex is updated to the five tabs in the SAME commit as `main.js` (the pin and the
  source cannot drift). Three checks are new: the `DEEP_LINK_TABS.includes(tab)` guard is present; the tray row exists and goes through
  `handleDeepLink`; and a positive case (`cheaper://features` is in the array, and every entry is a plain lowercase word) with a negative
  case (`cheaper://nope` is not, and the array is exactly the five known tabs), both read from the real array in `main.js`.
- `scripts/test-deeplink-features.js` (new): runs the REAL `main.js` under the recording electron stub of `scripts/lib/main-harness.js`
  against a gateway stand-in on 127.0.0.1. It proves the behaviour, not only the text: a cold-start argv link and an `open-url` that
  arrives before `whenReady` load the dashboard URL ending in `#features`; once the dashboard is up, `open-url`, `second-instance` and the
  tray row each make exactly one `executeJavaScript("location.hash = '#features'")`; six ignored shapes (`cheaper://nope`, an injection
  attempt, a lookalike host, an escaped quote, an empty host, an empty string) route nothing and do not even raise the window on the
  `open-url` path; `cheaper://nope` as a cold-start link adds no hash; the older `#logs` link still routes. It then plants four defects in
  scratch copies and requires each to turn the named check red (see Tests).
- `package.json`: the new script is in `npm test` (right after `check-deeplink.js`) and has its own `test:deeplink-features` entry.
- Not changed, on purpose: `src/features.js` (its whitelist drops unknown keys and verdicts are deliberately not in that payload),
  `preload.js`, any IPC channel, any billing field (alignment board rule 3: the billing contract belongs to cheaper-web), and the
  `executeJavaScript` call itself.

## Why

The gateway dashboard's Features tab is where the per-feature evidence strip and drawer are being built (design 10.1). The desktop app
opens that same dashboard, so it needs no renderer change; the only desktop work is a way to land on the tab: a `cheaper://features`
link (for the CLI and docs to point at) and a tray row.

## What was read, and what it showed (observed, not inferred)

The design agents had not read the dashboard's tab handling; it was read here from cheaper-app `origin/dev`
`ed1900761bc86482fb0a1d722fa4538acaac8f63`, `cli/assets/gateway/app/dashboard.html`:

- line 4620: `var TABS = ['dashboard', 'reports', 'logs', 'monitor', 'features'];` (the tab already exists on dev);
- lines 4621 to 4624: `currentTab()` matches `location.hash` EXACTLY against `TABS` and otherwise returns `dashboard`;
- line 4648: `showTab('features')` calls `refreshFeatures()`; line 4651: a `hashchange` listener calls `showTab(currentTab())`;
- lines 701 and 1045: the nav link `data-tab="features"` and the pane `#tab-features`; lines 5012 and 5013: the cold-start path
  `if (!location.hash) location.hash = '#dashboard'; showTab(currentTab());`.

So `location.hash = '#features'` (the warm path through `executeJavaScript`) and `dashUrl('features')` (the cold path: `...#features`)
both land on the Features tab. **No dashboard change is needed for the deep link.** One consequence to know: because `currentTab()` is an
exact match, a hash such as `#features?f=<id>` (design screen S1, the per-layer links) falls back to the dashboard tab until the dashboard
owner splits the hash at `?` and `/`; the desktop sends only `#features`, so it is unaffected.

## Tests

Run through heavy-run on the remote host `fmp-2022-1` (Node v24.22.1; this Mac's local slot never opened, its load stayed at 30 to 100
against the limit of 28, and that local run ended with exit 75), against the working tree as staged (53 files at 87d4d60 plus the five
changed paths). Output read from the runs, not inferred:

| script | result |
|---|---|
| `scripts/check-deeplink.js` | exit 0, `all 43 deep-link checks passed` (includes the new array pin, the `includes(tab)` guard, the tray row, and the positive and negative cases) |
| `scripts/test-deeplink-features.js` (new) | exit 0, `all 7 deep-link feature checks passed` |
| `scripts/check-workflows.js` | exit 0, `OK: 9 if: condition(s) across 1 workflow file(s)` |
| `scripts/test-features.js` | exit 0, `all features tests passed` (reads `main.js` text) |
| `scripts/test-gateway-deps.js` | exit 0, `all ok` (reads `main.js` text) |
| `scripts/test-main-analytics.js` | exit 0, `all 8 main.js analytics tests passed` (loads `main.js`) |
| `scripts/test-account-skip.js` | exit 0, `all 34 account skip tests passed` (loads `main.js`, deep links, tray) |
| `scripts/test-account-removal.js` | exit 0, `all 13 account removal tests passed` (compares `main.js` trees, tray menus, deep links) |

Derived blast radius (grep for `main.js`, `main-harness`, `DEEP_LINK`, `handleDeepLink`, `Menu.buildFromTemplate` over `scripts/` and `src/`):
exactly the eight scripts above. `test-account-welcome.js` mentions `main.js` only in a comment and does not load it, so it was not run.

Red-green-red, inside `test-deeplink-features.js` on scratch copies of the tree, each mutation checked to have landed (the old text
occurs once, then zero times). The control copy passes both checks first.

| planted defect | `check-deeplink.js` | behaviour check |
|---|---|---|
| drop `'features'` from `DEEP_LINK_TABS` | red | red (a `cheaper://features` cold start adds no hash) |
| revert the pinned regex in `check-deeplink.js` to the four-tab form | red (the five-tab array no longer matches) | still green, as it should be: the source is unchanged |
| delete the `DEEP_LINK_TABS.includes(tab)` guard | red | red (`cheaper://nope` and the injection shapes now reach `executeJavaScript`) |
| point the tray row at `cheaper://logs` | red | red (the row writes `#logs`) |

Mistake found and fixed on the way: an edit that appended a `//` comment to the end of a one-line `try { ... } finally { ... }` swallowed the
rest of the line; the first remote run of the new script exited 1 with `SyntaxError: Missing catch or finally after try`. It was caught by
reading the failing output, and the file was then checked with `node --check` before the passing run above. No control worktree run was
needed, since no script failed.

## Unverified, and follow-ups for the parent

- Not run: a real Electron app. The tray, the deep link and the dashboard load are exercised under stubs (`scripts/lib/main-harness.js`),
  not in a built or running app. Which dashboard an installed desktop build bundles is unverified: the app loads
  `http://localhost:<port>/dashboard` from the gateway it starts, whose code comes from the bundled `cheaper` CLI package; a build with a
  gateway older than the Features tab would fall back to the dashboard tab (the hash would match nothing).
- Design 10.1 says every new evidence surface is hidden unless `/healthz.attribution` is true. The tray row opens the Features tab
  regardless: that tab already exists today (the per-feature switches), so the row never opens a blank page, and the evidence strip inside
  it is the dashboard's to hide. The row itself is not gated on attribution. If the owner wants it hidden while attribution is off, that is
  a desktop change that needs the gateway's `/healthz` flag in `main.js`; this package was not asked to do it.
- The merge with the other desktop branches that edit the tray menu (`refreshMenu`) and `package.json`'s `test` line is textual: re-run
  `scripts/test-deeplink-features.js` after any merge that touches `main.js`.
