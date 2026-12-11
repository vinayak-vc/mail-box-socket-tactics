/**
 * Ports.js
 * Dynamic broker ports + runtime discovery.
 *
 * The broker PREFERS the configured ports (default WS 8765, HTTP 8766). When a preferred port is busy and the
 * port is not pinned, the broker binds the next free one and publishes what it really got in
 * <home>/data/runtime.json. Every client (MCP server, scripts/post.js, app-watch, doctor, status, the desktop
 * shell) resolves the broker through this module, so a moved port never breaks a connection.
 *
 * Resolution order for a CLIENT, per port:
 *   1. explicit option / command-line argument
 *   2. environment variable (MAILBOX_WS_PORT / MAILBOX_HTTP_PORT)   - an env var is a PIN
 *   3. runtime.json written by a LIVE broker of the same home        - the truth while the broker runs
 *   4. configuration (config/default.json + local.json -> broker.port / broker.httpPort)
 *   5. built-in default (8765 / 8766)
 *
 * Pins: a port set through the environment (or "strictPorts": true in config) is never moved; if it is busy the
 * broker fails with a clear error, exactly as before.
 *
 * Plain Node, no Electron API. The runtime file holds no secret (ports, pid, host).
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const Paths = require('./Paths');

const DEFAULT_WS_PORT = 8765;
const DEFAULT_HTTP_PORT = 8766;
const SCAN_SPAN = 50; // preferred+1 ... preferred+50 are tried before asking the OS for any free port
const RUNTIME_FILE = 'runtime.json';

const isPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;

function toPort(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : parseInt(String(v).trim(), 10);
  return isPort(n) ? n : null;
}

function runtimePath(dataDir = Paths.dataDir()) {
  return path.join(dataDir, RUNTIME_FILE);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * The live broker's ports, or null. A file whose process is gone (crash, power loss) is ignored,
 * so a stale file can never point a client at the wrong place.
 * @param {{ dataDir?: string, requireAlive?: boolean }} [o]
 */
function readRuntime(o = {}) {
  const requireAlive = o.requireAlive !== false;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(runtimePath(o.dataDir), 'utf8')); } catch (_) { return null; }
  const wsPort = toPort(raw && raw.wsPort);
  const httpPort = toPort(raw && raw.httpPort);
  if (!wsPort || !httpPort) return null;
  const pid = Number.isInteger(raw.pid) ? raw.pid : 0;
  if (requireAlive && !isPidAlive(pid)) return null;
  return { wsPort, httpPort, host: typeof raw.host === 'string' && raw.host ? raw.host : '127.0.0.1', pid, startedAt: raw.startedAt || '' };
}

/**
 * A port value read from a config/.env FILE. The shipped template used to contain MAILBOX_WS_PORT=8765 and
 * MAILBOX_HTTP_PORT=8766 as active lines, which every new home inherited; a value equal to the default says nothing
 * about intent, so it does not count as a pin. Any other value does. (Real environment variables always count.)
 */
function filePort(v) {
  const p = toPort(v);
  return p === DEFAULT_WS_PORT || p === DEFAULT_HTTP_PORT ? null : p;
}

/** Comments out port lines that only repeat the defaults (migrates homes created from the old template). */
function unpinDefaultsInEnvText(text) {
  return String(text).replace(/^([ \t]*)(MAILBOX_(?:WS|HTTP)_PORT)[ \t]*=[ \t]*(8765|8766)[ \t]*(\r?)$/gm,
    '$1# $2=$3  (default; uncomment or change it to pin the port, see README "Ports")$4');
}

/** Atomic write (temp file + rename) so a reader never sees half a file. */
function writeRuntime(info, o = {}) {
  const file = runtimePath(o.dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify({
    wsPort: info.wsPort, httpPort: info.httpPort, host: info.host || '127.0.0.1',
    pid: info.pid || process.pid, startedAt: info.startedAt || new Date().toISOString(),
    preferredWsPort: info.preferredWsPort || info.wsPort, preferredHttpPort: info.preferredHttpPort || info.httpPort
  }, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    // Windows: a reader (antivirus, a client) may hold the target open for a moment -> EPERM/EBUSY/EACCES; retry briefly
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, file); return file; } catch (err) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        const until = Date.now() + 40 * (attempt + 1);
        while (Date.now() < until) { /* short synchronous wait: the broker is not serving yet */ }
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* renamed away, or never written */ }
  }
}

/** Removes the file, but only when it still belongs to `pid` (a newer broker's file is left alone). */
function clearRuntime(o = {}) {
  const file = runtimePath(o.dataDir);
  try {
    if (o.pid) {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cur && cur.pid && cur.pid !== o.pid) return false;
    }
    fs.unlinkSync(file);
    return true;
  } catch (_) { return false; }
}

/**
 * Where a client should connect. `config` is the merged config's `broker` object.
 * Returns { wsPort, httpPort, host, source: { ws, http } } with source in
 * 'explicit' | 'env' | 'runtime' | 'config' | 'default'.
 */
function resolvePorts(o = {}) {
  const env = o.env || process.env;
  const cfg = o.config || {};
  const rt = o.useRuntime === false ? null : readRuntime({ dataDir: o.dataDir });
  const pick = (explicit, envVal, rtVal, cfgVal, dflt) => {
    const cands = [['explicit', toPort(explicit)], ['env', toPort(envVal)], ['runtime', rt ? rtVal : null], ['config', toPort(cfgVal)], ['default', dflt]];
    const hit = cands.find(([, v]) => v);
    return { value: hit[1], source: hit[0] };
  };
  const ws = pick(o.wsPort, env.MAILBOX_WS_PORT, rt && rt.wsPort, cfg.port, DEFAULT_WS_PORT);
  const http = pick(o.httpPort, env.MAILBOX_HTTP_PORT, rt && rt.httpPort, cfg.httpPort, DEFAULT_HTTP_PORT);
  return {
    wsPort: ws.value, httpPort: http.value,
    host: o.host || (rt && rt.host) || cfg.host || '127.0.0.1',
    source: { ws: ws.source, http: http.source }
  };
}

/**
 * Ports the broker must NOT move: set through the environment, or all of them when strictPorts is on.
 * @returns {{ ws: boolean, http: boolean }}
 */
function pinnedPorts(o = {}) {
  const env = o.env || process.env;
  const strict = !!(o.config && o.config.strictPorts);
  return { ws: strict || !!toPort(env.MAILBOX_WS_PORT), http: strict || !!toPort(env.MAILBOX_HTTP_PORT) };
}

/**
 * Ports to try, in order: the preferred one, the one used last time, preferred+1..+SCAN_SPAN, then 0
 * (= let the operating system pick any free port). `avoid` lists ports that are already taken by this broker.
 */
function candidatePorts(preferred, o = {}) {
  const avoid = new Set((o.avoid || []).filter(Boolean));
  const out = [];
  const add = (p) => { if (isPort(p) && !avoid.has(p) && !out.includes(p)) out.push(p); };
  add(preferred);
  add(o.lastUsed);
  for (let i = 1; i <= SCAN_SPAN; i++) add(preferred + i);
  out.push(0);
  return out;
}

/** True when nothing listens on host:port (tries to bind it briefly). */
function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

/** A short human line for logs / the doctor: "WS 8765 -> 8771 (busy)". */
function describeMove(label, preferred, actual) {
  return preferred === actual ? `${label} ${actual}` : `${label} ${preferred} -> ${actual} (preferred port was busy)`;
}

module.exports = {
  DEFAULT_WS_PORT, DEFAULT_HTTP_PORT, SCAN_SPAN, RUNTIME_FILE,
  toPort, filePort, unpinDefaultsInEnvText, runtimePath, readRuntime, writeRuntime, clearRuntime,
  resolvePorts, pinnedPorts, candidatePorts, isPortFree, isPidAlive, describeMove
};
