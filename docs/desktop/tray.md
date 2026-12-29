# Menu bar

## 2026-12-29: icon, figure and window width

- The icon was a placeholder download arrow and no title was ever set. It is now a "C" template image with the saved amount beside it.
- The figure is the gateway's `/metrics` `dollars.saved`, the one the dashboard shows: all recorded routed calls, `~` when not measured, `$—` when nothing is priced. Spec 008's period figure (T014, T040, T041) is still open.
- The window opens at 1280x900, clamped to the screen, so the headline cards fit in one row.
- Test: `scripts/test-tray-savings.js`. The brand registry has no Cheaper mark (`mark: null`), so the "C" is a stand-in until the owner picks one (spec 005 T031).
