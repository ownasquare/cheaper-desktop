# Gateway dependencies and peek.json mode (2026-12-21)

Thread: reliability-gc (the cheaper-app readiness audit, gaps G06 and G07). The cheaper-app side, the
audit's evidence tags and the other fixes are in `cheaper-app/docs/reliability/2026-12-21-reliability-and-storage-hardening.md`.

## What changed

- `src/gateway-deps.js` (new) and `main.js::spawnGatewayProcess`. The app used to run
  `python -m pip install -r requirements.txt --quiet --break-system-packages` on EVERY gateway start with
  its output discarded. It now runs `ensureDeps`: (1) probe `import fastapi, uvicorn, httpx` and run nothing
  when it passes; (2) otherwise a plain `pip install -r`; (3) only if that fails, retry with the PEP 668
  override and report that it was needed; (4) if neither works, log the tail of pip's own message
  (at most 300 characters) and carry on, so uvicorn reports what is actually missing. It is async, and
  `stopGateway()` cancels it through the returned handle's `kill()`.
- `main.js::refreshPeek` writes `~/.cheaper/peek.json` at mode 0600 and tightens an older 0644 copy
  (the mode argument only applies when a file is created). The cheaper-app side redacts credential-shaped text
  from the prompt snippets the report carries.

## Why

Observed in `main.js` at `23e4090`: the unconditional `--break-system-packages` call with `stdio: 'ignore'`,
and a `writeFileSync` of the peek report with no mode. A silent, unpinned install into the user's own
interpreter at every launch can break their other Python tools and fails invisibly offline; the CLI's own
`installGatewayDeps` already did it in the right order (plain first, override on failure).

## What it affects

Every desktop launch (one cheap import probe instead of a pip run) and the first launch on a machine
without the dependencies (a plain install first). `requirements.txt` still has lower bounds only and no
hashes: a pinned, hashed private virtualenv is the fuller fix and is not built here.

## Tests

`scripts/test-gateway-deps.js` (new, added to `npm test`): pip is never run when the imports resolve (three
starts, three probes, zero pip calls); a missing dependency gets a plain install with no override flag; the
override is tried only after the plain install fails and the result says so; a double failure is a bounded
message and no throw; a python that cannot run is reported once; `kill()` stops the running child and any
later step; and two source checks on `main.js` (no pip spawn or override flag, `peek.json` written 0600 and
tightened).

## Not verified

Nothing here ran a real pip, a real Python or the Electron app: the app was not launched and no installer
was built. `package.json`'s `npm test` chain was extended but the whole chain was not run.

## G38 - the gateway the desktop starts now has a log

**What changed.** `src/gateway-log.js` (new) and `main.js::spawnGatewayProcess`. uvicorn used to run with
`stdio: 'ignore'`, so a failed start (a missing dependency, a taken port) left the tray at "stopped" with
nothing to read. Its stdout and stderr now go to `~/.cheaper/desktop-gateway.log`: opened for append at
0600 (an older 0644 copy is tightened), the parent's copy of the descriptor is closed after the spawn, and a log
that cannot be opened degrades to the old `ignore`. uvicorn is also started with `--no-access-log`: its
access log prints the request line including the query string, and the dashboard is opened as
`/dashboard?token=<secret>`, so an access log in a file would be a token log. This is the same reason
`cheaper-app/cli/src/gateway.js` passes the flag. `cheaper maintenance` trims this file in place past 5 MiB.

**Why.** Observed in `main.js` at `23e4090`: both the pip step and uvicorn were spawned with `stdio: 'ignore'`
(the audit's G38); the CLI-started gateway already wrote a 0600 `gateway.log`.

**Tests.** `scripts/test-gateway-log.js` (new, added to `npm test`): created under a missing folder and
appended to on reopen; 0600, and an older 0644 file tightened; an unopenable path is `ignore` and never throws;
stdout and stderr share one descriptor and `release()` closes the parent's copy; `main.js` names the log,
passes `--no-access-log` and uses the log's stdio for the uvicorn spawn.

**Not verified.** No real uvicorn was started and the Electron app was not launched.

## G07, second half: `peek.json` keeps no prompt text

**What changed.** `refreshPeek` in `main.js` no longer serialises the live scan report. It calls
`src/peek-disk.js` (`writeReport`), which drops every `text`, `prompt` and `snippet` key at any depth and writes
a 0600 temp file that is renamed over `~/.cheaper/peek.json` (so a reader never sees half a file, and an older
0644 copy is replaced). The window's own Peek view and the `peek:scan` IPC still print the snippets: they read
the live, in-memory report, which this change does not touch.

**Why.** The snippet was the one place Cheaper kept prompt text after classifying it, product copy says it
"classifies prompt text only", and nothing reads it from the file: the dashboard's opportunity rows show the
route, the saving, the source and the reason. The same change in cheaper-app (`cli/src/peek/persist.js`)
writes the CLI's copy, scrubs files older builds wrote, makes `cheaper doctor` report them and removes the file
on uninstall. The desktop module mirrors the CLI's instead of requiring it because the desktop loads whichever
CLI build it finds and an older one has no such module.

**Tests.** `scripts/test-peek-disk.js` (new, in `npm test`): the canary is in the live report; every nested
prompt key is dropped and no other value is; the input is not mutated; the file holds no canary, is 0600 and
replaces an older 0644 copy; no temp file survives a failed write; `main.js` writes through the module and no
longer serialises the report itself.

**Not verified.** The Electron app was not launched. A CLI build older than this change keeps writing its own
copy (with snippets) when `cheaper launch` runs it; the maintenance pass of a current CLI strips that file.

## G25: a gateway this app did not start is used, not raced

**What changed.** New `src/gateway-external.js` (`createExternalGateway`). When the gateway the app spawned
exits, `main.js` now calls `externalGw.claim()`: a `/healthz` probe with the app's own identity check
(`isOurGateway`, not "something answered"). If a Cheaper gateway is already on the port (the CLI's login item,
or a hand-run `cheaper gateway start`), it is remembered and watched every 10 s; `isGatewayUp()` counts it, the
tray reads `Gateway: running (started outside this app)` and its Stop item is disabled, and `stopGateway()`
returns without signalling anything (the app never stops a process it did not start; the login item would only
restart it). When the watched gateway misses two probes in a row the app starts its own. One slow answer does
not count as a loss.

**Why.** Observed in `main.js` at `b9f7e9d`: the app adopted only a process named in its own
`desktop-gateway.pid`. With the CLI's gateway already bound to 8787 it spawned a second uvicorn that died on
"address already in use", `gateway` went back to `null` and the tray read "stopped" beside a healthy gateway
(readiness gap G25, inferred by the audit and not run; this change was proven with fakes, not a real port race).

**Decision, and what is left.** The spawn stays first and the claim comes after the exit, because the account
layer pins "the gateway starts before the window" (`test-account-skip.js`, G3 and G1): a first attempt that
probed before spawning delayed the spawn behind the window and turned those two tests red, which is why this is
shaped as it is. The price is one short-lived uvicorn per launch that loses the port race; this change makes it
harmless, it does not make it vanish. Still open under G25: the two supervisors run different builds (the
app's bundled gateway versus `~/.cheaper/gateway`) and whichever binds first decides which code serves; there
is still no shared pid record, and no login item for the desktop.

**Tests.** `scripts/test-gateway-external.js` (new, in `npm test`): claim, no claim (nothing there, or a
probe that throws), overlapping claims share one probe, one missed probe is not a loss and two are (`onLost`
fires once and the watcher stops), `release` is silent, a probe that finishes after `release` changes nothing,
the timer is `unref`'d; and `main.js` wiring: `startGateway` still spawns synchronously and stands down for a
claimed gateway, the exit handler claims, `stopGateway` leaves a claimed one alone, the tray says so.

## G36: the peek scan runs in its own process

**What changed.** `refreshPeek` (start-up and every 180 s) no longer scans on the Electron main thread. New
`src/peek-refresh.js` (`createPeekRefresher`) starts `src/peek-refresh-child.js` with `ELECTRON_RUN_AS_NODE`,
the way `runCli` already runs the bundled CLI; the child runs `scan({})` and writes `peek.json` itself through
`peek-disk.js`, so no report crosses a pipe and the main thread only reads an exit code. One scan at a time (a
tick that finds one running is skipped), a 5 minute deadline that kills the child without scanning inline, low
priority, and a fallback: exit 1 or 3, a spawn error or a throwing spawn mean the child cannot run, so the app
falls back to the old in-process scan (`refreshPeekInProcess`) once and stays on it. Exit 2 (the scan itself
failed) is retried at the next tick.

**Why.** Observed: `scan({})` has no time bound and reads up to 300 files per harness; run synchronously on the
main thread it stalls the tray, the IPC handlers and the gateway health poll for as long as it takes. Not
measured: how long it takes on a large corpus, so the size of the stall is unknown.

**Affects.** `test-account-removal.js` now masks the tree's own absolute path in its fingerprint: the peek child
is a spawn of a script inside the tree, and the removal test compares three copies of the tree whose paths
differ; without the mask the comparison reads a path as behaviour. The on-demand `peek:scan` IPC (the Peek tab)
still scans in the app, because the window waits for its answer.

**Tests.** `scripts/test-peek-refresh.js` (new, in `npm test`): the spawn arguments and environment, no overlap,
exit 2 retried, the deadline kills and does not fall back, every "cannot run" outcome falls back once and then
stays, an external signal does not, one outcome per child; the real child script under plain node writes the
report with no prompt word in it at 0600, exits 2 when the scan throws and 3 when the engine cannot be loaded;
`main.js` hands the scan to the child.

**Not verified.** Anything under Electron: the child was run under plain node, so `ELECTRON_RUN_AS_NODE` and
reading `src/peek-refresh-child.js` from inside `app.asar` in a packaged build were not exercised; the fallback
exists for exactly that, and a packaged build is the check. The 300-file cap that silently truncates totals for
heavy users is a separate finding and is not changed.
