/** KeyPaths.js (BT-29) - where the PRIVATE update-signing key lives: a per-user folder OUTSIDE the repository. */
const os = require('os');
const path = require('path');

function signingKeyDir(platform = process.platform, env = process.env, homedir = os.homedir()) {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'MailSocket-release');
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'MailSocket-release');
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'MailSocket-release');
}

const keyFileName = (keyId) => `update-signing-${keyId}.pem`;
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

module.exports = { signingKeyDir, keyFileName, KEY_ID_RE };
