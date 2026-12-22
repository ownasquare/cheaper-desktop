# Desktop optional account (lane D)

Written 2026-12-21 by the lane D build thread. Status: in progress, updated with each landed trio. Nothing here was deployed, no real
account exists, no real email was sent, no real model was called, and the packaged account base is the empty string, so a shipped build shows
and does nothing account-related.

## What it does and why

Cheaper keeps working with no login. The optional account tracks the user's token-savings history (opt-in, counts only) and unlocks
paid features later. This lane is the desktop-app side: a once-only welcome screen with Skip as the default, a browser sign-in over PKCE
and a one-shot loopback listener, a device token held only in the OS keychain (Electron safeStorage), a passive tray row, the
dashboard Account bridge, and the phase 2 history sync client. The design is `account-design-final.md`; the errata
(`account-build-errata.md`) win where they differ. The contract is cheaper-web's `account-contract-v1.json`.

## Contract

`docs/account/account-contract-v1.json` is a byte-identical copy of cheaper-web `origin/dev` at 085ca8d. Its sha256 is pinned in
`scripts/test-account-contract.js` (the drift test): `85e959c877dea518c9b11b5ef0a6952cb6a6872192879fb86996887d00ae7b7f`. The earlier pin
(`66a78aa5...`, commit 985c3bd) is dead. `docs/**` is not packaged into the app, so the values the client needs at run time live in
`src/account/contract.js`, and the same test proves they equal the JSON (regexes, limits, error codes and statuses, routes, request keys,
history schema, bridge view keys).

Errata applied (A1): no billing field anywhere. The contract has no `plan`, `entitlements`, `tier` or price; the client requires only
the fields it uses and ignores extras; the bridge view never carries `tier`, `plan`, a token or a price. (A4): the device label is built by
the server; the client sends only the stored non-secret `device.id` and the `platform` enum.

## Files (this trio)

| File | Purpose |
| --- | --- |
| `docs/account/account-contract-v1.json` | the vendored contract, byte-identical |
| `src/account/contract.js` | run-time constants and the customer-safe sentence for every contract error code |
| `scripts/test-account-contract.js` | the drift test and the message table test (12 cases) |

## Tests

`node scripts/test-account-contract.js` (plain node, no Electron): pin, pin can fail, non-empty companion, no billing key, regexes and
limits, error table both directions, routes and keys, history schema, bridge keys, every contract error code has a short customer-safe
sentence of the desktop's own (the server's text is never shown), client-side outcomes, no password-like wording in the module.
Ran green through heavy-run on 2026-12-21 (12 of 12). Mutation results are listed in the final section when the mutation driver lands.

## What is not verified

Everything hosted. Real-window behaviour (see the manual checks list in the final doc revision). Mutation results for this file: pending.
