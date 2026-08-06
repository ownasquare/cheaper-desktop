'use strict';
// electron-builder afterSign hook: notarize the macOS .app with Apple.
// Fully env-gated — it NO-OPS (unsigned/un-notarized build still succeeds) unless
// Apple credentials are present, so builds work without secrets during development.
//
// Provide EITHER an App Store Connect API key (preferred, CI-friendly):
//   APPLE_API_KEY (path to .p8) · APPLE_API_KEY_ID · APPLE_API_ISSUER
// OR an Apple ID + app-specific password:
//   APPLE_ID · APPLE_APP_SPECIFIC_PASSWORD · APPLE_TEAM_ID
exports.default = async function notarizing(context) {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName !== 'darwin') return;

  const env = process.env;
  const appName = context.packager.appInfo.productFilename;
  const appPath = `${appOutDir}/${appName}.app`;

  let opts = null;
  if (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) {
    opts = { appPath, appleApiKey: env.APPLE_API_KEY, appleApiKeyId: env.APPLE_API_KEY_ID, appleApiIssuer: env.APPLE_API_ISSUER };
  } else if (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) {
    opts = { appPath, appleId: env.APPLE_ID, appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD, teamId: env.APPLE_TEAM_ID };
  }
  if (!opts) {
    console.log('  notarize: skipped (no APPLE_* credentials in env)');
    return;
  }
  // Lazy-require so a dev build without the dep still runs the (skipped) hook.
  const { notarize } = require('@electron/notarize');
  console.log(`  notarize: submitting ${appName}.app to Apple…`);
  await notarize(opts);
  console.log('  notarize: done.');
};
