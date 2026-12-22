/**
 * Updater.js  (BT-26)
 * Custom self-updater core (no electron-updater, no Squirrel; see Documentation/SELF_UPDATE_DESIGN.md).
 * Plain Node so every path is unit-tested without Electron. The Electron glue lives in electron/updaterGlue.js.
 *
 *   check()     fetch <base>/<channel>/<platform>/latest.json (no-cache, timeout), validate + verify the signature
 *   download()  stream the installer to <home>/updates/<version>/, 90 s stall watchdog, exact size + SHA-256, atomic rename
 *   verifyInstaller()  the same size + SHA-256 check again right before the installer is run
 */
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { validateManifest } = require('./UpdateManifest');

const MAX_MANIFEST_BYTES = 64 * 1024;

/** Default transport: https only, NO redirects followed (a redirect could leave the trusted base URL). */
function httpsGet(url, { timeoutMs = 15000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:') return reject(new Error('https required'));
    const req = https.get(u, { headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache', 'User-Agent': 'MailSocket-Updater', ...headers }, timeout: timeoutMs }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers, body: res });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function readAll(stream, maxBytes) {
  const chunks = []; let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > maxBytes) { stream.destroy(); throw new Error('response too large'); }
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** rm that survives Windows holding a just-destroyed write stream's file for a moment (EPERM / EBUSY). */
async function rmRetry(file) {
  for (let i = 0; ; i++) {
    try { fs.rmSync(file, { force: true }); return; } catch (err) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

class Updater extends EventEmitter {
  /**
   * @param {{ appVersion: string, platform: 'windows'|'macos-arm64'|'macos-x64', config: {baseUrl:string, channel?:string, keys:Array},
   *           home: string, httpGet?: Function, stallMs?: number, installedPublishedUtc?: string|null }} o
   */
  constructor(o) {
    super();
    this.appVersion = o.appVersion;
    this.platform = o.platform;
    this.config = o.config || {};
    this.channel = this.config.channel || 'prod';
    this.home = o.home;
    this.httpGet = o.httpGet || httpsGet;
    this.stallMs = o.stallMs || 90000;
    this.installedPublishedUtc = o.installedPublishedUtc || null;
    this._abort = null;
    this.lastCheck = null; // { at, status, reason }
  }

  get enabled() {
    return Boolean(this.config.baseUrl && Array.isArray(this.config.keys) && this.config.keys.length > 0 && this.platform);
  }

  get baseUrl() { return String(this.config.baseUrl || '').replace(/\/+$/, ''); }
  get manifestUrl() { return `${this.baseUrl}/${this.channel}/${this.platform}/latest.json`; }
  updatesDir() { return path.join(this.home, 'updates'); }

  _record(status, reason = '') { this.lastCheck = { at: new Date().toISOString(), status, reason }; return this.lastCheck; }

  /** @returns {{status:'disabled'|'offline'|'none'|'available'|'rejected', manifest?, reason?}} never throws */
  async check({ ignoreVersions = [] } = {}) {
    if (!this.enabled) { this._record('disabled', 'updater not configured'); return { status: 'disabled' }; }
    let res;
    try {
      res = await this.httpGet(this.manifestUrl, { timeoutMs: 15000 });
    } catch (err) {
      this._record('offline', err.message);
      return { status: 'offline', reason: err.message };
    }
    try {
      if (res.status === 404) { this._record('none', 'no manifest published'); res.body.resume && res.body.resume(); return { status: 'none' }; }
      if (res.status !== 200) { res.body.resume && res.body.resume(); this._record('offline', `HTTP ${res.status}`); return { status: 'offline', reason: `HTTP ${res.status}` }; }
      const text = await readAll(res.body, MAX_MANIFEST_BYTES);
      let manifest;
      try { manifest = JSON.parse(text); } catch (_) { this._record('rejected', 'manifest is not JSON'); return { status: 'rejected', reason: 'manifest is not JSON' }; }
      const v = validateManifest(manifest, {
        channel: this.channel, platform: this.platform, currentVersion: this.appVersion,
        baseUrl: this.baseUrl, keys: this.config.keys, installedPublishedUtc: this.installedPublishedUtc
      });
      if (!v.ok) {
        // "not newer" is the normal case: nothing to do, not an alarm
        if (v.code === 'not-newer') { this._record('none', v.error); return { status: 'none' }; }
        this._record('rejected', `${v.code}: ${v.error}`);
        return { status: 'rejected', reason: `${v.code}: ${v.error}` };
      }
      if (!manifest.mandatory && ignoreVersions.includes(manifest.version)) { this._record('none', 'postponed by the user'); return { status: 'none' }; }
      this._record('available', manifest.version);
      return { status: 'available', manifest };
    } catch (err) {
      this._record('offline', err.message);
      return { status: 'offline', reason: err.message };
    }
  }

  installerExt() { return this.platform === 'windows' ? '.exe' : '.dmg'; }

  /** Downloads and verifies. Resolves with the installer path. On ANY failure or cancel nothing is left behind. */
  async download(manifest) {
    // Busy guard: two downloads would write the same installer.part concurrently
    if (this._abort) throw new Error('a download is already running');
    const dir = path.join(this.updatesDir(), manifest.version);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* windows */ }
    const final = path.join(dir, `installer${this.installerExt()}`);
    const part = `${final}.part`;
    const abort = { cancelled: false, req: null };
    this._abort = abort; // set before the first await: the busy guard above sees it immediately
    const cleanup = async () => { try { await rmRetry(part); } catch (_) { /* gone */ } };
    try {
      await rmRetry(part);
      await rmRetry(final);
      const res = await this.httpGet(manifest.installerUrl, { timeoutMs: 30000 });
      if (res.status !== 200) { res.body.resume && res.body.resume(); throw new Error(`download failed: HTTP ${res.status}`); }
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(part, { mode: 0o600 });
      let received = 0;
      let stallTimer = null;
      await new Promise((resolve, reject) => {
        const fail = (err) => { clearTimeout(stallTimer); res.body.destroy(); out.destroy(); reject(err); };
        const arm = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => fail(new Error('download stalled')), this.stallMs); };
        abort.cancel = () => { abort.cancelled = true; fail(new Error('download cancelled')); };
        arm();
        res.body.on('data', (c) => {
          received += c.length;
          if (received > manifest.installerSizeBytes) return fail(new Error('download is larger than announced'));
          hash.update(c);
          if (!out.write(c)) { res.body.pause(); out.once('drain', () => res.body.resume()); }
          arm();
          this.emit('progress', { received, total: manifest.installerSizeBytes });
        });
        res.body.on('error', fail);
        res.body.on('end', () => { clearTimeout(stallTimer); out.end(() => resolve()); });
        out.on('error', fail);
      });
      if (received !== manifest.installerSizeBytes) throw new Error(`size mismatch: got ${received}, expected ${manifest.installerSizeBytes}`);
      if (hash.digest('hex') !== manifest.installerSha256) throw new Error('SHA-256 mismatch');
      fs.renameSync(part, final);
      return final;
    } catch (err) {
      await cleanup();
      throw err;
    } finally {
      this._abort = null;
    }
  }

  cancelDownload() { if (this._abort && this._abort.cancel) this._abort.cancel(); }

  /** Size + SHA-256 of a file on disk (used right before the installer runs). */
  verifyInstaller(file, manifest) {
    try {
      const st = fs.statSync(file);
      if (st.size !== manifest.installerSizeBytes) return { ok: false, error: 'size mismatch' };
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      return hash === manifest.installerSha256 ? { ok: true } : { ok: false, error: 'SHA-256 mismatch' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /** Removes downloaded installers of other versions (keeps the one in progress). */
  prune(keepVersion = null) {
    try {
      for (const e of fs.readdirSync(this.updatesDir(), { withFileTypes: true })) {
        if (e.isDirectory() && e.name !== keepVersion) fs.rmSync(path.join(this.updatesDir(), e.name), { recursive: true, force: true });
      }
    } catch (_) { /* nothing yet */ }
  }
}

module.exports = { Updater, httpsGet };
