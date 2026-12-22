/**
 * BrokerProcess.js  (BT-24)
 * Runs the MailSocket broker (src/service/ServiceRunner.js --broker) as a child process and stops it cleanly.
 * Plain Node, no Electron API, so it is unit-tested without Electron. Inside the app the child is the app binary
 * itself in node mode (ELECTRON_RUN_AS_NODE=1); in tests it is plain node.
 */
const { fork } = require('child_process');
const fs = require('fs');
const EventEmitter = require('events');
const http = require('http');
const net = require('net');
const path = require('path');

/** Resolves true when nothing listens on host:port (tries to bind it briefly). */
function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function getJson(port, urlPath, token, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs,
      headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); } catch (_) { resolve({ status: res.statusCode, body: null }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

class BrokerProcess extends EventEmitter {
  /**
   * @param {{ codeRoot: string, execPath?: string, env?: object, httpPort: number, wsPort: number, stopTimeoutMs?: number }} o
   */
  constructor(o) {
    super();
    this.codeRoot = o.codeRoot;
    this.execPath = o.execPath || process.execPath;
    this.env = o.env || {};
    // The ports ASKED for. The broker moves off busy ones (src/config/Ports.js) and reports the real ports in its
    // 'ready' message, which overwrites these: always read httpPort / wsPort AFTER start() resolved.
    this.httpPort = o.httpPort;
    this.wsPort = o.wsPort;
    this.preferredHttpPort = o.httpPort;
    this.preferredWsPort = o.wsPort;
    this.stopTimeoutMs = o.stopTimeoutMs || 8000;
    this.authToken = o.authToken || '';
    // Optional: every line the broker prints is also appended here (the in-memory tail is lost when the app exits)
    this.logPath = o.logPath || null;
    this.child = null;
    this.logTail = [];
    this.exited = null;
  }

  get running() { return !!this.child && this.exited === null; }

  /** True when the broker could not get its preferred ports and runs on others. */
  get portsMoved() { return this.httpPort !== this.preferredHttpPort || this.wsPort !== this.preferredWsPort; }

  /** Preferred ports that are taken by someone else (informational: the broker now picks free ones itself). Empty = both free. */
  async portConflicts() {
    const busy = [];
    for (const p of [this.wsPort, this.httpPort]) if (!(await isPortFree(p))) busy.push(p);
    return busy;
  }

  /** Starts the broker and resolves when it reports ready (IPC) and answers /health. Rejects if it exits first. */
  start(opts = {}) {
    // A second call while the first is still waiting for 'ready' (double-clicked tray item) joins it: returning early would
    // let the caller read the PREFERRED ports before the broker reported the real ones.
    if (this._starting) return this._starting;
    const p = this._start(opts);
    this._starting = p;
    const clear = () => { if (this._starting === p) this._starting = null; };
    p.then(clear, clear);
    return p;
  }

  _start({ readyTimeoutMs = 30000 } = {}) {
    if (this.running) return Promise.resolve();
    this.exited = null;
    this.logTail = [];
    const runner = path.join(this.codeRoot, 'src', 'service', 'ServiceRunner.js');
    this.child = fork(runner, ['--broker'], {
      execPath: this.execPath,
      cwd: this.codeRoot,
      env: { ...process.env, ...this.env, ELECTRON_RUN_AS_NODE: '1', MAILSOCKET_NO_AUTOBUILD: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    });
    this._rotateLog();
    const keep = (d) => {
      const lines = String(d).split(/\r?\n/).filter(Boolean);
      for (const l of lines) { this.logTail.push(l); if (this.logTail.length > 60) this.logTail.shift(); }
      if (this.logPath && lines.length) {
        try { fs.appendFileSync(this.logPath, lines.map((l) => `${new Date().toISOString()} ${l}`).join('\n') + '\n'); } catch (_) { /* a full disk must not stop the broker */ }
      }
    };
    this.child.stdout.on('data', keep);
    this.child.stderr.on('data', keep);
    this.child.on('exit', (code, signal) => { this.exited = { code, signal }; this.emit('exit', this.exited); });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Never leave a half-started broker behind: it would keep the pid file and the ports
        try { this.child.kill(); } catch (_) { /* gone */ }
        done(new Error(`broker did not become ready within ${readyTimeoutMs} ms. ${this.failureSummary()}`));
      }, readyTimeoutMs);
      const done = (err) => {
        clearTimeout(timer);
        this.child.removeListener('message', onMsg);
        this.child.removeListener('exit', onExit);
        err ? reject(err) : resolve();
      };
      const onMsg = (m) => {
        if (!m || m.type !== 'ready') return;
        if (Number.isInteger(m.httpPort)) this.httpPort = m.httpPort;
        if (Number.isInteger(m.wsPort)) this.wsPort = m.wsPort;
        done();
      };
      const onExit = (code) => done(new Error(`broker exited during start (code ${code}). ${this.failureSummary()}`));
      this.child.on('message', onMsg);
      this.child.on('exit', onExit);
    });
  }

  /**
   * The reason a failed start gave, for an error dialog: the last non-stack lines of the broker's output. The raw tail ends
   * in "at ..." stack frames, which hide the actual message (the old dialog showed only those).
   */
  failureSummary(maxLines = 3) {
    const lines = this.logTail.filter((l) => !/^\s+at\s/.test(l));
    return lines.slice(-maxLines).join(' | ');
  }

  /** Keeps one previous log (broker.log.1) so the file cannot grow forever. */
  _rotateLog() {
    if (!this.logPath) return;
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > 2 * 1024 * 1024) fs.renameSync(this.logPath, this.logPath + '.1');
      fs.appendFileSync(this.logPath, `${new Date().toISOString()} --- broker start ---\n`);
    } catch (_) { /* logging is best effort */ }
  }

  /** Clean stop: ask the child to shut down (watchers stopped, state saved), kill only after the timeout. */
  stop() {
    if (!this.running) return Promise.resolve({ clean: true });
    return new Promise((resolve) => {
      let killed = false;
      const timer = setTimeout(() => { killed = true; try { this.child.kill(); } catch (_) { /* gone */ } }, this.stopTimeoutMs);
      this.child.once('exit', () => { clearTimeout(timer); resolve({ clean: !killed }); });
      try { this.child.send({ type: 'shutdown' }); } catch (_) { try { this.child.kill(); } catch (__) { /* gone */ } }
    });
  }

  /** { up, projectCount } from the broker's /health (no secrets). */
  async status() {
    try {
      const r = await getJson(this.httpPort, '/health', this.authToken);
      const b = r.body || {};
      const projects = Array.isArray(b.projects) ? b.projects.length : (typeof b.projectCount === 'number' ? b.projectCount : null);
      return { up: r.status === 200, projectCount: projects };
    } catch (_) {
      return { up: false, projectCount: null };
    }
  }
}

module.exports = { BrokerProcess, isPortFree };
