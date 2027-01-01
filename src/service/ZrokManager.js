/**
 * ZrokManager.js
 * Manages zrok public internet tunneling for the MailSocketTactics Control Center and broker.
 * Enables simultaneous local access (127.0.0.1) and secure, predictable public internet access.
 * Binds explicitly to the reserved name 'public:mailsocket' (https://mailsocket.shares.zrok.io)
 * to ensure persistent URLs across server restarts with zero ghost shares.
 */

const { spawn, execSync, execFileSync, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * The default share name for THIS computer ("mailsocket-vc-aiml"). One zrok account is often shared by several people's
 * computers: a common name like "mailsocket" would make them take over each other's address.
 */
function defaultReservedName(hostname = os.hostname()) {
  const slug = String(hostname || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20).replace(/-+$/, '');
  return slug ? `mailsocket-${slug}` : 'mailsocket';
}

/**
 * The zrok environment id of THIS computer (from zrok's own environment.json), or null when it cannot be read.
 * Every share in the account overview says which environment made it: only this computer's shares are ever used or
 * cleaned up, never another computer's on the same account.
 */
function ownEnvZId(home = os.homedir()) {
  for (const dir of ['.zrok2', '.zrok']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(home, dir, 'environment.json'), 'utf8'));
      if (j && typeof j.ziti_identity === 'string' && j.ziti_identity.trim()) return j.ziti_identity.trim();
    } catch (_) { /* not there: try the next one */ }
  }
  return null;
}

/** This computer's share for our reserved name (exact name, this environment only), or null */
function pickOwnShare(shares, { envZId, reservedName }) {
  if (!envZId) return null; // not knowing which computer this is: never take a share that could be someone else's
  const mine = (s) => s.envZId === envZId;
  const named = (s) => (s.frontendEndpoints || []).some((ep) => String(ep).replace(/^https?:\/\//, '').split('.')[0] === reservedName);
  return (shares || []).find((s) => mine(s) && named(s)) || null;
}

/** Share tokens safe to delete as stale: this computer's environment only, and only our name or our exact target */
function staleShareTokens(overview, { envZId, reservedName, target }) {
  if (!envZId) return []; // do not know which shares are ours: delete nothing
  const t = String(target || '').replace(/\/+$/, '');
  const out = [];
  for (const s of overview.shares || []) {
    if (s.envZId !== envZId || !s.shareToken) continue;
    const sTarget = String(s.target || s.backendProxyEndpoint || '').replace(/\/+$/, '');
    const named = (s.frontendEndpoints || []).some((ep) => String(ep).replace(/^https?:\/\//, '').split('.')[0] === reservedName);
    if (named || sTarget === t) out.push(s.shareToken);
  }
  return out;
}

class ZrokManager {
  constructor(options = {}) {
    this.binPath = options.binPath || process.env.ZROK_BIN || this._findZrokBin();
    this.target = options.target || 'http://127.0.0.1:8766';
    const realToken = (t) => (t && String(t).trim() && !/^your-zrok-token-here$/i.test(String(t).trim()) ? String(t).trim() : null);
    this.token = realToken(options.token) || realToken(process.env.ZROK_TOKEN) || null;
    this.enabled = options.enabled !== undefined ? options.enabled : !!this.token;

    this.reservedName = options.reservedName || process.env.ZROK_RESERVED_NAME || defaultReservedName();
    // which zrok environment is this computer (so another computer's shares on the same account are never touched)
    this.envZId = options.envZId !== undefined ? options.envZId : ownEnvZId();
    this.namespace = options.namespace || 'public';
    this.nameSelection = `${this.namespace}:${this.reservedName}`;

    this.process = null;
    this.publicUrl = null;
    this.shareToken = null;
    this.status = this.enabled ? 'DISCONNECTED' : 'DISABLED';
    this.lastError = null;
    this.logger = options.logger || console;
    this._stopping = false;
    this._restartAttempts = 0;
    this._restartTimer = null;

    // Safety exit hook: release share token if Node process exits abruptly
    this._exitHandler = () => {
      if (this.shareToken) {
        try {
          execSync(`"${this.binPath}" delete share ${this.shareToken}`, {
            stdio: 'ignore',
            timeout: 5000
          });
        } catch (_) {}
      }
    };
    process.once('exit', this._exitHandler);
  }

  /**
   * Discovers the zrok binary on Windows
   */
  _findZrokBin() {
    const candidates = [
      'C:\\scrcpy-win64-v2.4\\zrok2.exe',
      'zrok2',
      'zrok',
      'C:\\Program Files\\zrok\\zrok.exe'
    ];

    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return c;
      }
    }

    for (const name of ['zrok2', 'zrok']) {
      try {
        const whereResult = execFileSync('where.exe', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }).trim();
        if (whereResult) return whereResult.split('\n')[0].trim();
      } catch (_) {}
    }

    return 'zrok2';
  }

  /**
   * Checks if zrok is authenticated/enabled; runs 'zrok enable' if token is present
   */
  async ensureEnvironment() {
    if (!this.enabled) return false;
    if (!this.envZId) this.envZId = ownEnvZId(); // set up since MailSocket started

    try {
      const statusOutput = execSync(`"${this.binPath}" status`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000
      });

      if (statusOutput.includes('Account Token') && statusOutput.includes('<<SET>>')) {
        return true;
      }
    } catch (_) {}

    // If not enabled and token is present, attempt enable
    if (this.token) {
      try {
        this.logger.log('[ZrokManager] Enabling zrok environment with configured token...');
        // no shell, and the token never goes into a message: a failed command's text would contain it
        execFileSync(this.binPath, ['enable', this.token], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15000,
          windowsHide: true
        });
        // the environment id exists only now (first time zrok is set up on this computer)
        if (!this.envZId) this.envZId = ownEnvZId();
        return true;
      } catch (err) {
        const detail = String((err && err.stderr) || '').split(this.token).join('***').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        this.lastError = `zrok did not accept the token. Check it on your zrok account page and paste it again.${detail ? ` (${detail.slice(0, 160)})` : ''}`;
        this.logger.error(`[ZrokManager] zrok enable failed (${err && (err.code || err.status)})`);
        this.tokenRejected = true;
        return false;
      }
    }

    this.lastError = 'zrok environment not enabled and no ZROK_TOKEN provided';
    return false;
  }

  /**
   * Fetches the full overview JSON from zrok
   */
  getOverview() {
    try {
      const raw = execSync(`"${this.binPath}" overview --json`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000
      });

      if (!raw || !raw.trim()) return { environments: [], names: [], shares: [] };

      const str = raw.trim();
      const sIdx = str.indexOf('{');
      const eIdx = str.lastIndexOf('}');
      if (sIdx >= 0 && eIdx > sIdx) {
        const jsonStr = str.substring(sIdx, eIdx + 1);
        const parsed = JSON.parse(jsonStr);
        const shares = [];
        if (Array.isArray(parsed.environments)) {
          for (const env of parsed.environments) {
            if (Array.isArray(env.shares)) {
              shares.push(...env.shares);
            }
          }
        }
        return {
          environments: parsed.environments || [],
          names: parsed.names || [],
          shares
        };
      }
      return { environments: [], names: [], shares: [] };
    } catch (_) {
      return { environments: [], names: [], shares: [] };
    }
  }

  /**
   * Queries existing shares via zrok overview --json
   */
  listShares() {
    return this.getOverview().shares;
  }

  /**
   * Ensures the reserved share name exists in the user's zrok account
   */
  ensureReservation() {
    try {
      const overview = this.getOverview();
      const existing = (overview.names || []).find((n) => n.name === this.reservedName);
      if (!existing) {
        this.logger.log(`[ZrokManager] Reserving name '${this.reservedName}' in namespace '${this.namespace}'...`);
        execSync(`"${this.binPath}" create name ${this.reservedName} -n ${this.namespace}`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 8000
        });
        execSync(`"${this.binPath}" modify name ${this.reservedName} -r -n ${this.namespace}`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 8000
        });
        this.logger.log(`[ZrokManager] Reserved name '${this.reservedName}' successfully.`);
      }
    } catch (err) {
      this.logger.warn(`[ZrokManager] ensureReservation notice: ${err.message}`);
    }
  }

  /**
   * Deletes / releases a share token from the zrok cloud controller
   */
  deleteShare(token) {
    if (!token) return;
    try {
      execSync(`"${this.binPath}" delete share ${token}`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000
      });
      this.logger.log(`[ZrokManager] Released zrok cloud share '${token}'.`);
    } catch (_) {
      try {
        execSync(`"${this.binPath}" release ${token}`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000
        });
        this.logger.log(`[ZrokManager] Released zrok share '${token}' using legacy syntax.`);
      } catch (_) {}
    }
  }

  /** Port of the local target (the broker's HTTP port, which can move when the preferred one is busy). */
  _targetPort() {
    try { return Number(new URL(this.target).port) || 8766; } catch (_) { return 8766; }
  }

  /**
   * Cleans up all stale shares targeting this.target or holding the reserved name
   */
  cleanupStaleShares() {
    try {
      const normalizedTarget = this.target.replace(/\/+$/, '');
      const overview = this.getOverview();
      const shares = overview.shares || [];
      const names = overview.names || [];

      // Only THIS computer's shares (its zrok environment), with our name or our exact target. Several computers often
      // share one zrok account: their shares are never touched.
      const tokens = staleShareTokens(overview, { envZId: this.envZId, reservedName: this.reservedName, target: normalizedTarget });
      if (!this.envZId) this.logger.warn('[ZrokManager] Could not tell which zrok shares belong to this computer: none are cleaned up.');
      for (const token of tokens) {
        this.logger.log(`[ZrokManager] Cleaning up this computer's stale share '${token}'...`);
        this.deleteShare(token);
      }
      // A share token still bound to our reserved name is released only when that share is this computer's own
      const ownTokens = new Set((shares || []).filter(s => this.envZId && s.envZId === this.envZId).map(s => s.shareToken));
      for (const n of names) {
        if (n.name === this.reservedName && n.shareToken && n.shareToken !== '-' && ownTokens.has(n.shareToken) && !tokens.includes(n.shareToken)) {
          this.logger.log(`[ZrokManager] Releasing this computer's share '${n.shareToken}' from name '${n.name}'...`);
          this.deleteShare(n.shareToken);
        }
      }
    } catch (err) {
      this.logger.warn(`[ZrokManager] Stale share cleanup error: ${err.message}`);
    }
  }

  /**
   * Kills orphan zrok share processes left by an earlier run of THIS tunnel. A process is only touched when its command line
   * contains BOTH our reserved share name and our target; anything else (a developer's own zrok) is never killed.
   * Uses PowerShell/CIM (wmic is gone on current Windows 11).
   */
  _killLingeringProcesses() {
    if (process.platform !== 'win32') return;
    try {
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name like '%zrok%'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true });
      const target = this.target.replace(/\/+$/, '');
      const ownPid = this.process && this.process.pid;
      for (const line of out.split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const pid = line.slice(0, tab).trim();
        const cmd = line.slice(tab + 1);
        if (!/^\d+$/.test(pid)) continue;
        const n = parseInt(pid, 10);
        if (n === process.pid || n === ownPid) continue;
        if (cmd.includes(this.nameSelection) && cmd.includes(target)) {
          try {
            execFileSync('taskkill', ['/pid', pid, '/f', '/t'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
            this.logger.log(`[ZrokManager] Terminated lingering zrok process PID ${pid}.`);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  /** After an unexpected tunnel exit: bounded retries (max 3) with backoff, only while we were not asked to stop. */
  _scheduleRestart() {
    if (this._stopping || this._restartAttempts >= 3 || this._restartTimer) return;
    const delay = 2000 * Math.pow(2, this._restartAttempts);
    this._restartAttempts += 1;
    this.logger.log(`[ZrokManager] Tunnel exited unexpectedly; restart ${this._restartAttempts}/3 in ${delay} ms.`);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping || this.process) return;
      this.start().catch((err) => this.logger.warn(`[ZrokManager] Restart failed: ${err.message}`));
    }, delay);
    if (this._restartTimer.unref) this._restartTimer.unref();
  }

  /**
   * Starts the public zrok tunnel
   */
  async start() {
    if (!this.enabled) {
      this.status = 'DISABLED';
      return null;
    }

    if (this.process) {
      return this.publicUrl;
    }

    this._stopping = false;
    this.status = 'STARTING';
    const envReady = await this.ensureEnvironment();
    if (!envReady) {
      this.status = 'ERROR';
      return null;
    }

    // Pre-flight cleanup: terminate any lingering zrok processes and delete stale cloud shares
    this._killLingeringProcesses();
    this.cleanupStaleShares();
    this.ensureReservation();

    try {
      this.logger.log(`[ZrokManager] Launching zrok public tunnel to target ${this.target} with reservation '${this.nameSelection}'...`);
      const child = spawn(this.binPath, ['share', 'public', '--headless', '-n', this.nameSelection, this.target], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: false
      });

      this.process = child;

      child.on('error', (err) => {
        this.lastError = err.message;
        this.status = 'ERROR';
        this.logger.error(`[ZrokManager] Child process error: ${err.message}`);
        this.process = null;
      });

      child.on('exit', (code, signal) => {
        if (this.status !== 'DISCONNECTED') {
          this.logger.log(`[ZrokManager] zrok tunnel exited with code ${code} / signal ${signal}`);
        }
        const wasCurrent = this.process === child;
        this.process = null;
        // turned off on purpose: stay "DISABLED" (the exit arrives after the owner's Turn off)
        this.status = this.enabled ? 'DISCONNECTED' : 'DISABLED';
        this.publicUrl = null;
        this.shareToken = null;
        if (wasCurrent) this._scheduleRestart();
      });

      // Poll overview for up to 15 seconds to discover assigned public URL
      const startTime = Date.now();

      while (Date.now() - startTime < 15000) {
        await new Promise((r) => setTimeout(r, 1200));

        if (!this.process) {
          break;
        }

        const overview = this.getOverview();
        const shares = overview.shares || [];

        // Our own share: this computer's environment and exactly our name (never another computer's share on the port)
        const matchingShare = pickOwnShare(shares, { envZId: this.envZId, reservedName: this.reservedName });

        if (matchingShare) {
          this.shareToken = matchingShare.shareToken;
          const endpoint = matchingShare.frontendEndpoints && matchingShare.frontendEndpoints[0];
          this.publicUrl = endpoint
            ? (endpoint.startsWith('http') ? endpoint : `https://${endpoint}`)
            : `https://${this.reservedName}.shares.zrok.io`;

          this.status = 'CONNECTED';
          this._restartAttempts = 0;
          this.logger.log(`[ZrokManager] Public internet tunnel established: ${this.publicUrl}`);
          return this.publicUrl;
        }
      }

      if (!this.publicUrl && this.process) {
        this.logger.warn('[ZrokManager] Tunnel process started, but public URL discovery timed out.');
      }

      return this.publicUrl;
    } catch (err) {
      this.lastError = err.message;
      this.status = 'ERROR';
      this.logger.error(`[ZrokManager] Failed to start tunnel: ${err.message}`);
      return null;
    }
  }

  /**
   * Stops the public zrok tunnel and deletes the share
   */
  async stop() {
    this._stopping = true;
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this.status = 'DISCONNECTED';
    const tokenToDelete = this.shareToken;

    if (this.process) {
      try {
        if (process.platform === 'win32' && this.process.pid) {
          execSync(`taskkill /pid ${this.process.pid} /f /t`, { stdio: 'ignore', timeout: 5000 });
        } else {
          this.process.kill('SIGKILL');
        }
      } catch (_) {}
      this.process = null;
    }

    if (tokenToDelete) {
      this.deleteShare(tokenToDelete);
    }
    this.cleanupStaleShares();
    this._killLingeringProcesses();

    this.publicUrl = null;
    this.shareToken = null;
    this.logger.log('[ZrokManager] Tunnel stopped cleanly and cloud endpoint deallocated.');
  }

  /**
   * Is zrok installed here, and is this computer already signed in to zrok? (async, no shell, 8 s limit)
   * Signed in means remote access can be turned on without pasting a token.
   */
  checkSetup() {
    return new Promise((resolve) => {
      execFile(this.binPath, ['status'], { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
          // maybe installed since MailSocket started: look again (next Turn on uses it)
          try { this.binPath = this._findZrokBin(); } catch (_) { /* keep the old name */ }
          return resolve({ installed: false, signedIn: false });
        }
        const out = String(stdout || '');
        this.signedIn = /Account Token/.test(out) && /<<SET>>/.test(out);
        resolve({ installed: true, signedIn: this.signedIn });
      });
    });
  }

  /**
   * Returns current status object
   */
  getStatus() {
    return {
      enabled: this.enabled,
      status: this.status,
      publicUrl: this.publicUrl,
      shareToken: this.shareToken,
      reservedName: this.reservedName,
      target: this.target,
      tokenConfigured: !!this.token,
      tokenMasked: this.token ? `${this.token.slice(0, 4)}...${this.token.slice(-3)}` : null,
      signedIn: this.signedIn === true, // this computer's zrok is signed in (no token needed to turn it on)
      lastError: this.lastError
    };
  }
}

module.exports = ZrokManager;
module.exports.defaultReservedName = defaultReservedName;
module.exports.ownEnvZId = ownEnvZId;
module.exports.pickOwnShare = pickOwnShare;
module.exports.staleShareTokens = staleShareTokens;
