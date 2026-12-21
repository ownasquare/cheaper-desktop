# Desktop paid tier: account, upgrade, savings-vs-fee

Branch `fix/desktop-paid-tier` (cut from `main` at `e85c5c2`). Date: 2026-12-20.
Every change is additive; install, uninstall, gateway lifecycle, deep-link and peek
code is untouched apart from the deep-link allowlist gaining `account`.

**Where the UI lives (decided 2026-12-20): the gateway dashboard, and only there.** This repo
contributes the bridge and the main-process module; the Account tab, tier badge, Upgrade
pill, pitch line and savings-vs-fee card are in `cheaper-app`
`cli/assets/gateway/app/dashboard.html` (branch `wt/desktop-account-ui`, commits `420e2e0`,
`efa20ba`; see that repo's `docs/dashboard/2026-12-20-account-tab.md`). No local account page
exists: the copy I first put in `renderer/index.html` (f344504) was removed in `4af35c6`.

**Status: dormant by default, and not ready to ship as a live feature.** The whole
account surface (tray rows, sign-in, upgrade, polling, keychain access) is OFF unless
`CHEAPER_PAID_TIER=1` or `CHEAPER_ACCOUNT_API` is set (`account.enabled()`), because the
Own a Square backend it talks to does not exist yet (item 2 below) and a visible
"Sign in…" would always fail. To switch it on once the API ships, change the default in
`enabled()` in `src/account.js`. With the flag off a user sees the app exactly as before.

## What changed, and why

| Surface | Change | Why |
| --- | --- | --- |
| `src/account.js` (new) | `saveSession` / `loadSession` / `clearSession` / `refreshSession` over `keytar` (service `cheaper-desktop`), plus `freshSession`, `fetchSubscription`, `buildCheckoutUrl`, device sign-in, and the pure `computeComparison` | The only code that talks to the Own a Square subscription API. Tokens stay in the main process; `publicView()` is the only session shape allowed to reach a renderer. |
| `main.js` | `account` added to `DEEP_LINK_TABS`; account state; tray Account rows above the gateway rows (signed-in "Account…" goes through the existing `cheaper://account` deep link into the dashboard tab); IPC `account:*`; sign-in poll; upgrade poll (5 s, 2 min); 24 h re-validation; session restored at launch | Spec workstreams 1, 3, 5 |
| `preload.js` | Exactly three new bridge functions: `account(action)`, `subscription(opts)`, `upgrade()`. The ten original functions are unchanged. | Spec 2.3 / 3.3 |
| `renderer/index.html` | **No account code and no analytics** (account UI added in f344504, removed in 4af35c6; Workstream 7 analytics moved to the dashboard, see below). The file is retired: the window loads the gateway dashboard. It keeps only the generic family-pill metrics card. | The gateway dashboard is the only UI surface |
| `package.json` / lock | `keytar ^7.9.0` (lock: 18 existing packages lose `dev`/`peer` flags because keytar's tree promotes them to production; `cheaper` link entry 0.3.0 -> 0.4.2 from the sibling's current version); `build.files` now includes `src/**`; `check:account`, `test:account`, `test:main-account`; `npm test` runs all five scripts | `build.files` is an allowlist: without `src/**` the packaged app crashes at launch on `require('./src/account')` |
| `.github/workflows/release.yml` | One `npm test` step after `npm install`, before the build | The workflow ran **no** checks at all before; the spec's "runs alongside the other checks" had nothing to be alongside |
| `scripts/check-deeplink.js` | Allowlist regex includes `account`; asserts the window loads the gateway dashboard URL and never calls `loadFile` | Spec 8.1 |
| `scripts/check-account.js`, `test-account.js`, `test-main-account.js` (new) | Structural checks (40), `account.js` behaviour (31), `main.js` glue under a stubbed `electron` (17) | Spec 8.2, plus behavioural cover a structural check cannot give |
| `scripts/verify-account-electron.js` (new, manual) | Drives real Electron + the real gateway + the real dashboard with a stubbed keychain and Own a Square; refuses to run beside a stale gateway on its port | The one check that proves the bridge exists on the remote gateway page |

## Where the spec and the code disagreed (decisions taken)

1. **`renderer/index.html` is not loaded by the app, and that was deliberate.**
   `win.loadFile(renderer/index.html)` was replaced by the gateway-health-gated
   `loadURL(/dashboard)` in `c4a45bb`. The account UI therefore lives in the gateway
   dashboard. Electron attaches the preload to whatever page a window loads, including this
   remote-origin one: proved in real Electron (`window.cheaper` present; 14 functions at the time, including Workstream 7's `analytics()`, 13 now), so
   no gateway route (`/api/account/status`) is needed or wanted -- it would hand a local HTTP
   server a path to the keychain session. The dashboard's router falls back to Dashboard for
   an unknown hash, so the Account tab joins its `TABS` only while the bridge reports the
   paid tier enabled. Workstream 7 (savings analytics: waterfall, effort comparison, peek bars, tier
   readiness) was likewise moved out of the retired renderer into the dashboard on 2026-12-20; its
   desktop code (`src/analytics.js`, `renderer/analytics.*`, the `analytics:get` IPC, the `analytics()`
   bridge function and their tests) was removed in this repo (it remains in git history at `3abc867`).
   Its design record and assumed `/analytics/v1` contract now live in `cheaper-app`
   `docs/dashboard/2026-12-20-savings-analytics.md`.
2. **No Own a Square subscription API exists.** Searched: all 38 entries of the
   parent folder were listed; a repo-wide `grep -l` for MoneyPath / `/api/cheaper` /
   "saver plan" outside this repo hit only unrelated Clenze artifacts; `cheaper-web`'s
   `worker.mjs` says "No payments, no licences, no Stripe" and accepts waitlist
   sign-ups only. It cites `docs/pricing/2026-12-20-phase-one-waitlist.md`, which is
   not present in `cheaper-web/docs`. All URLs here are therefore assumed (table below),
   overridable with `CHEAPER_ACCOUNT_API`; responses are validated field by field and
   fail closed. **Fee mismatch:** the spec gives Team $129; `worker.mjs` says "$49 /
   ~$99 tier prices". `FEES` follows the spec and is only a fallback for a subscription
   object that carries no `priceMonthly`; reconcile before launch.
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
7. **There is no "paid for itself" claim** (reworded 2026-12-21, owner's decision). The
   estimated monthly saving is what routing already saves on the free plan, so crediting it
   to Saver would overstate the paid plan; `cheaper-web`'s pricing page makes the same point.
   `computeComparison` therefore returns `pitch: { monthly, saverFee }` with no verdict
   field (it used to carry `paysForItself`), and the dashboard words the sentence ("That is
   what routing already saves on the free plan, not what Saver adds."). The pitch needs more than 10 downgradable calls and a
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

- Desktop: `check-deeplink` 36, `check-workflows` OK, `check-account` 40, `test-account` 31, `test-main-account` 17, all passing (the Workstream 7 tests moved with their code).
- **Real Electron, 14/14** (`scripts/verify-account-electron.js`, stubbed keychain + Own a Square, real `main.js`/preload/gateway/`dashboard.html` from the `cheaper-app` worktree): the window shows `http://localhost:PORT/dashboard`; `window.cheaper` exists on that remote page with exactly the 14 expected functions; `subscription()` over real IPC returns no token; `cheaper://account` (the real `open-url` path) activates the Account pane; badge reads Free; Upgrade visible; with $480/yr in `peek.json` the fee card shows $40.00/month and the honest pitch; a real click on Upgrade opens `https://ownasquare.com/cheaper/checkout?plan=saver&accountId=...` with no token; the native `keytar` module loads inside Electron. Screenshots were inspected. The first runs failed for three reasons that were mine, not the product's: a stale expectation of 13 bridge functions, an orphaned gateway from a previous run being adopted (now refused up front and stopped on exit), and a runner queue.
- **Defect the real run found and fixed (455bee8):** a scan of zero calls rendered "$0.00" estimated savings directly beneath the dashboard's own "No dollar figure is claimed" banner. Zero calls is now "no figure".
- Mutation (scratch copies, each mutant killed by the named check): 16 + 13 + 9 + 2 on the desktop side; 13 on the dashboard tests (baseline 14 passing).
- Dashboard (in `cheaper-app`): `html.test.js` 144/144; Playwright `account.spec.js` 18/18 in `desktop-dark` and `desktop-light`.
- **Pre-existing, not caused by this work:** `tests/e2e/a11y.spec.js` fails in `desktop-light` on all four existing tabs (`color-contrast`, `#provenance > b:nth-child(2)`, the red "catalog is over 45 days old" text). Control run at the unmodified base `53727da` (no account code, marker count 0): identical rule, node and 4/4 tabs. It is time-dependent (the catalog is dated 2026-09-09). The Account scan is scoped to its own elements and asserts `color-contrast` was evaluated on them.

## Not verified

- A packaged app: the tray was never drawn or clicked in a real session (tray rows are tested under a stubbed `electron`), `keytar` was loaded but never read or written against the real keychain, and the installers and the manual platform matrix in spec 8.3 (macOS arm64/x64, Windows, Debian) were not run. Whether `electron-builder` packages `keytar` on the four CI lanes is unproven (needs a pushed `workflow_dispatch` dry run).
- Any real server: the Own a Square contract above is assumed, and another session is deciding whether web ratifies or overrides it. Do not change the prices or response shapes until it answers.
- The gateway-side `families` field (shape assumed); it belongs to `cheaper-app`.
- `npm test` through the npm wrapper (the heavy-run guard refuses it); the scripts were run directly with `node`.

## Follow-ups

- Workstream 7 now lives in the dashboard (`cheaper-app`); the bridge is back to 13 functions.
- Build the Own a Square endpoints, or replace the assumed contract with the real one; then flip `enabled()`'s default.
- Fix the dashboard's stale-catalog warning contrast in light mode (`#provenance > b`), or refresh `model_prices.json`; it fails `a11y.spec.js` today.
- `cheaper-app`: add the `families` field to `/metrics` if the vendor-family pills are wanted.
- Merge the `cheaper-app` branch (`wt/desktop-account-ui`) after the pricing contract is settled; it is unpushed, and its worktree is still on disk until then.
