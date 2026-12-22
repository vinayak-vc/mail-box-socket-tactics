/**
 * updaterGlue.js  (BT-26) - connects the Updater core (src/update) to the Electron app: schedule, dialogs,
 * progress, and the hand-over to the detached install helper. UI is native dialogs (plain text only, never HTML).
 */
const fs = require('fs');
const path = require('path');
const { Updater } = require('../src/update/Updater');
const { launchHelper, runningAppBundle, canWriteDir } = require('../src/update/InstallScripts');
const { stopLauncherProcesses } = require('./McpLauncher');
const appSettings = require('./settings');

const FIRST_CHECK_MS = 20 * 1000;
const EVERY_MS = 6 * 60 * 60 * 1000;

function detectPlatform() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  return null; // linux: not shipped yet
}

function readUpdateConfig(codeRoot) {
  try { return JSON.parse(fs.readFileSync(path.join(codeRoot, 'config', 'update.json'), 'utf8')); } catch (_) { return {}; }
}

/**
 * @param {{ app, dialog, getWindow: ()=>any, codeRoot: string, home: string, noUpdate: boolean, quitApp: ()=>void,
 *           onStatus: (text:string)=>void, log: Function }} o
 * @returns {{ checkNow: (manual?: boolean)=>Promise<void>, updater: Updater }}
 */
function start(o) {
  const { app, dialog, getWindow, codeRoot, home, noUpdate, quitApp, onStatus, log } = o;
  const updater = new Updater({ appVersion: app.getVersion(), platform: detectPlatform(), config: readUpdateConfig(codeRoot), home });
  const postponed = [];
  let busy = false;       // a download / install is running
  let dialogOpen = false; // an update prompt is on screen: a second check must not stack another one on top of it
  // "Skip this version" is remembered across restarts (a plain "Later" only lasts until the app restarts)
  const skipped = () => appSettings.load(home).skippedVersions;
  const skipVersion = (v) => { const s = appSettings.load(home); appSettings.save(home, { ...s, skippedVersions: [...s.skippedVersions, v] }); };

  const writeLastCheck = () => {
    try {
      fs.mkdirSync(updater.updatesDir(), { recursive: true });
      fs.writeFileSync(path.join(updater.updatesDir(), 'last-check.json'), JSON.stringify({ ...updater.lastCheck, channel: updater.channel, appVersion: app.getVersion() }, null, 2));
    } catch (_) { /* best effort */ }
  };
  const progress = (v) => { const w = getWindow(); if (w && !w.isDestroyed()) w.setProgressBar(v); };
  const box = (opts) => {
    // With the window hidden in the tray a parentless dialog can open behind other windows: bring the app forward first
    try { app.focus({ steal: true }); } catch (_) { /* not supported on this platform */ }
    return dialog.showMessageBox(getWindow() && getWindow().isVisible() ? getWindow() : undefined, opts);
  };

  async function install(manifest) {
    if (busy) return; // two installs at once would race on the same installer file
    if (!app.isPackaged && !process.env.MAILSOCKET_UPDATE_ALLOW_DEV) {
      await box({ type: 'info', message: 'Updates are installed only in the packaged app.', detail: 'You are running MailSocket from source.', buttons: ['OK'] });
      return;
    }
    busy = true;
    onStatus(`Downloading update ${manifest.version}...`);
    updater.on('progress', ({ received, total }) => {
      progress(received / total);
      if (total > 0) onStatus(`Downloading update ${manifest.version} (${Math.min(100, Math.round((received / total) * 100))}%)`);
    });
    try {
      const file = await updater.download(manifest);
      progress(-1);
      // Re-verify right before running it (closes the gap between download and execution)
      const again = updater.verifyInstaller(file, manifest);
      if (!again.ok) throw new Error(`installer changed on disk: ${again.error}`);

      const platform = updater.platform;
      const workDir = path.join(updater.updatesDir(), manifest.version);
      let launchArgs;
      if (platform === 'windows') {
        const installDir = path.dirname(process.execPath);
        launchArgs = { platform, workDir, pid: process.pid, installerPath: file, installDir,
          newExe: path.join(installDir, manifest.appFileName), oldExe: process.execPath };
      } else {
        const oldApp = runningAppBundle(process.execPath);
        if (!oldApp) throw new Error('cannot locate the running .app');
        const destDir = path.dirname(oldApp);
        if (!canWriteDir(destDir)) {
          await box({ type: 'warning', message: 'MailSocket cannot update itself here.', detail: `The folder ${destDir} is not writable for your user. Move MailSocket to a folder you can write to (for example ~/Applications) or reinstall from the new download.`, buttons: ['OK'] });
          return;
        }
        launchArgs = { platform, workDir, pid: process.pid, installerPath: file, oldAppPath: oldApp, destDir, newAppName: manifest.appFileName };
      }
      stopLauncherProcesses(home); // agents' MCP processes hold the app binary open on Windows; they restart on their own
      launchHelper(launchArgs);
      onStatus('Installing update, restarting...');
      quitApp(); // before-quit stops the broker cleanly; the helper waits for this process to exit
    } catch (err) {
      progress(-1);
      log('update failed:', err.message);
      onStatus('Update failed');
      updater.removeAllListeners('progress');
      busy = false;
      const again = await box({ type: 'warning', message: 'The update could not be installed.', detail: `${err.message}\n\nThe current version keeps running.`, buttons: ['Try again', 'Close'], defaultId: 0, cancelId: 1 });
      if (again.response === 0) await install(manifest);
      return;
    } finally {
      updater.removeAllListeners('progress');
      busy = false;
    }
  }

  async function checkNow(manual = false) {
    if (busy || dialogOpen) {
      if (manual) await box({ type: 'info', message: 'An update is already being checked or downloaded.', buttons: ['OK'] });
      return;
    }
    dialogOpen = true;
    try { await runCheck(manual); } finally { dialogOpen = false; }
  }

  async function runCheck(manual) {
    if (noUpdate) { if (manual) await box({ type: 'info', message: 'Updates are turned off (--no-update).', buttons: ['OK'] }); return; }
    if (!updater.enabled) { if (manual) await box({ type: 'info', message: 'Update checks are not configured in this build.', buttons: ['OK'] }); return; }
    if (manual) onStatus('Checking for updates...');
    const r = await updater.check({ ignoreVersions: manual ? [] : [...postponed, ...skipped()] });
    writeLastCheck();
    if (manual && r.status !== 'available') onStatus('Up to date');
    if (r.status === 'rejected') log('update manifest rejected:', r.reason);
    if (r.status !== 'available') {
      if (manual) {
        const text = r.status === 'none' ? `MailSocket ${app.getVersion()} is up to date.`
          : r.status === 'offline' ? 'Could not reach the update server. Try again later.'
          : 'The update information could not be verified, so it was ignored.';
        await box({ type: r.status === 'rejected' ? 'warning' : 'info', message: text, buttons: ['OK'] });
      }
      return;
    }
    const m = r.manifest;
    const notes = String(m.releaseNotes || '').slice(0, 1500); // plain text in a native dialog: never interpreted as HTML
    const res = await box({
      type: 'info', title: 'MailSocket update',
      message: `MailSocket ${m.version} is available (you have ${app.getVersion()}).`,
      detail: notes || 'No release notes.',
      buttons: m.mandatory ? ['Update now'] : ['Update now', 'Later', 'Skip this version'], defaultId: 0, cancelId: m.mandatory ? 0 : 1
    });
    if (res.response === 0) await install(m);
    else if (res.response === 2) skipVersion(m.version); // remembered: not offered again unless the user checks manually
    else postponed.push(m.version); // "Later" silences this version until the app restarts
  }

  if (!noUpdate) {
    updater.prune(null);
    setTimeout(() => checkNow(false).catch(e => log('update check error:', e.message)), FIRST_CHECK_MS).unref();
    setInterval(() => checkNow(false).catch(e => log('update check error:', e.message)), EVERY_MS).unref();
  }
  return { checkNow, updater };
}

module.exports = { start, detectPlatform };
