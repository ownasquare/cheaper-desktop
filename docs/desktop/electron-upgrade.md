# Current Electron: the gate, and what is left (spec 009 T044 = spec 005 T029, FR-073 / FR-040)

Written 2026-12-26 on branch `wt/ui-d`. Status: **the gate is built and tested; the version change itself is not done** (see "Left to do").

## What changed

* `scripts/electron-support-schedule.json`: a saved copy of Electron's release schedule, with the day it was copied (2026-12-26) and its source.
* `scripts/check-electron-support.js`: refuses an Electron version that is not one of the latest three stable majors, is past its end date, is a
  pre-release, is newer than the saved schedule knows, or whose schedule copy is older than 100 days. It reads the installed
  `node_modules/electron`, else the lock file, else the package range. It never starts or installs Electron.
* `scripts/test-electron-support.js` (in `npm test`): 31 fails, the three supported majors pass, a past end date fails, garbage and a damaged or
  stale schedule fail closed, the command line exits 1 or 0, and the release workflow runs the gate after the install and before the first build.
* `.github/workflows/release.yml`: a step runs the gate. With 31.x still pinned, the release workflow now stops there, on purpose.

## Looked up on 2026-12-26

* npm `latest` for `electron`: **45.8.2** (46 is beta only).
* Electron's own rule (electronjs.org, timelines page): the latest three stable majors are supported, so 43, 44 and 45.
* Release schedule (releases.electronjs.org/schedule, end dates marked tentative by the source): 43 ends 2027-01-05, 44 ends 2027-03-02,
  **45 ends 2027-04-27**; 46 stable is planned for 2027-01-05.
* Chosen major: **45** (45.8.2). Reason: it is the newest stable major and has the longest remaining support; 43 ends in days.
* The pinned version, 31.7.7, is far outside support, and macOS reported its notarization as revoked (finding in cheaper-app
  `docs/desktop/2026-12-26-v0.4.1-release-inspection.md`, not re-read here).

## Left to do (needs GitHub's machines or an install, which are not done on this Mac)

1. `package.json`: `electron` to `^45.8.2`; regenerate `package-lock.json` with an install that skips Electron's post-install download.
2. A build tool that supports 45: `electron-builder` is pinned `^24.13.3`; whether it packages Electron 45 is **unverified**. Check on a runner.
3. macOS versions that Electron 45 still runs on (14, 15, 26): **unverified**; the schedule page gives no minimum macOS version.
4. `npm test` (all of it) and a start of the app on GitHub's three systems, answering `/healthz` and drawing its first window; put the run id
   and pictures here. `scripts/fix-electron-signature.js` may then be removed if it is no longer needed.

## Affects

Only the release workflow and `npm test`; no source of the app, no account or billing shape, no signing value changed.
