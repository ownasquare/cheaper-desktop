# What `cheaper desktop` hands this app

Ported 2026-12-22 from the old `wt/tray-savings` lane (commit `1c32e1b`). The other half is
`cli/src/desktop.js` in cheaper-app.

| Input | Where | Effect |
|---|---|---|
| gateway port | `~/.cheaper/desktop.json` `port` | used when `CHEAPER_PORT` is unset; 8787 if absent or invalid |
| `--login-item=on` / `off` | argv | `app.setLoginItemSettings` on macOS and Windows |

Code: `src/desktop-launch.js`, used by `main.js`. Test: `scripts/test-desktop-launch.js`
(in `npm test`).

Limits: argv reaches only a newly started process, so the login-item flag does nothing when the
app is already running. The login item and the launched window were not exercised in a built app.
