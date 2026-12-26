# Current Electron: the gate and the move to 45 (spec 009 T044 = spec 005 T029, FR-073 / FR-040)

Written 2026-12-26 on branch `wt/ui-d2`. Status: **the pin is moved to Electron 45.8.2 and the gate passes; nothing has been built, packaged,
launched or notarized yet.** Those need GitHub's machines (see "Not verified" and "Owner step").

## Why

The published v0.4.1 app bundles Electron 31.7.7. macOS refuses to run it: its ad-hoc signature fails Gatekeeper
(`spctl`: "notarization indicates this code has been revoked"; finding in cheaper-app `docs/desktop/2026-12-26-v0.4.1-release-inspection.md`).
Electron 31 is also far outside Electron's support window.

## The gate (landed earlier, unchanged)

`scripts/electron-support-schedule.json` is a saved copy of Electron's release schedule; `scripts/check-electron-support.js` refuses a version that is not one
of the latest three stable majors, is past its end date, is a pre-release, is newer than the schedule knows, or whose schedule copy is older than 100 days. It reads
the installed `node_modules/electron`, else the lock file, else the package range, and never starts or installs Electron. The release workflow runs it after the
install and before the first build.

## Version chosen: Electron 45 (`^45.8.2`, locked to 45.8.2)

Re-checked on 2026-12-26 from primary sources:

* `npm view electron dist-tags`: `latest` is **45.8.2**; 46 exists only as alpha and beta (`46.0.0-beta.7`).
* electronjs.org, Electron timelines page: "The latest three stable major versions are supported by the Electron team." That is 43, 44 and 45 today.
* releases.electronjs.org/schedule (end dates are marked tentative by the source): 43 ends 2027-01-05, 44 ends 2027-03-02,
  **45 ends 2027-04-27**; 46 stable is planned for 2027-01-05, so 45 stays supported after 46 ships.
* Reason for 45: the newest stable major and the longest remaining support.

## What changed

* `package.json`: `electron` `^31.0.0` to `^45.8.2`; `build.mac.minimumSystemVersion` `13.0.0` added.
* `package-lock.json`: regenerated with `npm install --package-lock-only --ignore-scripts` (no Electron binary downloaded, no script run).
  The diff is Electron's own dependency tree only: `electron` 31.7.7 to 45.8.2, `@electron/get` 2.0.3 to 5.1.1, `@types/node` 20.19.43 to 24.19.5,
  `undici-types` 6.21.0 to 7.24.6, `env-paths` 2.2.1 to 3.0.0, root `semver` 6.3.1 to 7.8.6, two packages added (`@electron-internal/extract-zip`, `undici`)
  and 54 removed (the old downloader's tree: `got`, `extract-zip`, `global-agent`, `roarr` and friends, and nested `semver` copies now hoisted). Every entry has a
  registry URL and a sha512 integrity value written by npm; none was edited by hand. The `cheaper` file-link entries (`node_modules/cheaper` and
  `../cheaper-app/cli`) are identical to before. To resolve that link without the sibling checkout, a throwaway stub `package.json` carrying exactly the
  recorded fields (name, version 0.3.0, bin, engines, license) was placed at the relative path for the run and removed after. `electron-builder` stays 24.13.3
  and `@electron/notarize` stays 2.5.0 in the lock.
* `.github/workflows/release.yml`: `node-version` 20 to 22. Reason: the `electron` 45 package declares `engines.node >= 22.12.0` (read from its lock entry);
  Node 20 is too old for its install step. The gate step's comment was updated; the step itself is unchanged.
* `scripts/test-electron-support.js`: one new test that the repository's own pin, the lock and `mac.minimumSystemVersion` agree with the saved schedule.

## Decisions with evidence

* **electron-builder: left at `^24.13.3` (resolves to 24.13.3).** npm `latest` is 26.18.0. No release note, changelog entry or issue I read says 24.13.3 fails
  with Electron 45; the Electron-specific builder fixes I found are in the 27.0.0 alphas only (Electron 41+ ASAR-integrity digest embedding, and the Windows
  `electron_wer.dll` rename for Electron 45, both in the 27.0.0-alpha.12 entries of `app-builder-lib/CHANGELOG.md`). Whether 24.13.3 packages Electron 45
  correctly, Windows in particular, is **unverified**; the dry run below is the proof. If it fails, the next step is 26.18.0, whose bundled
  `@electron/notarize` is 2.5.0 (the same as ours); 26.0.0 deprecated the notarize options in the builder config, which this repo does not use.
* **@electron/notarize: left at `^2.5.0`.** Its 3.0.0 (2025-03-14) is ESM-only, needs Node 22.12+ and removes the legacy `altool` strategy. The options
  `buildResources/notarize.js` passes (`appPath` with `appleApiKey`, `appleApiKeyId`, `appleApiIssuer`, or `appleId`, `appleIdPassword`, `teamId`) are the
  notarytool ones, but that hook is CommonJS and calls `require`, so moving to 3.x gains nothing here and adds a loading risk. No evidence of need, no change.
* **macOS minimum 13.0.0.** The Electron v45.8.2 README says: macOS (Ventura and up), Windows 10 and up, Linux x64 and arm64. Ventura is macOS 13, hence
  `minimumSystemVersion`. The Windows (NSIS) and Linux (deb, rpm, AppImage) targets are unchanged and still match those platforms; the Mac DMG still builds arm64 and x64.
* **`scripts/fix-electron-signature.js` kept.** What it does (read in full): it is the `postinstall` script, macOS only, and re-signs the developer copy of
  `node_modules/electron/dist/Electron.app` with a plain ad-hoc signature so `npm start` is not blocked by a revoked notarization. It is a no-op
  elsewhere and when Electron is not installed, and it does not touch distribution builds (electron-builder re-signs those). Electron 45 is a new release, so the
  revoked-entry problem may not apply to it, but there is no evidence either way and it cannot be installed here, so the script stays until a developer has run
  `npm start` on a clean macOS install of 45 without it.

## Not verified

* A real build on GitHub's macOS, Windows and Linux runners (electron-builder 24.13.3 with Electron 45, all three).
* The packaged app launching and answering `/healthz`, on any system, including macOS 13, 14, 15 and 26.
* Notarization and Gatekeeper acceptance of the new build (the dry run is unsigned and skips notarization by design).
* That `npm install` on a runner accepts the new lock (npm wrote it; it was not installed here).
* The schedule's end dates are tentative at the source, and the gate refuses the saved copy after 100 days.

## Owner step

In GitHub open **Actions, then Release, then Run workflow** on `cheaper-desktop`, pick `dev`, and **leave `dry_run` checked** (it builds unsigned artifacts as
run artifacts only: no release, no npm publish, no R2 upload; see `SIGNING.md`). Then look at: (1) the "Refuse an Electron its makers no longer support"
step is green; (2) "Test before any build" is green; (3) all three build jobs (macOS, Windows, Linux) are green and each uploaded an artifact; (4) the macOS job's log
shows Electron 45.8.2 and "notarize: skipped". Send the run link back. A red Windows job is the cue to try electron-builder 26.18.0.
A real launch and a notarized build are separate later steps.

## Affects

The release workflow (Node version), `package.json`, the lock, `npm test`. No app source, no account or billing shape, no signing value or secret name changed.
