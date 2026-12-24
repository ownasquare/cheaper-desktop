'use strict';
// Stops electron-updater from identifying this install to GitHub.
//
// electron-updater 6.8.9 (out/AppUpdater.js 386-387 and 501-523) makes a random id, stores it in <userData>/.updaterId
// and sends it as `x-user-staging-id` with every update check. Its only use is picking who joins a staged rollout,
// which Cheaper does not use, and finding an update does not need it. Docs: docs/privacy/2026-12-24-update-check-id.md

const fs = require('fs');
const path = require('path');

// The same value for every install. It parses as a UUID and reads as 0 in isStagingMatch(), so if a release ever
// carries a stagingPercentage above 0, every install is offered it (none is silently left behind).
const SHARED_ID = '00000000-0000-0000-0000-000000000000';

// Call BEFORE the first checkForUpdates().
function anonymizeUpdater(autoUpdater, userDataPath) {
  // What is on disk: the library creates and reads the file through this method (private API, hence the header below too).
  autoUpdater.getOrCreateStagingUserId = async () => SHARED_ID;
  // What goes on the wire: public API, merged over the library's own header. The lowercase name must match exactly.
  autoUpdater.requestHeaders = { ...(autoUpdater.requestHeaders || {}), 'x-user-staging-id': SHARED_ID };
  // Remove the id an earlier version stored. A failure here must never stop the update check.
  try { fs.rmSync(path.join(userDataPath, '.updaterId'), { force: true }); } catch { /* nothing to do */ }
}

module.exports = { anonymizeUpdater, SHARED_ID };
