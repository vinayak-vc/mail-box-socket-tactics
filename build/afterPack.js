/**
 * afterPack hook (BT-25): ad-hoc sign the macOS app.
 * An UNSIGNED arm64 app does not launch at all on Apple Silicon, and editing the Electron bundle breaks the
 * signature it shipped with. `codesign --force --deep -s -` (the "-" identity = ad-hoc) fixes that without any
 * certificate. It does NOT make Gatekeeper trust the app: the first browser-downloaded install still needs
 * System Settings > Privacy & Security > "Open Anyway" (updates done by the app itself do not).
 * No shell is used; every argument is a fixed string or a path electron-builder computed.
 */
const path = require('path');
const { execFileSync } = require('child_process');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  console.log(`[afterPack] ad-hoc signing ${appPath}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
  // codesign -dv prints to stderr; show it in the build log
  execFileSync('codesign', ['-dv', appPath], { stdio: 'inherit' });
};
