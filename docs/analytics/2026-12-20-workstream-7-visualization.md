# Workstream 7 — savings-versus-cost visualizations

**Date:** 2026-12-20 · **Branch:** `wt/analytics-viz` (cut from `fix/desktop-paid-tier` @ `e85c5c2`)
**Surface:** `src/analytics.js`, `renderer/analytics.{js,css}`, `renderer/index.html`, `main.js`, `preload.js`
**Tests:** `scripts/test-analytics.js` + `scripts/test-main-analytics.js` (`npm run test:analytics`, `npm run test:main-analytics`; both chained into `npm test`)

## Why

The dashboard showed savings as one percentage and one dollar figure. A user could not see *which
model* produced *which dollar*, or the gap between what was spent and what the ceiling model would
have cost. Every chart here answers one question in under two seconds — **what did I pay, what would
I have paid, what is the gap** — and the gap is always the amber hero. Plain div bars, no charting
dependency, the existing dark tokens.

## What shipped, by commit

| # | Visualization | Needs the gateway route? |
|---|---|---|
| 1 | **Model savings waterfall** (this doc's first section) | yes — `waterfall` |
| 2 | **Reasoning-level comparison** (second section) | yes — `effortBreakdown` |
| 3 | **Savings-peek mini bars + micro bars** (third section) | **no** — existing peek data |
| 4 | **Tier-migration readiness card** (paid only; fourth section) | yes — `tierReadiness` |

## Architecture

```
gateway /analytics/v1 ──(x-cheaper-token header, 2.5s timeout, 1 MB cap)──▶ main.js gatewayGetJson
      └▶ src/analytics.js  normalize() → *View() → createPresenter().hold()   (pure, node-testable)
            └▶ IPC analytics:get ──▶ preload window.cheaper.analytics() ──▶ renderer/analytics.js (prints only)
```

* The renderer does **no arithmetic**: widths are percentages computed in `src/analytics.js`; the
  renderer clamps them to 0..100 again as defence, and escapes every gateway string.
* **Cache:** the first call waits for one fetch; afterwards `snapshot()` answers from the cached copy
  and refreshes in the background (TTL 2.5 s, one in-flight request). A dead or slow gateway never
  blocks the dashboard; after a good fetch a later failure keeps the last charts and marks them stale.
* **5 % rule:** the 3 s poll updates the numbers, but a bar's geometry is held and the bars re-animate
  only when the data behind them moved by more than 5 % (and more than half a cent). Bars animate in
  over 300 ms with a 50 ms stagger per row (`--i`), and not at all under `prefers-reduced-motion`.

## The data contract — ASSUMED, not verified

`/analytics/v1` **does not exist in the gateway yet** (`cheaper-app`, `cli/assets/gateway/app/app.py`
has `/metrics /peek /logs /report /dashboard /api/v1/*` only). Desktop validates every field and shows an
explicit state instead of a half-drawn chart: `gateway-old` (404), `unauthorized` (401/403),
`gateway-down`, `bad-shape`, and per list `unavailable` (key absent) vs `empty` (key present, `[]`).

```jsonc
{
  "waterfall":       [{ "modelId", "vendorFamily", "actualCost", "counterfactualCost", "savings",
                         "topEffortLevel" /* string|null */, "topSaving" /* number|null */ }],
  "effortBreakdown": [{ "vendorFamily", "effortLevel" /* null = vendor has no effort knob */, "spend", "savings", "callCount" }],
  "harnessPeek":     [ /* accepted, unused: 7.5 renders from the local peek result */ ],
  "tierReadiness":   [{ "vendorFamily", "fromTier", "toTier", "readyPercent" /* 0..100 */ }]
}
```

Costs are the evidence: `savings` is recomputed as `counterfactualCost − actualCost`, and a record
whose own `savings` disagrees by more than half a cent is flagged ("recomputed from the costs").

### What the gateway can and cannot supply today (read, not inferred)

* **Waterfall — can.** `decisions` rows carry served model, requested model and tokens, and
  `Metrics.logs` already prices both legs (`original_cost` / `actual_cost`). `/api/v1/reports/breakdown?dim=served`
  groups by served model but has no vendor-family or effort dimension.
* **Effort — only partly.** The table stores `requested_effort`: what the **caller asked for**, recorded
  before any injection, and `metrics.normalize_effort` **folds `xhigh`/`max` into `high`** at write time.
  The effort the router *applied* (xai opt-in injection, `x-router-effort`) is **not persisted**. So the
  gateway cannot today report xhigh, nor the router's own effort decisions. The chart is therefore
  labelled by what the data is (requested effort) and renders whatever levels the gateway sends.
* **Tier readiness — cannot.** No readiness score exists in the gateway; `fingerprints_{grok,meta,mistral}`
  are static capability tables. The card renders an explicit "not available yet" state until the gateway
  sends `tierReadiness`. No percentage is ever invented client-side.

These three are a gateway-side task (the route + an effort-applied column + a readiness score); they are
not done here.

## Waterfall (commit 1)

One horizontal bar per vendor family, label **above** the bar so it reads at 222 px. Three layers in one
percent frame: the dim **track** is the ceiling (what you would have paid), **slate** is what you paid,
**amber** is the gap. An escalation (paid more than the ceiling) draws **red** overshoot and says
“−$0.20 extra”, never “saved”. All bars share one scale, so $50 looks bigger than $5. Under each bar: the
model + effort level with the largest single saving (`claude-sonnet-4-5 · high · $7.90 saved`) — shown only
when that saving is positive. Families are ordered by dollars saved.

Decision: the spec's example reads `gpt-5.1-codex-medium · $1.40 saved`; effort is joined with ` · `
instead, because appending it to a model ID would fabricate IDs (`claude-sonnet-4-5-high`).

## Reasoning-level comparison (commit 2)

Per vendor family, one column per effort level with two vertical bars: **spend** in the family's own hue
(lighter = more effort; the hue is a number from `familyInfo`, rebuilt into `hsl()` in the renderer, never a
colour string from the gateway) and the **saving** in amber — red when that level *lost* money. Under each
column: the level, `$saved`, `$spent`. A level that spent money and saved none (`weak`) prints its `$0.00` in
red so a poor effort level is visible without reading a number. Each family has its **own scale**, because the
question is how a family's levels compare with each other, not how Claude compares with Grok.

* **No effort knob.** `effortLevel: null` means the vendor has no knob (Llama, Composer): the family collapses to
  one bar labelled `no-effort-knob`. A family that has real levels *and* some null records keeps those as
  `unset`. This null/`none` distinction is **my assumption about the contract**: the gateway's `normalize_effort`
  returns `"none"` for "caller set nothing", so `none` is a real level here and `null` is the explicit no-knob signal.
* **What the title says.** “Savings by *requested* effort”, because that is the only thing the gateway records.
  The spec's “is the learning loop's effort decision earning its keep” is **not answerable from this data**: the
  effort the router applied is not stored, and `xhigh` reaches the table as `high`. The chart shows `xhigh` only if
  the gateway one day sends it.
* **No “cost premium” claim.** The spec asks to show when xhigh saves less than its premium. The data has no premium
  (no counterfactual per effort level), so the only honest flag is “spent money, saved none / lost money”.
* **Width.** Five levels fit a 222 px card (columns share the row down to 36 px each); a sixth makes the row scroll
  sideways instead of squeezing labels. The spec's 375 px rule (“collapses to a horizontal scroll row”) is met by
  the same mechanism rather than a `max-width` media query, because a 258 px window and a 375 px one both match any
  phone-width query while their card widths differ by 117 px.

## Savings peek upgrade (commit 3)

Runs on the local peek report (`cheaper peek`), so it needs **no gateway route and no new IPC channel**: the
existing `peek:scan` handler now returns the same report plus an additive `view` (`peekView`). Per harness: name +
count, then a thin bar — amber = calls that would move to a cheaper tier, slate = the rest — with the dollars to the
**right** of the bar. “Biggest opportunities” keep their rows and gain a 4 px micro bar scaled to the *largest*
entry, so rank reads before the numbers. The annualized figure becomes a secondary line under the hero number
(“At current run rate: ~$667/yr projected”), moved out of the second card so it is not shown twice. The `/analytics/v1`
`harnessPeek` key is accepted by the validator but unused, as 7.5 specifies.

* **The count is labelled “tier moves”, on purpose.** `cheaper-app/cli/src/peek/scan.js` documents that
  `downgradable` (tier rank) and `dollarsSaved` (served model) are *different, non-nested populations*: a same-tier
  swap (`claude-opus-4` → `claude-opus-5`) saves dollars with no tier move, and a tier move can save nothing. A bare
  “10/40” beside “$4.20” is the pairing that file's `reconciling-downgradable-with-the-dollars` fix removed. So the
  row says `10/40 tier moves`, a 0 % bar can sit beside real dollars (tested), and the card note adds “dollars also
  include same-tier model swaps”.
* **Fallback.** If the main process is older (no `view`) `renderPeek` renders the original text rows unchanged.

## Tier-migration readiness (commit 4)

Small pills, most-ready first: `Claude Sonnet → Haiku: 62% ready`, `Grok 4.7 → 4.6: 41% ready`; the pill's tint is the
percentage. Plain-word tiers are capitalised (`sonnet` → `Sonnet`); versions and model ids (`4.7`, `gpt-5.1-mini`) are
printed exactly as the gateway sent them.

* **Paid only, failing closed.** The client takes a `paid()` seam. Missing, `false`, or **throwing** all give the *locked*
  card, and a free client is never sent the scores at all (tested: the snapshot JSON does not contain them). The plan is
  re-read on every snapshot, so an upgrade or downgrade applies without a restart. `main.js` implements the seam as
  `isPaidTier()`: `typeof accountView === 'function' && accountView().tier !== 'free'`. **`accountView` does not exist on
  this branch** (it is Workstream 1–2, uncommitted in another checkout when this was built), so today the card is
  *locked for everyone*. After merging the account work, confirm `accountView().tier` is the field it reads.
* **No readiness score exists in the gateway** (enumerated: `readiness`, `ready_percent` appear in no gateway file), so
  against today's gateway a paid user sees “This gateway does not report tier readiness yet.” No percentage is ever
  computed client-side.
* **Placement.** The spec puts this card next to the savings-versus-fee module (Workstream 4). That card (`#fee-card`) is not
  on this branch, so the container ships in the analytics grid, and at runtime `placeReadiness()` moves it, once, to sit
  right after `#fee-card` when that element exists. No edit to the other session's markup is needed.

## Validation

* `node scripts/test-analytics.js` — 84 behavioural tests (contract validation, geometry reconciliation,
  ordering, escalation, 5 % presenter rule, client cache/TTL/in-flight/failure states, HTML escaping, clamp,
  effort ordering / per-family scale / no-knob / unset / weak / loss / colour ramp).
* **Mutation checks** (revert-and-restore, source diffed back to the original after each): TTL ignored,
  5 % → 50 %, `>` → `>=`, sort flipped, top-saving comparison flipped, 404 mapping, record cap removed,
  escaping removed, clamp removed, stagger index removed, “extra” label removed, entry-class release removed,
  DOM-skip removed; effort: level order flipped, per-family scale → fixed, weak flag off, no-knob label forced,
  level summing → overwrite, loss flag off, hue/lightness clamp removed, stagger counter frozen; peek: count clamp,
  largest-relative scaling, annual guard, tier/status allow-lists, dollars-before-bar, entry-class release; readiness: gate inverted, fail-open on throw,
  default-open, sort flipped, pill cap, floor-vs-round, no failure-state card, move-once guard, escaping removed,
  message fallback removed — each turned its named test red (two mutants first survived, which found a missing assertion on the printed count and
  two wrong mutation anchors; fixed). One mutant (`saved` not zeroed on an escalation) was
  *equivalent* (the 0..100 clamp already zeroes a negative) and is not a test gap.
* **Rendered check** in a browser against a harness page — and, for the peek, the real `renderer/index.html` with a
  stubbed `window.cheaper` bridge (not Electron): the card is 222 px wide, bar 196 px,
  slate 57 px + amber 139 px = 196 px for a $6.20 / $21.40 row; 375 px shows labels above bars; the effort card fits
  five levels in 36 px columns at 222 px (the widest label, `medium`, needed its font reduced to 10 px to stop touching its neighbour). The
  built-in browser pane freezes CSS transitions in its first frames, so settled geometry was read back with
  `getBoundingClientRect` rather than from the early screenshot.

**Not verified:** a real gateway (none serves the route — every non-empty chart was driven by fixtures I wrote from the
assumed contract), Electron itself (`node_modules` is not installed here), the live 3 s poll and the IPC round-trip
inside the app, the paid-tier gate against a real account, and dark/light variants (the dashboard is dark-only).

## Spec items deliberately not implemented, and why

| Spec | Status |
|---|---|
| 7.9 route `/analytics/v1` in the **gateway** | not built here — different repo (`cheaper-app`) with its own parity gates; contract above is what it must return |
| 7.4 `xhigh` bars, “learning loop's effort decisions” | data not stored (see *What the gateway can and cannot supply*); chart is honestly “requested effort” |
| 7.4 “savings below their cost premium” | no per-effort counterfactual exists; flag is “spent, saved nothing” |
| 7.7 “laid out at 375 px” as a *separate* layout | one layout that already reads at 222 px; effort row scrolls when >5 levels |
| 7.2 chart colours per level “from the vendor-family palette” | family hue × lightness ramp; savings stay amber everywhere |

## Integration with the paid-tier work (done)

Workstreams 1–6 were committed on `fix/desktop-paid-tier` (`f344504`, `49e4abe`) while this was being built, so the four
analytics commits were **rebased onto `49e4abe`**. Two textual conflicts (`main.js` requires, `package.json` test chain)
were resolved by keeping both sides; `src/**` was already in `build.files`.

* **`scripts/check-account.js` failed after the rebase — baseline first.** At `49e4abe` (their tip, clean tree) it passes
  44/44; with my branch it failed exactly one check, *“preload exposes nothing else (13 total)”*: their guard pins the bridge to
  ORIGINAL + `account/subscription/upgrade`, and `analytics()` is a 14th member. I did **not** loosen it: `analytics` is now an
  explicit `ANALYTICS` allow-list entry with its own check (wired to the fixed `analytics:get` channel), and a bogus 15th
  member still fails (mutation-tested). 45/45 pass.
* **The paid-tier seam is real now.** `isPaidTier()` reads `accountView().tier !== 'free'`; `accountView()` exists at `49e4abe`
  and returns `'free'` when signed out or when the account layer is dormant (`account.enabled()` false, its default), so readiness
  is locked until the paid tier is switched on. `scripts/test-main-analytics.js` loads the real `main.js` under stubbed Electron
  against a real local HTTP gateway and proves: handler registered, token in the **header** and never the URL or the renderer, free
  → locked with no scores, a restored `saver` session → unlocked, 404 → stale charts + “does not report analytics”.

## Integration notes for the next person

* **`renderer/index.html` is not what the window loads at `e85c5c2` or `49e4abe`.** `main.js` `showWindow()` →
  `loadDashboard()` → `loadURLWithToken(dashUrl())` loads the gateway-served `/dashboard`; there is no
  `loadFile`. I found no code path that loads `renderer/index.html`. Workstreams 1–6 and this one both build
  on that file, so they are invisible to users until a decision is made about which surface the window shows.
  `docs/paid-tier/2026-12-20-desktop-paid-tier.md` reaches the same conclusion independently (the `loadFile` was replaced
  by the gateway-gated `loadURL(/dashboard)` in `c4a45bb`). Verified again at `49e4abe`: `grep -c loadFile main.js` = 0,
  positive control `grep -c loadURLWithToken main.js` = 4.
