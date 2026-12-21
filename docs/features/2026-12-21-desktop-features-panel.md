# Desktop Features panel: one switch per token-saving feature and layer

Written 2026-12-21 by the all-layers orchestrator thread. Files: `src/features.js` (main process), `renderer/features.js` and
`renderer/features.css` (panel), `main.js` (two IPC handlers and `gatewayPutJson`), `preload.js` (the `features` and `setFeature`
bridge), `renderer/index.html` (the section), `scripts/test-features.js` (plain-node tests, `npm run test:features`).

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

`scripts/test-features.js` (13 cases, plain node): grouping and counts, invalid payloads, clipping, lock reasons, error mapping, cache/stale/down,
set (path, token, body, null reset, bad id and state refused before any request), a refused change, HTML escaping, accordion and search,
disabled and busy switches, the info tip, and a static check that handlers, bridge, page and build list are all wired. Ran green on the day of
writing (`node scripts/test-features.js`); Electron itself was not launched.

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
