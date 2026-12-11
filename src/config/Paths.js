/**
 * Paths.js  (BT-23)
 * ONE place that decides where MailSocket keeps its WRITABLE state, so an installed app never writes
 * into its own install folder.
 *
 *   codeRoot()  read-only assets that ship with the code: config/default.json, client/dist, scripts, src.
 *   home()      writable state: data/, config/local.json, config/.env, backups, locks, logs, project mailboxes.
 *
 * home() resolution (first match wins):
 *   1. MAILSOCKET_HOME environment variable (absolute path, or resolved against the current folder)
 *   2. packaged app (MAILSOCKET_PACKAGED=1, or running from inside an app.asar / an Electron resources folder):
 *        Windows  %APPDATA%\MailSocket
 *        macOS    ~/Library/Application Support/MailSocket
 *        Linux    $XDG_CONFIG_HOME or ~/.config, then /MailSocket
 *   3. the repository root (development; behaviour unchanged)
 *
 * Everything is a function so tests can change the environment between calls.
 */

const os = require('os');
const path = require('path');

const CODE_ROOT = path.resolve(__dirname, '../..');

function codeRoot() {
  return CODE_ROOT;
}

function isPackaged(env = process.env) {
  if (env.MAILSOCKET_PACKAGED === '1') return true;
  if (env.MAILSOCKET_PACKAGED === '0') return false;
  return /[\\/]app\.asar([\\/]|$)/i.test(CODE_ROOT) ||
    (Boolean(process.versions && process.versions.electron) && /[\\/]resources[\\/]app$/i.test(CODE_ROOT));
}

function userDataDir(platform = process.platform, env = process.env, homedir = os.homedir()) {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'MailSocket');
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'MailSocket');
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'MailSocket');
}

/** Where the active home came from: 'env' | 'packaged' | 'repo'. */
function homeSource(env = process.env) {
  if (env.MAILSOCKET_HOME && env.MAILSOCKET_HOME.trim()) return 'env';
  return isPackaged(env) ? 'packaged' : 'repo';
}

function home(env = process.env) {
  const src = homeSource(env);
  if (src === 'env') return path.resolve(env.MAILSOCKET_HOME.trim());
  if (src === 'packaged') return userDataDir();
  return CODE_ROOT;
}

const homePath = (...segs) => path.join(home(), ...segs);
const codePath = (...segs) => path.join(CODE_ROOT, ...segs);

module.exports = {
  codeRoot,
  home,
  homeSource,
  isPackaged,
  userDataDir,
  homePath,
  codePath,
  dataDir: () => homePath('data'),
  dataPath: (...segs) => homePath('data', ...segs),
  configDir: () => homePath('config'),
  localConfigPath: () => homePath('config', 'local.json'),
  envPath: () => homePath('config', '.env'),
  defaultConfigPath: () => codePath('config', 'default.json'),
  pidPath: () => homePath('.service.pid'),
  defaultMailboxPath: () => homePath('Documentation', 'TEAM_MAILBOX.md')
};
