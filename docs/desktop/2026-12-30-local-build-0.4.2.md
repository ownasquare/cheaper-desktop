# Desktop 0.4.2, local build (2026-12-30)

**What changed.** The version number only (`package.json`, lock). No source change.

**Why.** cheaper-app spec 016 T010: the app bundles cheaper-app's `cli`, so the Features view shows the
`script_runner` switch only after a rebuild. The bundled `cli` is cheaper-app `origin/dev` at `5b7276b7`
(plugin 0.5.43).

**How it was built.** On one Mac, arm64 only, `electron-builder --mac dir` (no disk image), from exported copies of
the two exact commits, with its own dependency install outside both checkouts. Not notarized, not published.

**Affects.** The release workflow reads this version; no release was run. Tests: `scripts/verify-bundle.js`,
`scripts/test-features.js`, `scripts/test-electron-support.js`.

**Result.** Recorded below once the installed app is read back.
