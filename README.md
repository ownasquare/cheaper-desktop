# cheaper-desktop

The **Cheaper** menu-bar / tray app (macOS · Windows · Linux) — install the
router, start/stop the gateway, run a local **savings peek**, and watch live routing.

Split out of the open-source core
([`cheaperapp`](https://github.com/ownasquare/cheaperapp)), which this app consumes as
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

> **Local dev before `cheaperapp` is on npm:** `cd ../cheaperapp/cli && npm link`,
> then `npm link cheaperapp` here.
