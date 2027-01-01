/**
 * ServiceRunner.js
 * CLI and background daemon runner for the Event Broker and Agent Adapters.
 * Handles process lifecycle, PID management, configuration loading, .env parsing,
 * and graceful shutdown with state preservation.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const EventBroker = require('../broker/EventBroker');
const ZrokManager = require('./ZrokManager');
const ClaudeAdapter = require('../adapters/ClaudeAdapter');
const CodexAdapter = require('../adapters/CodexAdapter');
const AntigravityAdapter = require('../adapters/AntigravityAdapter');
const { normalizeProjects } = require('../config/ProjectConfig');
const { loadMergedConfig } = require('../config/ConfigLoader');
const { ensureClientBuild } = require('./ClientBuilder');
const Ports = require('../config/Ports');

const CONFIG_PATH = path.resolve(__dirname, '../../config/default.json');
const Paths = require('../config/Paths');
const ENV_PATH = Paths.envPath();
const PID_PATH = Paths.pidPath();

/**
 * Loads .env file if it exists
 */
function loadDotEnv() {
  if (fs.existsSync(ENV_PATH)) {
    try {
      const content = fs.readFileSync(ENV_PATH, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx !== -1) {
          const key = trimmed.substring(0, eqIdx).trim();
          const val = trimmed.substring(eqIdx + 1).trim();
          // A default port written in the file is not a pin (old templates shipped them): see Ports.filePort
          if ((key === 'MAILBOX_WS_PORT' || key === 'MAILBOX_HTTP_PORT') && !Ports.filePort(val)) continue;
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    } catch (_) {}
  }
}

/** True for an actual zrok account token: empty values and the placeholder from config/.env.example do not count */
function hasRealZrokToken(value) {
  const v = String(value || '').trim();
  return v !== '' && !/^your-zrok-token-here$/i.test(v) && !/^<.*>$/.test(v) && !/^changeme$/i.test(v);
}

/**
 * Loads configuration with environment variable overrides
 */
function loadConfig() {
  loadDotEnv();

  // config/default.json (tracked, generic) merged with config/local.json (this machine's projects and paths)
  let config = {};
  try {
    config = loadMergedConfig({ defaultPath: CONFIG_PATH });
  } catch (err) {
    console.warn(`[ServiceRunner] Failed to read configuration: ${err.message}`);
  }
  if (!config.broker) config.broker = {};
  if (!config.agents) config.agents = {};

  // Environment overrides
  if (process.env.MAILBOX_AUTH_TOKEN) config.broker.authToken = process.env.MAILBOX_AUTH_TOKEN;
  if (process.env.MAILBOX_WS_PORT) config.broker.port = parseInt(process.env.MAILBOX_WS_PORT, 10);
  if (process.env.MAILBOX_HTTP_PORT) config.broker.httpPort = parseInt(process.env.MAILBOX_HTTP_PORT, 10);
  // Ports are PREFERRED, not fixed: a busy preferred port is skipped for the next free one (see Ports.js).
  // A port set through the environment / config/.env, or "strictPorts": true / "autoPort": false in config, is pinned.
  {
    const pinned = Ports.pinnedPorts({ config: config.broker });
    const auto = config.broker.autoPort !== false;
    config.broker.autoPortSpec = { ws: auto && !pinned.ws, http: auto && !pinned.http };
  }
  // MAILBOX_PATH overrides the legacy single mailbox, or the default project's mailbox
  if (process.env.MAILBOX_PROJECT) config.defaultProject = process.env.MAILBOX_PROJECT.trim().toLowerCase();
  if (process.env.MAILBOX_PATH) {
    if (config.projects && Object.keys(config.projects).length > 0) {
      const id = config.defaultProject || Object.keys(config.projects)[0];
      if (config.projects[id]) {
        config.projects[id].mailbox = { ...(config.projects[id].mailbox || {}), path: process.env.MAILBOX_PATH };
      }
    } else {
      config.mailbox = { ...(config.mailbox || {}), path: process.env.MAILBOX_PATH };
    }
  }

  // The shipped config/.env.example carries a placeholder token: it must never switch the tunnel on
  if (hasRealZrokToken(process.env.ZROK_TOKEN)) {
    if (!config.zrok) config.zrok = {};
    config.zrok.token = process.env.ZROK_TOKEN;
    if (config.zrok.enabled === undefined) config.zrok.enabled = true;
  }
  if (process.env.ZROK_BIN) {
    if (!config.zrok) config.zrok = {};
    config.zrok.binPath = process.env.ZROK_BIN;
  }

  // The auth token is a secret: it must come from config/.env (or the environment), never a default
  const tok = config.broker && config.broker.authToken;
  if (!tok || tok === 'mailbox-socket-secret-token') {
    throw new Error('MAILBOX_AUTH_TOKEN is not set (or is the old default). Run "npm run setup" (creates a random token in config/.env) before starting.');
  }

  // Normalize "projects" (or the legacy single "mailbox") into a validated project list.
  // Fallback paths are applied here; missing mailboxes are reported, not created.
  // No project yet is a normal first-run state: the dashboard offers "New project".
  const { defaultProject, projects } = normalizeProjects(config);
  if (projects.length === 0) {
    console.log('[ServiceRunner] No project configured yet. Create one in the dashboard ("New project") or run: npm run project:add -- --name "My Project"');
  }
  for (const p of projects) {
    if (p.usingFallback) {
      console.log(`[ServiceRunner] [${p.id}] Primary mailbox not found, using fallback: ${p.mailboxPath}`);
    } else if (!fs.existsSync(p.mailboxPath)) {
      console.warn(`[ServiceRunner] [${p.id}] Warning: Configured mailbox does not exist at '${p.mailboxPath}'`);
    }
  }
  config.projectList = projects;
  config.defaultProject = defaultProject;
  const def = projects.find(p => p.id === defaultProject) || projects[0];
  // Legacy consumers (adapters) read config.mailbox: point it at the default project
  config.mailbox = def
    ? { ...(config.mailbox || {}), path: def.mailboxPath, mutexName: def.mutexName, projectId: def.id, headerFormat: def.headerFormat }
    : { ...(config.mailbox || {}) };

  return config;
}

// Note: a pid file naming a live pid is trusted. A recycled pid on Windows is not detectable safely here (adapters-only runs
// write a pid file but no runtime file, and a starting broker has no runtime file yet), so probing ports was deliberately skipped.
function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Only a pid file that still holds OUR pid may be deleted by us (a newer broker may have replaced it). */
function removePidFileIfOurs() {
  try {
    if (parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10) === process.pid) fs.unlinkSync(PID_PATH);
  } catch (_) { /* gone or unreadable */ }
}

/**
 * zrok shares are touched on stop only when the tunnel is enabled in config (or asked for with --zrok):
 * with zrok disabled, a share found by port may well belong to something else (a developer's own tunnel).
 */
function shouldCleanupZrok(config, args = []) {
  return !!((config && config.zrok && config.zrok.enabled === true) || args.includes('--zrok'));
}

async function queryStatus(httpPort = 8766) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${httpPort}/status`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_) {
          resolve(data);
        }
      });
    });
    req.on('error', err => reject(err));
  });
}

/**
 * The tunnel target. A target that points at this machine's preferred HTTP port follows the port the broker
 * really got; any other target (a custom host or port) is left exactly as configured.
 */
function zrokTargetFor(config, actualHttpPort) {
  const t = config.zrok && config.zrok.target;
  if (!t) return `http://127.0.0.1:${actualHttpPort}`;
  try {
    const u = new URL(t);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    // the preferred port, or the shipped default (8766, in config/default.json) when the port was pinned elsewhere:
    // both mean "this broker", so follow the port it really listens on. Any other local port is a deliberate choice.
    const followsBroker = Number(u.port) === Number(config.broker && config.broker.httpPort) || Number(u.port) === 8766;
    if (local && followsBroker && Number(u.port) !== Number(actualHttpPort)) {
      return `${u.protocol}//${u.hostname}:${actualHttpPort}`;
    }
  } catch (_) { /* not a URL: use as is */ }
  return t;
}

async function main() {
  // When the desktop app that started us dies, our stdout/stderr pipes break. Logging into a broken pipe raises EPIPE, which
  // (unhandled) would crash the process in the middle of its shutdown and leave the pid / runtime files behind.
  for (const stream of [process.stdout, process.stderr]) {
    if (stream && typeof stream.on === 'function') stream.on('error', () => { /* nobody is reading the output any more */ });
  }
  const args = process.argv.slice(2);
  const mode = args[0] || '--all';

  if (mode === '--status') {
    const config = loadConfig();
    try {
      const status = await queryStatus(Ports.resolvePorts({ config: config.broker }).httpPort);
      console.log('\n=== MailBox Socket Tactics Status ===');
      console.log(JSON.stringify(status, null, 2));
      process.exit(0);
    } catch (err) {
      console.log('\n[ServiceRunner] Service is NOT running or HTTP port unreachable: ' + err.message);
      process.exit(1);
    }
  }

  if (mode === '--stop') {
    // Release lingering zrok cloud shares: ONLY when the tunnel is enabled (never touch shares of an unconfigured zrok)
    try {
      const config = loadConfig();
      if (shouldCleanupZrok(config, args)) {
        const zrokManager = new ZrokManager({
          binPath: config.zrok?.binPath,
          target: zrokTargetFor(config, Ports.resolvePorts({ config: config.broker }).httpPort),
          token: config.zrok?.token || process.env.ZROK_TOKEN,
          enabled: true
        });
        zrokManager.cleanupStaleShares();
      }
    } catch (_) {}

    if (fs.existsSync(PID_PATH)) {
      const pid = parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGINT');
          console.log(`[ServiceRunner] Sent SIGINT to process PID ${pid}`);
        } catch (err) {
          console.error(`[ServiceRunner] Failed to stop process ${pid}: ${err.message}`);
        }
        // On Windows the SIGINT above ends the process without running its shutdown handler
        Ports.clearRuntime({ pid });
      }
      try { fs.unlinkSync(PID_PATH); } catch (_) {}
    } else {
      console.log('[ServiceRunner] No .service.pid file found.');
    }
    process.exit(0);
  }

  // Prevent duplicate daemon execution. The pid file is created EXCLUSIVELY ('wx'): two starts at the same moment cannot both
  // pass. This matters more now that a busy port is skipped instead of failing, because the port conflict used to be the
  // last line of defence against two brokers working on one home.
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(PID_PATH, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' || attempt >= 3) throw err;
      let existingPid = 0;
      try { existingPid = parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10); } catch (_) { /* vanished: retry */ }
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        const live = Ports.readRuntime();
        console.error(`[ServiceRunner] Service is already running with PID ${existingPid}${live ? ` (WebSocket ${live.wsPort}, HTTP ${live.httpPort})` : ''}. Aborting start.`);
        process.exit(1);
      }
      try { fs.unlinkSync(PID_PATH); } catch (_) { /* stale pid file: removed, retry */ }
    }
  }

  // Shutdown requests (desktop app IPC, signals, parent gone) can arrive while the broker is still starting: install the
  // handlers NOW and queue the request; it runs as soon as startup is complete (see `shutdownImpl` below).
  let shutdownImpl = null;
  let shutdownRequested = false;
  const requestShutdown = () => {
    if (shutdownImpl) shutdownImpl();
    else shutdownRequested = true;
  };
  process.on('SIGINT', requestShutdown);
  process.on('SIGTERM', requestShutdown);
  // Started by the desktop app (child_process.fork): a clean stop on Windows cannot use signals
  process.on('message', (m) => { if (m === 'shutdown' || (m && m.type === 'shutdown')) requestShutdown(); });
  // The desktop app that started us is gone (crashed or killed): without this the broker keeps running, holds the pid file and
  // the ports, and the next app launch fails with "already running".
  if (typeof process.send === 'function') process.on('disconnect', requestShutdown);
  // Last-chance cleanup on any normal exit (a hard kill cannot run it; readers then ignore the files once the pid is gone)
  process.on('exit', () => { Ports.clearRuntime({ pid: process.pid }); removePidFileIfOurs(); });

  const config = loadConfig();
  // The previous run's ports (its process is gone, or the pid guard above would have stopped us): tried right after
  // the preferred ones so the broker keeps a stable address across restarts.
  const previous = Ports.readRuntime({ requireAlive: false });
  const lastUsedPorts = previous ? { ws: previous.wsPort, http: previous.httpPort } : null;
  if (mode === '--broker' || mode === '--all') {
    // A runtime file that names ANOTHER live process means another broker owns this home (the pid file was lost, e.g. a slow
    // stop): never start a second one next to it and never delete its file. Only a stale file is cleared.
    const live = Ports.readRuntime();
    if (live && live.pid !== process.pid) {
      console.error(`[ServiceRunner] Another broker (PID ${live.pid}) is already running for this folder on WebSocket ${live.wsPort}, HTTP ${live.httpPort}. Aborting start.`);
      try { fs.unlinkSync(PID_PATH); } catch (_) { /* ours: release it */ }
      process.exit(1);
    }
    Ports.clearRuntime();
  }

  let broker = null;
  let zrokManager = null;
  const adapters = [];

  const startBroker = mode === '--broker' || mode === '--all';
  const startAdapters = mode === '--adapters' || mode === '--all';
  const enableZrok = args.includes('--zrok') || (config.zrok && config.zrok.enabled && process.env.NODE_ENV !== 'test');

  if (startBroker) {
    // Always present (off unless enabled), so the owner can turn remote access on from the dashboard without a restart
    if (process.env.NODE_ENV !== 'test') {
      zrokManager = new ZrokManager({
        binPath: config.zrok && config.zrok.binPath,
        target: zrokTargetFor(config, config.broker.httpPort),
        token: config.zrok && config.zrok.token,
        enabled: Boolean(enableZrok)
      });
      // find out once (in the background) whether this computer's zrok is already signed in, so the dashboard does not
      // ask for a token that is not needed; read-only ("zrok status"), never changes anything
      zrokManager.checkSetup().catch(() => { /* zrok not installed: the dashboard explains it when turning on */ });
    }

    broker = new EventBroker({
      host: config.broker.host,
      port: config.broker.port,
      httpPort: config.broker.httpPort,
      autoPort: config.broker.autoPortSpec,
      lastUsedPorts,
      authToken: config.broker.authToken,
      heartbeatIntervalMs: config.broker.heartbeatIntervalMs,
      clientTimeoutMs: config.broker.clientTimeoutMs,
      leaseTimeoutMs: config.broker.leaseTimeoutMs,
      maxRetries: config.broker.maxRetries,
      backoffInitialMs: config.broker.backoffInitialMs,
      stalledThresholdMinutes: config.broker.stalledThresholdMinutes,
      stalledRenotifyAgent: config.broker.stalledRenotifyAgent,
      stalledEmailOwner: config.broker.stalledEmailOwner,
      projectList: config.projectList,
      defaultProject: config.defaultProject,
      git: config.git, // code progress on cards (Phase 4): read-only git/gh checks in the background
      zrokManager
    });

    await broker.start();

    // The ports are final now: publish them for every client of this home and re-point the tunnel
    const info = broker.getPortInfo();
    try {
      Ports.writeRuntime({
        host: config.broker.host || '127.0.0.1', wsPort: info.port, httpPort: info.httpPort,
        preferredWsPort: info.preferredPort, preferredHttpPort: info.preferredHttpPort
      });
    } catch (err) {
      // The broker is already serving: losing the discovery file must not kill it (clients fall back to the preferred ports)
      console.warn(`[ServiceRunner] Could not write the runtime file (${err.message}); clients will use the preferred ports.`);
    }
    if (zrokManager) zrokManager.target = zrokTargetFor(config, info.httpPort);

    // Build the dashboard when it is missing or older than its sources. Runs in the background:
    // the broker is already up, and the page shows "being built" and reloads itself until it is ready.
    if (!(config.dashboard && config.dashboard.autoBuild === false)) {
      broker.setClientBuildState('building');
      ensureClientBuild({ log: console }).then((result) => {
        broker.setClientBuildState(result.status === 'failed' ? 'failed' : 'ready', result.reason || '');
      }).catch((err) => {
        broker.setClientBuildState('failed', err.message);
      });
    }

    if (zrokManager && zrokManager.enabled) {
      // Start zrok tunnel asynchronously so broker is available immediately
      zrokManager.start().catch((err) => {
        console.warn(`[ServiceRunner] zrok tunnel startup error: ${err.message}`);
      });
    }
  }

  if (startAdapters && !config.mailbox.path) {
    console.warn('[ServiceRunner] Adapters not started: no project exists yet (create one first).');
  } else if (startAdapters) {
    // Same process as the broker: its real port. Adapters-only mode joins an already running broker: ask the runtime file.
    const wsPortForAdapters = broker ? broker.port : Ports.resolvePorts({ config: config.broker }).wsPort;
    const brokerUrl = `ws://${config.broker.host}:${wsPortForAdapters}`;
    // Adapters-only mode joins a broker that may restart on other ports: re-resolve on every reconnect
    const resolveBrokerUrl = broker ? null : () => `ws://${config.broker.host}:${Ports.resolvePorts({ config: config.broker }).wsPort}`;

    if (config.agents.Claude && config.agents.Claude.enabled) {
      const claude = new ClaudeAdapter({
        ...config.agents.Claude,
        statePath: Paths.dataPath('adapter_state_Claude.json'),
        dispatchBroadcast: config.agents.Claude.dispatchBroadcast === true,
        brokerUrl,
        resolveBrokerUrl,
        authToken: config.broker.authToken,
        mailboxPath: config.mailbox.path,
        projectId: config.mailbox.projectId,
        headerFormat: config.mailbox.headerFormat,
        mutexName: config.mailbox.mutexName
      });
      claude.start();
      adapters.push(claude);
    }

    if (config.agents.Codex && config.agents.Codex.enabled) {
      const codex = new CodexAdapter({
        ...config.agents.Codex,
        statePath: Paths.dataPath('adapter_state_Codex.json'),
        dispatchBroadcast: config.agents.Codex.dispatchBroadcast === true,
        brokerUrl,
        resolveBrokerUrl,
        authToken: config.broker.authToken,
        mailboxPath: config.mailbox.path,
        projectId: config.mailbox.projectId,
        headerFormat: config.mailbox.headerFormat,
        mutexName: config.mailbox.mutexName
      });
      codex.start();
      adapters.push(codex);
    }

    if (config.agents.Antigravity && config.agents.Antigravity.enabled) {
      const antigravity = new AntigravityAdapter({
        ...config.agents.Antigravity,
        statePath: Paths.dataPath('adapter_state_Antigravity.json'),
        dispatchBroadcast: config.agents.Antigravity.dispatchBroadcast === true,
        brokerUrl,
        resolveBrokerUrl,
        authToken: config.broker.authToken,
        mailboxPath: config.mailbox.path,
        projectId: config.mailbox.projectId,
        headerFormat: config.mailbox.headerFormat,
        mutexName: config.mailbox.mutexName
      });
      antigravity.start();
      adapters.push(antigravity);
    }
  }

  console.log(`[ServiceRunner] MailBox Socket Tactics running (PID: ${process.pid}) in mode ${mode}`);

  let shuttingDown = false;
  const shutdown = async () => {
    // SIGINT and the IPC 'shutdown' message can both arrive: run the sequence once
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[ServiceRunner] Initiating shutdown...');
    // Deadline: a hung step (a zrok command, a client that never closes) must not outlive the desktop app's own kill timer
    // and skip the cleanup below, so after this the pid / runtime files are released and the process ends anyway.
    const deadline = setTimeout(() => {
      console.error('[ServiceRunner] Shutdown took too long; exiting.');
      Ports.clearRuntime({ pid: process.pid });
      removePidFileIfOurs();
      process.exit(0);
    }, 6000);
    Ports.clearRuntime({ pid: process.pid }); // first: nobody should be pointed at ports that are closing
    try {
      for (const adapter of adapters) {
        try { adapter.stop(); } catch (_) {}
      }
      // The broker first (state saved, sockets closed); the tunnel (slow, blocking commands) last
      if (broker) await broker.stop();
      // only a tunnel that is on (or running) is stopped: never touch zrok shares the owner did not turn on here
      if (zrokManager && (zrokManager.enabled || zrokManager.process)) await zrokManager.stop();
    } catch (err) {
      console.error(`[ServiceRunner] Error during shutdown: ${err.message}`);
    }
    clearTimeout(deadline);
    removePidFileIfOurs();
    console.log('[ServiceRunner] Shutdown complete.');
    process.exit(0);
  };

  // An exception nobody caught must not end the broker (that takes the dashboard and every agent connection down with it).
  // Log it and keep serving; a burst of them means the process is unhealthy, so then exit and let the desktop app restart it.
  const recentFaults = [];
  const onFault = (kind) => (err) => {
    console.error(`[ServiceRunner] ${kind}: ${err && err.stack ? err.stack : err}`);
    const now = Date.now();
    recentFaults.push(now);
    while (recentFaults.length && now - recentFaults[0] > 60000) recentFaults.shift();
    if (recentFaults.length > 10) {
      console.error('[ServiceRunner] Too many unexpected errors in a minute; exiting so the app can restart the broker.');
      process.exit(1);
    }
  };
  process.on('uncaughtException', onFault('Uncaught exception'));
  process.on('unhandledRejection', onFault('Unhandled rejection'));

  shutdownImpl = shutdown;
  if (typeof process.send === 'function') {
    // The desktop app learns the real ports from here (they differ from the preferred ones when those were busy)
    const ready = { type: 'ready', pid: process.pid, mode };
    if (broker) { const pi = broker.getPortInfo(); ready.wsPort = pi.port; ready.httpPort = pi.httpPort; ready.host = config.broker.host || '127.0.0.1'; }
    try { process.send(ready); } catch (_) { /* parent gone */ }
  }
  // A shutdown that arrived during startup runs now that everything it must stop exists
  if (shutdownRequested) shutdown();
}

if (require.main === module) {
  main().catch(err => {
    console.error(`[ServiceRunner] Fatal startup error: ${err.message}\n${err.stack}`);
    removePidFileIfOurs();
    Ports.clearRuntime({ pid: process.pid });
    process.exit(1);
  });
}

module.exports = { main, loadConfig, hasRealZrokToken, zrokTargetFor, shouldCleanupZrok, removePidFileIfOurs };
