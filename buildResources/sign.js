'use strict';
// electron-builder custom Windows sign hook — Azure Trusted Signing via the
// `trusted-signing-cli` tool. electron-builder calls this once per file that needs
// signing (the app .exe, the NSIS uninstaller, and the final installer), so every
// binary in the download is signed — not just the outer installer.
//
// Fully env-gated: with no Azure credentials it NO-OPS, so unsigned builds still
// succeed (good for testing before the Trusted Signing account is set up).
//
// Required env (set as GitHub secrets, passed through in release.yml):
//   TRUSTED_SIGNING_ENDPOINT   e.g. https://eus.codesigning.azure.net
//   TRUSTED_SIGNING_ACCOUNT    your Trusted Signing account name
//   TRUSTED_SIGNING_PROFILE    your certificate profile name
//   AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET   service principal with the
//                              "Trusted Signing Certificate Profile Signer" role
const { spawnSync } = require('child_process');

exports.default = function sign(configuration) {
  const file = configuration.path;
  const e = process.env;
  const endpoint = e.TRUSTED_SIGNING_ENDPOINT;
  const account = e.TRUSTED_SIGNING_ACCOUNT;
  const profile = e.TRUSTED_SIGNING_PROFILE;
  const haveAuth = e.AZURE_TENANT_ID && e.AZURE_CLIENT_ID && e.AZURE_CLIENT_SECRET;
  if (!(endpoint && account && profile && haveAuth)) {
    console.log(`  win sign: skipped for ${file} (no Azure Trusted Signing credentials)`);
    return;
  }
  const bin = process.platform === 'win32' ? 'trusted-signing-cli.exe' : 'trusted-signing-cli';
  const r = spawnSync(bin, ['-e', endpoint, '-a', account, '-c', profile, file],
    { stdio: 'inherit', env: process.env });
  if (r.error) throw new Error(`win sign: cannot run ${bin} (${r.error.message}) — is trusted-signing-cli installed?`);
  if (r.status !== 0) throw new Error(`win sign: trusted-signing-cli failed for ${file} (exit ${r.status})`);
};
