'use strict';

const { execFileSync } = require('child_process');

exports.default = async function afterPack(context) {
  const { appOutDir, electronPlatformName } = context || {};

  // Widevine VMP signing is only needed for Windows and macOS packages.
  if (electronPlatformName !== 'win32' && electronPlatformName !== 'darwin') {
    return;
  }

  if (!process.env.EVS_ACCOUNT_NAME || !process.env.EVS_PASSWD) {
    console.log(
      '[EVS] Skipping Widevine VMP signing (EVS_ACCOUNT_NAME / EVS_PASSWD not set).'
    );
    return;
  }

  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
  console.log(`[EVS] Signing ${electronPlatformName} package at ${appOutDir}...`);
  execFileSync(pythonBin, ['-m', 'castlabs_evs.vmp', 'sign-pkg', appOutDir], {
    stdio: 'inherit',
    env: process.env,
  });
  console.log('[EVS] Widevine VMP signing complete.');
};
