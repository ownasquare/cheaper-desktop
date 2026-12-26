# Welcome panel in the flow, and the shared colour values (spec 009 T043)

Written 2026-12-26 for task T043 of `specs/009-ui-clutter-fixes` in cheaper-app (requirements FR-072 and FR-005, review items K2 and X1).

## What changed

- `src/account/welcome.js`
  - **The info panel opens in the flow.** The "i" control now sits below the lead and the grey line and above the buttons. Its panel was `position:absolute` with a fixed 7.5em height, so it dropped over the title, the text and the buttons and cut a line in the middle (review K2). It is now an ordinary block under the icon: it pushes the buttons down, covers nothing, has no fixed height and only a ceiling of `14rem` (the token panel height) with scrolling, so the text, about nine lines at the narrowest, is shown whole. `main{margin:auto}` replaces the vertical centring, so a tall page scrolls from its top instead of losing its first lines.
  - **Colours are the shared token values** (contract C3, `docs/design/ui-tokens.json` in cheaper-app). The old greys and the orange accent are gone: `bg`, `fg` (role `text`), `muted`, `card`, `accent` (green), `onaccent`, `ring` (role `focus`), per theme. `edge` is the role `muted`, not the token `line`: `line` is a quiet divider (about 1.2:1) and a control told apart only by its border needs 3:1, which is what the old page also required. An open info icon uses the token state `selected` (accent fill, on-accent mark).
  - **The script and its hash did not change.** `SCRIPT` is byte for byte what it was, so `SCRIPT_HASH` is still `sha256-So4ioTWYRhVFu6jZttmWoP2hR9bSwEML5jDHeL3t2Dg=`, the page's CSP still allows exactly that one script, and the exact-page trust in `src/account/index.js` and `main.js` (a `cheaper-welcome://` navigation is honoured only for the exact current page, from the set `buildPages()` makes) is untouched; the pages are built from the same function, so the set follows the new CSS by itself. Nothing is pinned in the app by value. The test now pins the hash literal, so a later change of the script must update that line on purpose, with the reason in its commit.
- `src/brand.js`: no change. Its page neutrals (`PAGE`: bg, card, fg, muted, light and dark) already equal the token file; the new check proves it and will fail if one drifts.
- `docs/brand/ui-tokens.json` (new): a byte copy of cheaper-app `docs/design/ui-tokens.json` taken from cheaper-app `origin/dev` (sha256 `b83cfbb0d74eacf3697212cd6ca94d29022bbd78c59e3b83d4eac8ce06a03437`). Never edit it here: change the source in cheaper-app, copy it again and change the digest in the test in the same commit.
- `scripts/test-account-welcome.js`: 22 cases (was 16). New: panel in the flow (no positioned rule, no fixed height or offset on `.tip`, `max-height:14rem;overflow:auto`, order text then info then buttons, text fits under the ceiling), a red control for each of those faults, the copy equals the source file and has the pinned digest, the token file is complete and every listed pair reaches its ratio in both themes, the page colours equal the tokens role by role, the pinned script hash. The contrast case now also covers the edge, ring and the on-accent pair.
- `scripts/test-brand.js`: new check `page-tokens` and mutations M19, M20 (a drifted dark background and a drifted light card). The scratch copy it makes now also carries the token copy.
- `scripts/mutate-account.js`: M08's anchor follows the new dark muted value (`#9a9aa4`); it still turns the contrast case red.

## Why

K2: the old panel hid the words and the buttons the person has to read before choosing. X1: the dashboard, the website and the desktop had drifted apart in colour (the desktop welcome was orange); one file with a test per repository stops that.

## Rules this follows

No new claim, price or figure: the text of the page is unchanged. The page still has one script by hash, no network, no `<input>`; Skip stays first, focused and equal in size. No billing or account shape was touched (`upgradeAvailable` is untouched).

## Tests

`node scripts/test-account-welcome.js` with `CHEAPER_CLI_DIR` set to the cheaper-app `cli` folder (the token source is read from its parent's `docs/design/`; the test fails, never skips, without it) and `node scripts/test-brand.js` (same variable; it exits 2 at once when the registry is missing). Other scripts that load `welcome.js` or `brand.js`: `test-account-skip.js`, `test-account-flow.js`, `test-account-contract.js`, `check-deeplink.js`, `test-analytics.js`, `test-start-error.js`, `test-main-analytics.js`. `mutate-account.js` is run on demand.

Run at commit `148f790` through heavy-run on the FMP (`--remote-only`, exit lines read): `test-account-welcome.js` 21 of 22 passed (the one red case is the source comparison, which cannot run on a machine that has no cheaper-app checkout: it fails and never skips); `test-account-skip.js` 34 of 34, `test-account-flow.js` 10 of 10, `test-account-contract.js` 12 of 12, `check-deeplink.js` 36 of 36. The new welcome cases were shown red on the parent commit `2ce9295` (4 of 22 red: the contrast case, the panel case, the token-colour case and the source case). The copy equals the source byte for byte (`cmp`, and the source's sha256 is the pinned one). `test-brand.js` and the source comparison of `test-account-welcome.js` need `--local`, whose queue on this Mac did not move for more than 70 minutes (one run on lane 0 since 14:13); they were not run, so `page-tokens`, M19 and M20 are `unverified` (the values were compared by reading: `PAGE` in `src/brand.js` equals the token roles bg, card, text and muted in both themes).

Not verified: how the page looks in a real window (the pictures are task T061; the smoke script needs Electron, which is not started here).
