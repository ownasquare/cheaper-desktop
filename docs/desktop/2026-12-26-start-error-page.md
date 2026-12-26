# The error page names its cause (spec 009 T042, FR-070, SC-011)

Written 2026-12-26 on branch `wt/ui-d`.

## What changed

* New `src/start-error.js`: a pure table of five causes. Given what the app saw, it returns one sentence, one next step and the
  log file's place written with `~` for the home folder.
* `src/brand.js`: `errorUrl(core, msg, extra)` takes an optional `extra` of `{ next, logPath }`. The next step is one more line; the
  log place stands behind a 24 by 24 px info icon, a `<details>` element, so the page still needs no script. Without `extra` the
  page is byte for byte what it was (the pinned digest of the old page still holds).
* `main.js`: records `startFacts` from its own events (a spawn error with code `ENOENT`, a failed dependency step, an exit of the
  gateway it started) and probes whether another program holds the port. On a start that does not answer it shows the cause instead
  of "The routing gateway did not respond in time."
* `scripts/test-start-error.js` (new) and `scripts/test-brand.js` (error-page check, mutation M11) carry the tests.

## The five causes, first match wins

| # | Fact the app saw | Sentence |
|---|---|---|
| 1 | the gateway could not be spawned because Python was not found | Python is missing, so the gateway could not start. |
| 2 | the install step for the gateway's parts reported an error | The parts the gateway needs could not be installed. |
| 3 | something answers on the port while no gateway of ours runs or starts | Another program is already using the connection the gateway needs. |
| 4 | the gateway the app started exited | The gateway started and stopped again right away. |
| 5 | none of the above, or a fact the table does not know | The gateway is still starting. |

Each has its own next step. Retry stays and still goes to `cheaper-retry://retry`.

## Why

The old page said the same thing for every failure and the cause lived only in a log file (finding N10 of the interface review).
The page never quotes the log: the module reads no file, and `main.js` is tested not to read the gateway log for it, so no log line,
token or stack trace can reach the page. A path is shown with `~`, and any other account's folder is masked too, so no user name is shown.

## Affects

`src/brand.js` is also used by the splash and by the exact-page trust list in `main.js`; the splash is untouched and the error page
is still not a trusted navigation target. Account, billing, prices and `upgradeAvailable` are untouched.

## Tests

* `scripts/test-start-error.js`: five facts give five different sentences; first-match order; unknown, empty and hostile facts give
  the last row; hostile log-like fields never reach the output; paths with `~`; the page markup; the wiring in `main.js`.
* `scripts/test-brand.js`: `error-page`, `fallback-exact` (the pinned digest), `main-brand-colour`, mutations M11 and M16.

## The save-report dialog (spec 009 T067, FR-090)

* `main.js` `savePdfReport`: when saving the PDF fails, the dialog "Could not save the report" now says "Choose another folder and try
  again. If the gateway is stopped, start it first." It used to print the text of the exception. The value handed back to the window is
  the fixed code `save-failed` instead of that text.
* Why: an exception can hold a path with a user name, a port or a token, and the reader cannot act on it. Same rule as the error page.
* Test: `scripts/test-start-error.js` runs the real `savePdfReport` text from `main.js` with stand-ins for Electron and a planted
  exception; the planted text is in no dialog and not in the result, and the FR-090 sentence is.
* Affects: the tray item and the `cheaper:save-pdf` bridge call; the "Start the gateway first" and cancel paths are untouched.
* Not verified: not seen in a real dialog (Electron is not run here); whether any dashboard code showed the old `reason` text was not
  searched in cheaper-app.

## Not verified

The page was not looked at in a real window (Electron is not run on this Mac). The port probe and the `ENOENT` branch run only inside
Electron's main process; their wiring is pinned by text, and the sentences by the pure tests. Pictures belong to spec 009 T061.
