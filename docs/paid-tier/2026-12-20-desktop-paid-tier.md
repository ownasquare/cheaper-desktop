# Desktop paid tier: account, upgrade, savings-vs-fee

Branch `fix/desktop-paid-tier` (cut from `main` at `e85c5c2`). Date: 2026-12-20.
Every change is additive; install, uninstall, gateway lifecycle, deep-link and peek
code is untouched apart from the deep-link allowlist gaining `account`.

## What changed, and why

| Surface | Change | Why |
| --- | --- | --- |
| `src/account.js` (new) | `saveSession` / `loadSession` / `clearSession` / `refreshSession` over `keytar` (service `cheaper-desktop`), plus `freshSession`, `fetchSubscription`, `buildCheckoutUrl`, device sign-in, and the pure `computeComparison` | The only code that talks to the Own a Square subscription API. Tokens stay in the main process; `publicView()` is the only session shape allowed to reach a renderer. |
| `main.js` | `account` added to `DEEP_LINK_TABS`; account state; tray Account rows above the gateway rows; IPC `account:*`; sign-in poll; upgrade poll (5 s, 2 min); 24 h re-validation; session restored at launch | Spec workstreams 1, 3, 5 |
| `preload.js` | Exactly three new bridge functions: `account(action)`, `subscription(opts)`, `upgrade()`. The ten original functions are unchanged. | Spec 2.3 / 3.3 |
| `renderer/index.html` | Tier badge, Upgrade button, pitch line, `#account` section, savings-vs-fee card; metrics card renders whatever `by_tier` keys the gateway sends, falling back to the original H / S / O card for an old gateway | Spec workstreams 2, 4, 5 |
| `package.json` / lock | `keytar ^7.9.0`; `build.files` now includes `src/**`; `check:account`, `test:account`, `test:main-account`; `npm test` runs all five scripts | `build.files` is an allowlist: without `src/**` the packaged app crashes at launch on `require('./src/account')` |
| `.github/workflows/release.yml` | One `npm test` step after `npm install`, before the build | The workflow ran **no** checks at all before; the spec's "runs alongside the other checks" had nothing to be alongside |
| `scripts/check-deeplink.js` | Allowlist regex now includes `account`; asserts the renderer has an `#account` anchor | Spec 8.1 |
| `scripts/check-account.js`, `test-account.js`, `test-main-account.js` (new) | Structural checks (40), `account.js` behaviour (28), `main.js` glue under a stubbed `electron` (14) | Spec 8.2, plus behavioural cover a structural check cannot give |

## Where the spec and the code disagreed (decisions taken)

1. **`renderer/index.html` is not loaded by the app.** `main.js` loads the
   gateway-served `/dashboard` page (`loadDashboard()` -> `dashUrl()`); nothing calls
   `loadFile` and `renderer/` is only listed in `build.files`. The renderer work
   is implemented as specified and verified in a browser against a stubbed
   `window.cheaper`, but **users will not see it until the window loads it or the
   gateway dashboard (`cheaper-app/cli/assets/gateway/app/dashboard.html`) adopts the
   same markup**. The tray rows, IPC, polling and notification do work today.
   `cheaper://account` is allowlisted and sets `#account` on whatever page is loaded;
   the gateway dashboard has no such route yet.
2. **No Own a Square subscription API exists in any sibling repo.** `cheaper-web`
   is "phase one: a waitlist, nothing else". All URLs are assumed (table below) and
   overridable with `CHEAPER_ACCOUNT_API`. Responses are validated field by field and
   fail closed.
3. **The spec has no sign-in flow**, yet `saveSession` needs a first token. Sign-in
   uses an RFC 8628-shaped device flow (no tokens in URLs, no deep-link changes).
4. **Refresh failure.** The spec says clear the session on any refresh failure.
   That signs a user out every time a laptop wakes offline, so only a definitive
   rejection (400/401/403) clears; network errors, 5xx and malformed replies keep the
   login and retry (24 h timer, next launch, next poll).
5. **"Original seven" bridge functions is wrong; there are ten** (`status`,
   `installAll`, `uninstallAll`, `startGateway`, `stopGateway`, `port`, `token`, `peek`,
   `openExternal`, `onChanged`). `check-account.js` asserts the real ten + three.
6. **Upgrade polling starts when the checkout opens**, not "after the browser
   closes": the OS gives no signal for that.
7. **The "paid for itself" sentence is conditional.** It appears only when the user's
   estimated monthly savings are at least the $19 Saver fee; below that the pitch shows
   the savings figure alone. The pitch needs more than 10 downgradable calls and a
   positive saving. Monthly savings is the peek window rescaled to 30 days
   (all-history: annualized / 12), labelled as an estimate.
8. **`keytar` is a native module.** The repo already ruled out one native dependency
   (`better-sqlite3`, see the `savePdfReport` comment) on packaging grounds, and `keytar`
   is archived upstream. It is required lazily inside `try/catch`: if it cannot load,
   the session lives in memory for that run only (`persisted: false`, shown in the UI)
   and a refresh token is never written to a plain file. Electron's built-in
   `safeStorage` would avoid the native dependency; not chosen because the spec names
   keytar and a check asserts it.

## Assumed API contract (UNVERIFIED against a server)

Base `https://ownasquare.com` (override `CHEAPER_ACCOUNT_API`; plain `http` is refused
except for localhost, because the refresh token is a bearer credential).

| Call | Request | Success body |
| --- | --- | --- |
| `POST /api/cheaper/device` | `{client}` | `{deviceCode, userCode, verificationUrl, interval, expiresIn}` |
| `POST /api/cheaper/token` | `{grant_type:'device_code', device_code}` or `{grant_type:'refresh_token', refresh_token}` | `{accountId, email, tier, expiresAt, refreshToken, accessToken}`; pending = 428 or `authorization_pending`; rejected = 400/401/403 |
| `GET /api/cheaper/subscription` | `Authorization: Bearer <accessToken>` | `{tier, status, renewsAt, priceMonthly}` |
| browser `/cheaper/checkout` | `?plan=saver&accountId=<id>&source=desktop` | n/a (opened in the OS browser) |

## Validation (all run locally, Node 20.19.4)

- `node scripts/check-deeplink.js` 35/35, `check-workflows.js` OK, `check-account.js` 40/40, `test-account.js` 28/28, `test-main-account.js` 14/14.
- Red-green-red: 16 mutants against `account.js` / `main.js` / `preload.js` / `package.json` / renderer / workflow (first round) and 13 against the `main.js` glue (second round), each killed by the named check; baselines green. Mutations ran in a scratch copy.
- Renderer driven in the in-app browser against a stub bridge: free + peek (pitch, fee card, Upgrade), paid (net-positive, no Upgrade), signed out (Sign in), celebration, legacy `by_tier` shape (H / S / O kept), new shape with `families` (hostile colour value dropped, HTML in `reason` escaped).

## Not verified

- Electron itself: no `node_modules` here, so the app was never launched, the tray never drawn, `keytar` never loaded against a real keychain.
- Any real server (contract above is assumed), the Windows/Linux/macOS installers, the manual platform matrix in spec 8.3, and whether `electron-builder` packages `keytar` correctly on the four CI lanes (the lockfile was updated with `--package-lock-only --ignore-scripts`).
- The gateway-side `families` field (shape assumed `{key: {label?, bg?, fg?}}`); it belongs to `cheaper-app`.
- `npm test` through the npm wrapper (the heavy-run guard refused it); the five scripts were run directly with `node`.

## Follow-ups

- Decide where the account UI lives (gateway dashboard in `cheaper-app`, or make this window load a local page) — see item 1.
- Build the Own a Square endpoints, or replace the assumed contract with the real one.
- `cheaper-app`: add the `account` hash route and the `families` field to `/metrics`.
