# Desktop Features panel: one switch per token-saving feature and layer

> **2026-12-26 (spec 009, T041):** the `renderer/` folder this page describes was never loaded by any window and has been deleted, together with the tests that only tested it. The main-process halves (`src/analytics.js`, `src/features.js`, their IPC handlers and the preload bridge) are unchanged and still tested. Read the page-side parts below as history. See `docs/desktop/2026-12-26-renderer-removed.md`.

Written 2026-12-21 by the all-layers orchestrator thread. Files: `src/features.js` (main process), `renderer/features.js` and
`renderer/features.css` (panel), `main.js` (two IPC handlers and `gatewayPutJson`), `preload.js` (the `features` and `setFeature`
bridge), `renderer/index.html` (the section), `scripts/test-features.js` (plain-node tests, `npm run test:features`).

## Where this panel is shown today (update 2026-12-22)

**The desktop window shows the gateway's own `/dashboard`, not this panel.** `main.js` `loadDashboard()` calls
`loadURLWithToken(win.webContents, dashUrl(tab))`, which loads `http://localhost:<port>/dashboard` with the dashboard token as a header. Nothing in
`main.js`, `preload.js` or `src/` calls `loadFile(` or names an `index.html`, so `renderer/index.html` (and with it `renderer/features.js`, `renderer/features.css`
and the `src/features.js` list the panel reads) ships in the bundle but is **not loaded by the window**. The main-process half (`features:get`,
`features:set` and the preload bridge) is still registered and tested, ready for a window that loads the renderer page; no window does today.
The feature switches people actually use in the desktop app are the Features tab of the gateway dashboard (`cheaper://features` lands on it; see
`2026-12-21-feature-evidence.md`).

Consequence for **savings profiles** (the Speed / Balanced / Quality radio group, `cheaper-app` `docs/feature-toggles/2026-12-22-savings-profiles.md`):
the control is built into the gateway's `dashboard.html`, so it reaches the desktop app with **no desktop change**, and a gateway older than that
change shows neither the control nor a profile. The Features panel in this repo has no profile control and was not given one. If someone starts
loading `renderer/index.html` in the window, the premise test below goes red and the profile control then needs a desktop port.

What was run versus inferred: the `loadFile(` / `index.html` absence and the `loadURLWithToken(win.webContents, dashUrl(` line are **observed**
(read from `main.js`, `preload.js` and every `.js` file under `src/` at desktop `d927c34`, and pinned by a test). That the radio group lives in
`dashboard.html` is **inferred** from the cheaper-app design and doc (that file is not in this repo and was not opened here). That the running Electron
app shows the dashboard is **inferred** from the code; Electron was not launched.

## What it does, and why

The owner's requirement is that every token-saving layer has a toggle in the desktop UI and in the web admin UI, so a layer is never
live without an operator being able to see it and switch it. The gateway (`cheaper-app`) already owns the registry: `GET /api/v1/features`
lists every feature (`id`, `label`, `group`, `summary`, allowed `states`, current `state`, `wired`, `live`, `editable`, `locked_by`, `proof`,
`docs`) and `PUT /api/v1/features/<id>` with `{"state": "off|shadow|on"}` (or `null` to return to the environment) changes one. This panel is
a client of that API and nothing else: it holds no list of features, so a layer added to the gateway's `layer_catalog.py` appears here with
its own Off / Shadow / On switch and no desktop release.

## How it behaves

- **Validation.** `viewOf` checks the payload field by field; a list the gateway did not send in the expected shape is "unavailable", never a
  half-drawn panel. Unknown states are dropped, strings are clipped, every string is escaped on print.
- **The gateway decides what can change.** The switch is enabled only when the gateway reports `editable` (wired, live, not locked by the
  kill switch). A disabled switch carries the reason as its tooltip ("Not wired into the gateway yet", "Read once when the gateway starts",
  "Locked by CHEAPER_LAYERS_DISABLE"). Free-versus-paid gating is not decided here: the billing contract belongs to `cheaper-web`.
- **Convenience.** Groups are accordions with only the first open; a search box opens every matching group; the long "what is proven" text sits
  behind an info button with a fixed-height scrolling tip; the polled list refreshes every 5 s and keeps what is open.
- **Reliability.** The main process caches the last good list for 2 s, serves it marked stale when the gateway stops answering, and says
  "gateway not running" when it never answered. A refused change shows the gateway's reason and does not claim success.
- **Security.** The PUT carries the header `x-cheaper-admin: 1` (the gateway's CSRF guard) and the dashboard token as a header, never in a URL.
  The renderer can only call the two IPC handlers; the feature id is checked against `[A-Za-z0-9_.-]+` before a request is made.

## Tests

`scripts/test-features.js` (**21 cases**, plain node, no Electron, no network). The first 14 (the original count here said 13, which was already stale:
the contrast case added by the correction below made it 14): grouping and counts, invalid payloads, clipping, lock reasons, error mapping,
cache/stale/down, set (path, token, body, null reset, bad id and state refused before any request), a refused change, HTML escaping, accordion and
search, disabled and busy switches, the info tip, a static check that handlers, bridge, page and build list are all wired, and the contrast pairs.

**Added 2026-12-22 (7 cases, the savings-profile tolerance block).** The gateway (cheaper-app) now adds a top-level `profile` object to
`GET /api/v1/features`, a per-row `profile_state` (`"on"`, `"shadow"` or null) and the row `source` value `"profile"`. This panel reads none of them;
these cases keep it tolerant of them, so a gateway that sends them never breaks the panel or its counts. They read
`scripts/fixtures/features_payload_profile.json`, a byte copy of cheaper-app's `cli/assets/gateway/tests/fixtures/features_payload_profile.json`
(real gateway output in five states: `shipped_default`, `default`, `applied_exact`, `custom`, `paused`; 28,156 bytes, sha256 `994a32b5e4da...`;
copied 2026-12-22 from the cheaper-app worktree `savings-profiles-91dbdf` at its commit `c8f99d50`, byte-identical when checked just before the push; whether
that commit is on cheaper-app `origin/dev` yet is unverified). The tests assert only shape and rows, never the profile's wording (`note`,
`status.text`), which the server owns. To refresh the copy, re-copy that file and run the test.

- every state passes `viewOf` as `ok` with the counts its rows imply (hand-written known answers, plus counts derived from the raw rows), identical to
  the same payload with `profile` and every `profile_state` removed, and also through `createClient.snapshot`;
- `source: "profile"` (7 characters) survives the 20-character clip in `itemOf`, and `rowHtml`/`listHtml` print the same markup for it as for
  `"default"` and for a row with `profile_state: "on"` as for one without (the renderer does not print `source` or `profile_state`);
  a button is disabled exactly when the gateway says the row is not editable, and the kill-switch note follows `kill_switch` (the `paused` state);
- a hostile `profile` (not an object, an array, 2 MB strings, cyclic, 5,000 levels deep, a getter that throws, a hostile `toString`) cannot break
  `viewOf` or the client, and hostile row-level `profile_state` and `source` values change no count and reach the page unescaped nowhere;
- **premise: the window shows the gateway dashboard.** `main.js` contains `loadURLWithToken(win.webContents, dashUrl(`, and no `loadFile(` call or
  `index.html` name exists in `main.js`, `preload.js` or any `.js` file under `src/` (with positive controls: the same search finds
  `loadURLWithToken(` and a known string in `src/`). If this goes red, someone started loading `renderer/index.html` and the profile control needs a
  desktop port (spec section 7.1 of the savings-profiles design);
- **premise: `DEEP_LINK_TABS` in `main.js` includes `features`** (parsed from the source, with positive controls). The behavioural deep-link test is
  `scripts/test-deeplink-features.js`; this one only pins the allowlist entry beside the profile work.

**Ran 2026-12-22** through heavy-run (`--remote-only`, on FMP-2022-1; the `--local` queue had 13 or more runs ahead) with explicit paths, at desktop
`8269cc2`: `node scripts/test-features.js` printed 21 `ok` lines and `all features tests passed` (exit 0); `node scripts/check-deeplink.js` printed
`all 43 deep-link checks passed` (exit 0, with `.github/` checked out so its CI rows ran). **Red-green-red**, in scratch copies of the tree: the
unmutated copy stayed at 21 ok, and eight planted defects each turned their named test red (a `viewOf` that rejects a payload carrying `profile`;
`source` clipped to 5 characters; `itemOf` dropping a row that carries `profile_state`; `viewOf` reading `payload.profile.version` unguarded;
`itemOf` copying `profile_state`; `main.js` loading `renderer/index.html` in place of the dashboard URL; a `loadFile(` call under `src/`; `features`
dropped from `DEEP_LINK_TABS`). Not run: Electron, the gateway dashboard's Features tab, and the profile control itself (it is not in this repo). No
defect was found in `src/features.js` or `renderer/features.js`.

## What it touches

New: `src/features.js`, `renderer/features.js`, `renderer/features.css`, `scripts/test-features.js`. Edited: `main.js`, `preload.js`,
`renderer/index.html`, `package.json` (the `test` chain and `test:features`). The build already ships `renderer/**` and `src/**`.

## Contrast and states (2026-12-21 correction)

Rendering the real `index.html` with a stubbed bridge and auditing every text node showed the panel failing in locked and not-wired rows: the row was dimmed with
`opacity .7` and the page-wide `button:disabled{opacity:.5}` stacked on it, so the selected label was 2:1, the buttons 2.9:1 and the summaries, proof text and info
button about 3.3:1. `renderer/features.css` no longer dims the row; a disabled or busy button keeps full strength when it is the selected one and fades to .55 when it
is not (5.23:1 measured), and hover and a 2px amber keyboard focus ring were added. The desktop app has one theme (dark); no light palette exists, so none was added.
After the fix all 53 text items in the panel measure at least 5.23:1 and the selected states at least 8.04:1. `scripts/test-features.js` pins the app palette pairs
(computed from `:root` in `index.html`) and the rules; against the unfixed stylesheet it fails. Not verified: a running Electron window (the check used the
renderer in a browser with a stubbed bridge). Seen and left alone: the "Last 30 days" select further down the page is a white native control on the dark page.
