# The update check no longer identifies the install

## What was wrong

Verified in the source of `electron-updater` 6.8.9, the version `package-lock.json` pins:

- `out/AppUpdater.js` 501-523: makes a random id and stores it in `<userData>/.updaterId`.
- `out/AppUpdater.js` 386-387: sends it as `x-user-staging-id` with every update check.
- `out/providers/Provider.js` 59-67: those headers go on each request to the update provider (GitHub).

The library was read from the npm cache tarball (its sha512 matches the lockfile). The app's real network traffic was not
captured, so what a packaged app sends stays `unverified` beyond the library run below.

The id only picks who joins a staged rollout. Cheaper does not use staged rollouts and does not need the id to find an
update. Source of the finding: `docs/legal/2026-12-24-eu-adversarial-review.md` in cheaper-web (action 1b).

## What changed

`src/updater-privacy.js`, called by `initAutoUpdater()` in `main.js` before the first check:

- every install sends the same all-zero id;
- the library no longer creates or reads `.updaterId`, and a file left by an earlier version is deleted.

Updates still work: the check, feed and download are unchanged. If a release ever sets `stagingPercentage` above 0, every
install is offered it, so staged rollouts can no longer be used to hold some installs back. GitHub still sees the network
address, as with any download. Versions already installed keep sending their id until they update.

The file and storage part relies on a private method (`getOrCreateStagingUserId`). The header override is public API. Run
the test again after any `electron-updater` upgrade.

## Proof

`node scripts/test-updater-privacy.js` (part of `npm test`):

1. Real `main.js`, packaged, with a recording updater: failed before the change (sent the stored id), passes after.
2. Real `AppUpdater` with a stubbed app and HTTP executor: the library alone sends and stores a random id; with the fix it
   sends the zero id and writes nothing. It prints `NOT RUN` when `electron-updater` is not installed.
