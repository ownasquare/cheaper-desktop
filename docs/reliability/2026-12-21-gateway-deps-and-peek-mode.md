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
