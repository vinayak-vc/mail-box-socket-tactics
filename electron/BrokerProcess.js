/**
 * BrokerProcess.js  (BT-24)
 * Runs the MailSocket broker (src/service/ServiceRunner.js --broker) as a child process and stops it cleanly.
 * Plain Node, no Electron API, so it is unit-tested without Electron. Inside the app the child is the app binary
 * itself in node mode (ELECTRON_RUN_AS_NODE=1); in tests it is plain node.
 */
const { fork } = require('child_process');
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
  start({ readyTimeoutMs = 30000 } = {}) {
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
    const keep = (d) => {
      for (const l of String(d).split(/\r?\n/)) if (l) { this.logTail.push(l); if (this.logTail.length > 60) this.logTail.shift(); }
    };
    this.child.stdout.on('data', keep);
    this.child.stderr.on('data', keep);
    this.child.on('exit', (code, signal) => { this.exited = { code, signal }; this.emit('exit', this.exited); });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new Error(`broker did not become ready within ${readyTimeoutMs} ms`)), readyTimeoutMs);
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
      const onExit = (code) => done(new Error(`broker exited during start (code ${code}). ${this.logTail.slice(-5).join(' | ')}`));
      this.child.on('message', onMsg);
      this.child.on('exit', onExit);
    });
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
