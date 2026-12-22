/**
 * InstallScripts.js  (BT-26)
 * Builds and launches the small detached helper that replaces the running app AFTER it has quit.
 * Windows: a hidden cmd script (no PowerShell). macOS: /bin/sh script + a params file (values are read from the
 * file, never interpolated into the script). Spec: Documentation/SELF_UPDATE_DESIGN.md section 3.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CTRL_RE = /[\r\n\0]/;

/** Throws if a value could break out of a cmd string. Values come from validated, computed paths only. */
function assertCmdSafe(name, v, { unquoted = false } = {}) {
  if (typeof v !== 'string' || !v) throw new Error(`${name} is empty`);
  if (CTRL_RE.test(v)) throw new Error(`${name} contains a control character`);
  if (/["%]/.test(v)) throw new Error(`${name} contains a double quote or percent sign`);
  if (unquoted && /[&|<>^()!]/.test(v)) throw new Error(`${name} contains a character that is unsafe unquoted`);
  return v;
}

/** @returns {string} the cmd script text */
function buildWindowsScript({ pid, installerPath, installDir, newExe, oldExe, logPath, waitSeconds = 60 }) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('pid must be a positive integer');
  assertCmdSafe('installerPath', installerPath);
  assertCmdSafe('installDir', installDir, { unquoted: true }); // goes after /D= without quotes (NSIS requires it last)
  assertCmdSafe('newExe', newExe);
  assertCmdSafe('oldExe', oldExe);
  assertCmdSafe('logPath', logPath);
  return [
    '@echo off',
    'setlocal',
    `set "LOG=${logPath}"`,
    `echo %date% %time% waiting for the old app (pid ${pid}) to exit >> "%LOG%"`,
    'set /a n=0',
    ':wait',
    // Wait until the old exe can be opened for writing (a running exe cannot): that covers the app AND its broker child
    // and any node-mode MCP process, which is what the installer needs. `type nul >>` appends zero bytes (changes nothing).
    // (tasklist-based PID polling does not work in a detached console-less process, so it is not used.)
    `(type nul >> "${oldExe}") 2>nul && goto go`, // && (not errorlevel): a failed redirect does not set errorlevel in a batch file
    'set /a n+=1',
    `if %n% GEQ ${waitSeconds} goto go`,
    'ping -n 2 127.0.0.1 >nul',
    'goto wait',
    ':go',
    'echo %date% %time% running installer >> "%LOG%"',
    `start "" /wait "${installerPath}" /S /D=${installDir}`,
    'echo %date% %time% installer exit code %errorlevel% >> "%LOG%"',
    `if exist "${newExe}" goto startnew`,
    'goto startold',
    ':startnew',
    'echo %date% %time% starting new version >> "%LOG%"',
    `start "" "${newExe}"`,
    'goto end',
    ':startold',
    'echo %date% %time% new version not found, starting the old one >> "%LOG%"',
    `if exist "${oldExe}" start "" "${oldExe}"`,
    ':end',
    'endlocal',
    ''
  ].join('\r\n');
}

const MAC_SCRIPT = `#!/bin/sh
# MailSocket macOS updater helper. Parameters come from the params file ($1), one value per line:
# pid, dmg path, old .app path, destination folder, new .app name, log path.
PARAMS="$1"
{ read PID; read DMG; read OLD_APP; read DEST; read NEW_NAME; read LOG; } < "$PARAMS"
log() { printf '%s %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }
OLD_NAME=$(basename "$OLD_APP")
STAGE="$DEST/.$NEW_NAME.vc-new"
BACKUP="$DEST/.$OLD_NAME.vc-old"
MNT=""
SWAPPED=0

cleanup_mount() { [ -n "$MNT" ] && { hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1; rmdir "$MNT" 2>/dev/null; MNT=""; }; }
fail() {
  log "FAILED: $*"
  cleanup_mount
  rm -rf "$STAGE"
  # put the old app back if the swap had started
  if [ ! -d "$OLD_APP" ] && [ -d "$BACKUP" ]; then mv "$BACKUP" "$OLD_APP" && log "old app restored"; fi
  [ -d "$OLD_APP" ] && open "$OLD_APP"
  exit 1
}

log "waiting for pid $PID"
i=0
while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 60 ]; do sleep 1; i=$((i+1)); done

MNT=$(mktemp -d "\${TMPDIR:-/tmp}/mailsocket-update.XXXXXX") || fail "mktemp"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1 || fail "could not mount the dmg"
[ -d "$MNT/$NEW_NAME" ] || fail "$NEW_NAME not found in the dmg"
rm -rf "$STAGE"
ditto "$MNT/$NEW_NAME" "$STAGE" || fail "ditto failed"
cleanup_mount
xattr -dr com.apple.quarantine "$STAGE" 2>/dev/null
rm -rf "$BACKUP"
if [ -d "$OLD_APP" ]; then mv "$OLD_APP" "$BACKUP" || fail "could not move the old app aside"; fi
if ! mv "$STAGE" "$DEST/$NEW_NAME"; then fail "could not move the new app into place"; fi
rm -rf "$BACKUP"
log "updated, starting $DEST/$NEW_NAME"
open "$DEST/$NEW_NAME"
exit 0
`;

function buildMacParams({ pid, dmgPath, oldAppPath, destDir, newAppName, logPath }) {
  const vals = [String(pid), dmgPath, oldAppPath, destDir, newAppName, logPath];
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('pid must be a positive integer');
  for (const v of vals) if (!v || CTRL_RE.test(v)) throw new Error('params must be non-empty single-line values');
  if (newAppName !== path.basename(newAppName)) throw new Error('newAppName must be a bare file name');
  return vals.join('\n') + '\n';
}

/** Where the .app that is running right now lives (macOS): <x>.app from <x>.app/Contents/MacOS/<bin>. */
function runningAppBundle(execPath) {
  const m = /^(.*?\.app)\/Contents\/MacOS\//.exec(String(execPath).replace(/\\/g, '/'));
  return m ? m[1] : null;
}

function canWriteDir(dir) {
  try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (_) { return false; }
}

// Work dirs whose helper was already started by this process: a second start (double click, retry) would run two
// installers against the same files.
const launchedDirs = new Set();

/** Writes the helper into `workDir` and starts it detached. Returns { scriptPath, logPath }. Starts at most once per workDir. */
function launchHelper(opts) {
  const key = path.resolve(opts.workDir);
  if (launchedDirs.has(key)) throw new Error('The update installer was already started');
  launchedDirs.add(key);
  try {
    return _launchHelper(opts);
  } catch (err) {
    launchedDirs.delete(key); // never started: allow a retry
    throw err;
  }
}

function _launchHelper({ platform, workDir, pid, installerPath, installDir, newExe, oldExe, oldAppPath, destDir, newAppName, spawnFn = spawn }) {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(workDir, 'update.log');
  if (platform === 'windows') {
    const scriptPath = path.join(workDir, 'apply-update.cmd');
    fs.writeFileSync(scriptPath, buildWindowsScript({ pid, installerPath, installDir, newExe, oldExe, logPath }));
    spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', scriptPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return { scriptPath, logPath };
  }
  const scriptPath = path.join(workDir, 'apply-update.sh');
  const paramsPath = path.join(workDir, 'update.params');
  fs.writeFileSync(scriptPath, MAC_SCRIPT, { mode: 0o700 });
  fs.writeFileSync(paramsPath, buildMacParams({ pid, dmgPath: installerPath, oldAppPath, destDir, newAppName, logPath }), { mode: 0o600 });
  spawnFn('/bin/sh', [scriptPath, paramsPath], { detached: true, stdio: 'ignore' }).unref();
  return { scriptPath, logPath, paramsPath };
}

module.exports = { buildWindowsScript, buildMacParams, MAC_SCRIPT, runningAppBundle, canWriteDir, launchHelper, assertCmdSafe };
