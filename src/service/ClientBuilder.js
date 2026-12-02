/**
 * ClientBuilder.js
 * Builds the dashboard (client/dist) by itself when it is missing or older than its sources, so
 * nobody has to run a build step after cloning or updating.
 *
 * "Outdated" is decided by a content hash of the client sources (src, index.html, public, package
 * files, vite/tsconfig files) stored next to the build in dist/.mailsocket-build.json. A hash (not
 * file times) means a git checkout does not trigger needless rebuilds.
 *
 * The build goes to dist-next and is swapped in only when it succeeded, so a failed build never
 * leaves you without a dashboard. Opt out with MAILSOCKET_NO_AUTOBUILD=1.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const STAMP_NAME = '.mailsocket-build.json';
const BUILD_LOCK_STALE_MS = 15 * 60 * 1000;

const SOURCE_DIRS = ['src', 'public'];
const SOURCE_FILE_PATTERN = /^(index\.html|package\.json|package-lock\.json|vite\.config\.[cm]?[jt]s|tsconfig.*\.json)$/;

function listFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** SHA-256 over the relative path and content of every client source file (stable order) */
function computeSourceHash(clientDir) {
  const files = [];
  for (const d of SOURCE_DIRS) listFiles(path.join(clientDir, d), files);
  try {
    for (const name of fs.readdirSync(clientDir)) {
      if (SOURCE_FILE_PATTERN.test(name)) files.push(path.join(clientDir, name));
    }
  } catch (_) {}
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(path.relative(clientDir, f).replace(/\\/g, '/'));
    hash.update('\0');
    hash.update(fs.readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readStamp(distDir) {
  try { return JSON.parse(fs.readFileSync(path.join(distDir, STAMP_NAME), 'utf8')); } catch (_) { return null; }
}

/** Is client/dist present and built from the current sources? */
function isBuildCurrent(clientDir) {
  const distDir = path.join(clientDir, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) return false;
  const stamp = readStamp(distDir);
  return Boolean(stamp && stamp.hash === computeSourceHash(clientDir));
}

/** Runs a command without a shell where possible; npm is npm.cmd on Windows and needs one. Arguments are fixed strings. */
function defaultRun(cmd, args, cwd, onLine) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = spawn(isWin && cmd === 'npm' ? 'npm.cmd' : cmd, args, {
      cwd,
      shell: isWin && cmd === 'npm',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1' }
    });
    let tail = '';
    const feed = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-2000);
      if (onLine) text.split(/\r?\n/).filter(Boolean).forEach(onLine);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (err) => resolve({ code: -1, output: err.message }));
    child.on('close', (code) => resolve({ code, output: tail }));
  });
}

function acquireLock(lockPath) {
  try {
    const st = fs.statSync(lockPath);
    let pid = 0;
    try { pid = parseInt(fs.readFileSync(lockPath, 'utf8'), 10); } catch (_) {}
    let alive = false;
    if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
    if (alive && Date.now() - st.mtimeMs < BUILD_LOCK_STALE_MS) return false; // another process is building
    fs.unlinkSync(lockPath);
  } catch (_) { /* no lock yet */ }
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Makes sure client/dist exists and matches the sources, building it when needed.
 * @returns {Promise<{status: 'current'|'built'|'skipped'|'failed'|'busy', reason?: string}>}
 */
async function ensureClientBuild({ root = PROJECT_ROOT, log = console, run = defaultRun, force = false, env = process.env } = {}) {
  const say = (msg) => (log && log.log ? log.log(`[Dashboard] ${msg}`) : undefined);
  const warn = (msg) => (log && log.warn ? log.warn(`[Dashboard] ${msg}`) : undefined);
  const clientDir = path.join(root, 'client');

  if (env.MAILSOCKET_NO_AUTOBUILD === '1') return { status: 'skipped', reason: 'MAILSOCKET_NO_AUTOBUILD=1' };
  if (!fs.existsSync(path.join(clientDir, 'package.json'))) return { status: 'skipped', reason: 'no client sources' };

  const hash = computeSourceHash(clientDir);
  const distDir = path.join(clientDir, 'dist');
  const hadBuild = fs.existsSync(path.join(distDir, 'index.html'));
  if (!force && hadBuild) {
    const stamp = readStamp(distDir);
    if (stamp && stamp.hash === hash) return { status: 'current' };
  }

  const lockPath = path.join(clientDir, '.build.lock');
  if (!acquireLock(lockPath)) return { status: 'busy', reason: 'another process is building the dashboard' };

  const nextDir = path.join(clientDir, 'dist-next');
  const oldDir = path.join(clientDir, 'dist-old');
  try {
    say(hadBuild ? 'Dashboard is out of date, rebuilding...' : 'No dashboard build found, building it (first time only)...');

    if (!fs.existsSync(path.join(clientDir, 'node_modules'))) {
      say('Installing dashboard dependencies...');
      const inst = await run('npm', ['install', '--no-audit', '--no-fund'], clientDir, null);
      if (inst.code !== 0) {
        warn(`npm install failed: ${String(inst.output).split(/\r?\n/).filter(Boolean).pop() || 'unknown error'}`);
        return { status: 'failed', reason: 'npm install failed' };
      }
    }

    fs.rmSync(nextDir, { recursive: true, force: true });
    const build = await run('npm', ['run', 'build', '--', '--outDir', 'dist-next'], clientDir, null);
    if (build.code !== 0 || !fs.existsSync(path.join(nextDir, 'index.html'))) {
      fs.rmSync(nextDir, { recursive: true, force: true });
      warn(`Dashboard build failed${hadBuild ? ' (the previous build is still served)' : ''}: ${String(build.output).split(/\r?\n/).filter(Boolean).pop() || 'unknown error'}. Fix it and run: npm run build:ui`);
      return { status: 'failed', reason: 'build failed' };
    }

    fs.writeFileSync(path.join(nextDir, STAMP_NAME), JSON.stringify({ hash, builtAt: new Date().toISOString() }));
    // Swap: the old build stays until the new one is in place
    fs.rmSync(oldDir, { recursive: true, force: true });
    if (fs.existsSync(distDir)) fs.renameSync(distDir, oldDir);
    fs.renameSync(nextDir, distDir);
    fs.rmSync(oldDir, { recursive: true, force: true });
    say('Dashboard build is ready.');
    return { status: 'built' };
  } catch (err) {
    warn(`Dashboard build error: ${err.message}`);
    // Put the previous build back when the swap was interrupted
    try { if (!fs.existsSync(distDir) && fs.existsSync(oldDir)) fs.renameSync(oldDir, distDir); } catch (_) {}
    return { status: 'failed', reason: err.message };
  } finally {
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }
}

module.exports = { ensureClientBuild, isBuildCurrent, computeSourceHash, STAMP_NAME };
