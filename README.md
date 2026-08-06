# cheaper-desktop

The **Cheaper** menu-bar / tray app (macOS · Windows · Linux) — install the
router, start/stop the gateway, run a local **savings peek**, and watch live routing.

Split out of the open-source core
([`cheaperapp`](https://github.com/ownasquare/cheaper)), which this app consumes as
the published `cheaperapp` npm package — the desktop is a thin, auditable shell over
the same CLI + gateway + peek engine.

```bash
npm install
npm start        # run in dev (electron .)
npm run dist     # build a native installer for this OS (electron-builder)
```

The build bundles the installed `cheaperapp` package (CLI + gateway + peek) into the
app resources, so the router logic stays in one place. Code-signing / notarization
are CI-only — see `SIGNING.md`. Tagging `v*` builds installers, publishes a GitHub
Release, and uploads to Cloudflare R2 (dl.cheaper.app) via `.github/workflows/release.yml`.

> **Local dev before `cheaperapp` is on npm:** `cd ../cheaper-app/cli && npm link`,
> then `npm link cheaperapp` here.

## macOS: running the dev app

Electron ships an ad-hoc-signed binary whose notarization Apple periodically
**revokes**, so recent macOS (15+/26) Gatekeeper can flag `npm start` as malware and
move `Electron.app` to the Trash. This repo self-heals: a `postinstall` hook
(`scripts/fix-electron-signature.js`) re-signs the dev Electron binary with a fresh
ad-hoc signature after every `npm install`, which clears the revoked notarization.

If it's ever still blocked (e.g. you installed with `--ignore-scripts`), run:

```bash
npm run fix-electron
# or directly:
codesign --force --deep --sign - node_modules/electron/dist/Electron.app
```

This affects local development only — distributable installers are signed +
notarized by the release workflow (see `SIGNING.md`). Bumping Electron to a current
release also reduces future revocations.
