# Producing signed installers

Two separate problems — don't conflate them:

1. **Producing** the cross-OS binaries needs no certs and no local Mac/Windows/Linux
   machines. The GitHub Actions matrix (`.github/workflows/release.yml`) has one
   `build-installers` job per OS and builds `.dmg` (arm64+x64) on `macos-latest`, `.exe`
   (NSIS) on `windows-latest`, and `.deb`/`.rpm`/`.AppImage` on `ubuntu-latest` when you
   push a `v<version>` tag. Unsigned artifacts build today with zero secrets — every
   signing env var is optional and no-ops (or, on mac, is disabled outright via
   `CSC_IDENTITY_AUTO_DISCOVERY: false` + `--publish never`) when its secrets are absent,
   so a runner with no certs still produces a working local build instead of failing the
   job. All three OS's artifacts are attached to the GitHub Release; only the Windows
   `.exe` is additionally pushed to Cloudflare R2 (`dl.cheaper.app`) by the workflow —
   mac/linux artifacts are downloaded from the Release page (or built+pushed locally, see
   below) until R2 upload is wired for them too.
2. **Signing / notarizing** needs **certificates tied to your identity/org**. Those cost
   money and require identity verification, so they can't be generated in a sandbox or by
   an agent — you obtain them once and drop them in as GitHub **repository secrets**. The
   pipeline is already wired to use them: add the secrets, push a tag, get signed builds.

Nothing below blocks unsigned builds — every hook/flag is inert until its secrets exist.

---

## Dry-run test build  (no certs, no cost)

Before buying anything, produce real installers to test:

1. Push this repo to GitHub (the workflow lives at `.github/workflows/release.yml`).
2. **Actions → Release → Run workflow** (a manual `workflow_dispatch`). Leave **dry_run**
   checked (the default).
3. It builds **unsigned** `.dmg` / `.exe` / `.deb` / `.rpm` / `.AppImage` on macOS,
   Windows, and Linux runners and uploads them as **run artifacts** (download from the run
   page). **No** GitHub Release, **no** npm publish, **no** R2 upload — those are gated to
   `v*` tag pushes only.

Launch the downloads via the unsigned fallback at the bottom of this file. When you're
ready to ship for real (with whatever signing secrets you've added), bump the versions and
`git tag v0.1.0 && git push origin v0.1.0`.

---

## macOS  (Apple Developer Program — $99/yr, the only path)

**Current status: shipping unsigned for now.** The scaffolding below is wired and inert;
add the secrets after you enroll and the next tagged build notarizes automatically — no
code changes.

A Mac app must be **signed with a Developer ID + notarized by Apple**, or Gatekeeper
blocks it on every machine but the one that built it. There is no free alternative.

1. Enroll in the **Apple Developer Program** (~$99/yr).
2. Create a **Developer ID Application** certificate; export it from Keychain as a
   password-protected **`.p12`**.
3. Base64 it: `base64 -i DeveloperID.p12 | pbcopy`.
4. Create an **app-specific password** at appleid.apple.com (for notarization).
5. Add repository secrets:
   | Secret | Value |
   |---|---|
   | `CSC_LINK` | base64 of the `.p12` |
   | `CSC_KEY_PASSWORD` | the `.p12` export password |
   | `APPLE_ID` | your Apple ID email |
   | `APPLE_APP_SPECIFIC_PASSWORD` | the app-specific password |
   | `APPLE_TEAM_ID` | your 10-char Team ID |

Already wired: `desktop/package.json` sets `hardenedRuntime`, entitlements
(`buildResources/entitlements.mac.*.plist`), and an `afterSign` hook
(`buildResources/notarize.js`) that notarizes when the `APPLE_*` secrets are present and
**skips silently otherwise**. The workflow passes all five secrets to the mac runner.
**Preferred alternative — App Store Connect API key** (no Apple-ID password, cleaner for
CI). Create an API key (Users and Access → Integrations → App Store Connect API, role
*Developer*), download the **`.p8`**, and note its **Key ID** + **Issuer ID**. Add secrets:
| Secret | Value |
|---|---|
| `APPLE_API_KEY_P8` | full text contents of the `AuthKey_XXXX.p8` |
| `APPLE_API_KEY_ID` | the Key ID |
| `APPLE_API_ISSUER` | the Issuer ID |

The workflow writes the `.p8` to a temp file and sets `APPLE_API_KEY` to its path;
`notarize.js` uses the API key over the Apple-ID trio when present. (You still need
`CSC_LINK`/`CSC_KEY_PASSWORD` for the Developer ID *signing* cert — the API key only covers
*notarization*.)

## Windows  — Azure Trusted Signing  (CHOSEN + WIRED)

Cloud EV-grade signing (~$10/mo, no hardware token) that clears SmartScreen. The custom
electron-builder `win.sign` hook (`desktop/buildResources/sign.js`) signs **every** binary
in the download (app `.exe`, uninstaller, installer) via `trusted-signing-cli`, and
NO-OPS when the Azure secrets are absent (unsigned build still succeeds).

Set up once:
1. In Azure: create a **Trusted Signing account** + a **Certificate profile** (Public Trust);
   complete the org identity validation.
2. Create a **service principal** (app registration + client secret) and grant it the
   **"Trusted Signing Certificate Profile Signer"** role on the account.
3. Add repository secrets:
   | Secret | Value |
   |---|---|
   | `TRUSTED_SIGNING_ENDPOINT` | e.g. `https://eus.codesigning.azure.net` (your region) |
   | `TRUSTED_SIGNING_ACCOUNT` | Trusted Signing account name |
   | `TRUSTED_SIGNING_PROFILE` | certificate profile name |
   | `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` / `AZURE_CLIENT_SECRET` | the service principal |

The workflow installs `trusted-signing-cli` on the Windows runner only when
`AZURE_CLIENT_ID` is set, and passes all six values to the build. Nothing else to do.
(The older file-cert path — `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` for a `.pfx` — is left
wired but unused; the `win.sign` hook takes precedence.)

## Linux

No signing is required to run `.deb`/`.rpm`/`.AppImage`. Optional: GPG-sign the AppImage
or your apt/yum repo metadata for distribution integrity. Not wired (rarely needed).

---

## Cut a (signed) release

```bash
# bump cli/package.json + desktop/package.json versions to match the tag, then:
git tag v0.1.0 && git push origin v0.1.0
```

The matrix builds all installers; with the secrets above present they come out
signed + notarized (mac) and signed (win). Without the secrets, the same tag still
produces working **unsigned** artifacts — good for testing before you buy certs.

## Unsigned fallback (until certs are in place)

- **macOS:** right-click the app → **Open** → **Open** (one-time Gatekeeper override), or
  `xattr -dr com.apple.quarantine /Applications/Cheaper.app`.
- **Windows:** SmartScreen → **More info** → **Run anyway**.
