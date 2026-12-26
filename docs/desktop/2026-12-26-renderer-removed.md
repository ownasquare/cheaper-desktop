# Removing the never-loaded page folder (spec 009 T041, FR-071)

Written 2026-12-26 on branch `wt/ui-d`.

## What changed

* Deleted the `renderer/` folder (five files: the old peek and features page, its two scripts and two style sheets).
* `package.json`: the build file list no longer ships it.
* `scripts/test-analytics.js`: the 22 tests of the page-side builders are removed; the tests of `src/analytics.js` stay.
* `scripts/test-features.js`: the tests that printed through the page builders and the colour test of the deleted style sheet are removed;
  the tests of `src/features.js`, the wiring test (IPC handlers, preload bridge, build list), the profile-payload tests and the
  deep-link test stay.
* `scripts/test-brand.js`: the check `renderer-not-loaded` is now `window-loads-dashboard-only`. It still fails when a `loadFile`
  call is planted in `main.js` (mutation M16).

## Why

The folder was shipped by the build and loaded by nothing: `main.js` shows the gateway dashboard with `loadURLWithToken`, and
`loadFile` appears nowhere (see the earlier notes in `docs/features/2026-12-21-desktop-features-panel.md`). Dead pages carry their
own colours and copy that nobody looks at, and they hide from every reader the fact that the window is the gateway dashboard.

## Rules and what else it touches

* The main-process halves stay: `src/analytics.js`, `src/features.js`, the IPC handlers in `main.js` and the bridge in `preload.js`,
  so a future page could use them. Nothing in the account contract, prices or `upgradeAvailable` was touched.
* Tests that prove it: `scripts/test-features.js` (the folder is gone, nothing ships or names it, the `loadFile` search is shown to catch a
  planted call), `scripts/test-brand.js` (including mutation M16), `scripts/test-analytics.js`.
* Older notes under `docs/` that mention the folder carry a banner and are kept as history.
