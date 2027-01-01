/**
 * EventBroker.js
 * Hardened, persistent WebSocket and HTTP Event Broker for AI-agent communication.
 * Manages authenticated client sockets, heartbeats, channel subscriptions,
 * durable task states, atomic leases, periodic renewals, retries, dead letters,
 * agent registry, activity logging, service management, and dashboard API.
 */

const http = require('http');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const Ports = require('../config/Ports');
const {
  EVENT_TYPES,
  PROCESSING_STATUS,
  isRecipientMatch,
  normalizeAgentId,
  parseMailboxMessages,
  agentTypeOf,
  isInstanceId
} = require('../protocol/MessageProtocol');
const MailboxWatcher = require('./MailboxWatcher');
const StateStore = require('./StateStore');
const AgentRegistry = require('./AgentRegistry');
const ActivityLogger = require('./ActivityLogger');
const ServiceController = require('./ServiceController');
const PromptGenerator = require('./PromptGenerator');
const ProjectCreator = require('../config/ProjectCreator');
const { inspectProjectFolder } = require('../config/ProjectScanner');
const LoopDetector = require('../domain/LoopDetector');
const { computeMessageChecksum, detectIntegrityViolations } = require('../domain/MailboxIntegrity');
const { computeFlowMetrics } = require('../domain/FlowMetricsService');
const { ownedBy: workerBelongsTo, isHolder } = require('../domain/TaskDomainService');
const AgentKeyStore = require('./AgentKeyStore');
const ChatStore = require('./ChatStore');
const HogwartsCast = require('../config/HogwartsCast');
const JoinRequests = require('./JoinRequests');
const MailboxDomainService = require('../domain/MailboxDomainService');
const { backupProject } = require('../ops/BackupManager');
const { runDoctor } = require('../ops/Doctor');
const AppGateway = require('../gateway/AppGateway');
const HeadlessResponder = require('../gateway/HeadlessResponder');
const { readJsonFile, LOCAL_CONFIG_PATH } = require('../config/ConfigLoader');
const AgentConfigInstaller = require('../setup/AgentConfigInstaller');
const { normalizeProjects, LEGACY_PROJECT_ID, findProjectByMailboxPath } = require('../config/ProjectConfig');

/** Thrown when a request names a project that is not configured */
class UnknownProjectError extends Error {
  constructor(id) {
    super(`Unknown project '${id}'`);
    this.statusCode = 404;
  }
}

class EventBroker {
  constructor(config = {}) {
    this.host = config.host || '127.0.0.1';
    this.port = config.port || 8765;
    this.httpPort = config.httpPort || 8766;
    // Ports asked for. With autoPort a busy preferred port is skipped for the next free one (see _bindPorts);
    // this.port / this.httpPort always hold the ports actually bound once start() has resolved.
    this.preferredPort = this.port;
    this.preferredHttpPort = this.httpPort;
    const ap = config.autoPort;
    this.autoPort = { ws: ap === true || !!(ap && ap.ws), http: ap === true || !!(ap && ap.http) };
    this.lastUsedPorts = config.lastUsedPorts || null; // { ws, http } from the previous run, tried right after the preferred ones
    // No fixed fallback: a well-known default would let anyone who has read this source sign in as the owner.
    // ServiceRunner always passes the token from config/.env; a broker built without one gets an unguessable random token.
    this.authToken = config.authToken || require('crypto').randomBytes(32).toString('base64url');
    this.agentTokens = new Map();
    const rawAgentTokens = config.agentTokens || {
      Claude: process.env.MAILBOX_TOKEN_CLAUDE,
      Codex: process.env.MAILBOX_TOKEN_CODEX,
      Antigravity: process.env.MAILBOX_TOKEN_ANTIGRAVITY
    };
    for (const [agent, tok] of Object.entries(rawAgentTokens)) {
      if (tok && String(tok).trim()) {
        this.agentTokens.set(String(agent).toLowerCase(), String(tok).trim());
      }
    }
    this.heartbeatIntervalMs = config.heartbeatIntervalMs || 15000;
    this.clientTimeoutMs = config.clientTimeoutMs || 35000;
    this.leaseTimeoutMs = config.leaseTimeoutMs || 120000;
    this.maxRetries = config.maxRetries !== undefined ? config.maxRetries : 3;
    this.backoffInitialMs = config.backoffInitialMs || 2000;
    this.now = typeof config.now === 'function' ? config.now : () => Date.now();
    this.stalledThresholdMs = (config.stalledThresholdMinutes !== undefined ? config.stalledThresholdMinutes : 15) * 60 * 1000;
    this.stalledRenotifyAgent = Boolean(config.stalledRenotifyAgent);
    this.stalledEmailOwner = Boolean(config.stalledEmailOwner);
    this.stalledCheckIntervalMs = config.stalledCheckIntervalMs || 60000;
    this.backupConfig = config.backup || {};
    // Code progress on cards (Phase 4). Off unless configured (the app passes config/default.json "git"), so tests and
    // embedded brokers never start git processes by surprise.
    this.gitConfig = config.git && config.git.enabled !== false ? config.git : null;
    this.gitTimer = null;
    this.gitFirstRun = null;
    this.backupIntervalMs = config.backupIntervalMs || null;
    this.rootDir = config.rootDir || null;
    this.stalledTimer = null;
    this.backupTimer = null;

    this.wss = null;
    this.httpServer = null;
    this.heartbeatTimer = null;
    this.watcher = null;
    this.startTime = Date.now();
    this.lastError = null;

    // Client connection state (initialized first: domain services reference the telemetry map)
    this.clients = new Map(); // socket -> { agentId, subscriptions: Set, isAlive, connectedAt, workerId, projects }
    this.agentTelemetry = new Map(); // normalizedId -> telemetry state

    this.agentRegistry = new AgentRegistry({
      registryPath: config.registryPath,
      configPath: config.configPath
    });

    this.logger = new ActivityLogger({
      logFilePath: config.logFilePath
    });

    // App gateway: applications ask an AI a question over the socket (see src/gateway/AppGateway.js)
    const gatewayDataDir = config.registryPath ? path.dirname(config.registryPath) : require('../config/Paths').dataDir();
    this.appGateway = new AppGateway({
      now: () => this.now(),
      appsPath: config.appsPath || path.join(gatewayDataDir, 'apps.json'),
      requestsPath: config.appRequestsPath || path.join(gatewayDataDir, 'app_requests.json'),
      limits: config.appGateway || {},
      apps: config.apps || {}
    });
    // Keys for agents on other computers ("Claude-Officelaptop"), made in the dashboard: only their sha256 is stored
    this.agentKeys = new AgentKeyStore({ filePath: config.agentKeysPath || path.join(gatewayDataDir, 'agent_keys.json'), logger: this.logger });
    // Room chat and one-to-one chats between the people on this host and its joined computers (see ChatStore.js)
    this.chatStore = new ChatStore({ filePath: config.chatPath || path.join(gatewayDataDir, 'chat.json'), logger: this.logger });
    // "Team update" messages to the leader agent when computers are added/removed (config.teamNotices === false turns off)
    this.teamNotices = config.teamNotices !== false;
    // other computers asking to join (approved by the owner); kept in memory only
    this.joinRequests = new JoinRequests({ now: () => Date.now() });
    this.appRequestSockets = new Map(); // "app:requestId" -> socket that sent it
    this.appSweepIntervalMs = config.appSweepIntervalMs || 1000;
    this.appSweepTimer = null;
    this.appGateway.on('queued', (r) => this._onAppRequestQueued(r));
    this.appGateway.on('picked', (r) => this._onAppRequestPicked(r));
    this.appGateway.on('settled', (r) => this._onAppRequestSettled(r));
    this.appGateway.on('revoked', (name) => this._closeAppSockets(name));
    // Headless fallback answerer: inert unless the owner switches it on for an app (see src/gateway/HeadlessResponder.js)
    this.headlessResponder = new HeadlessResponder({
      gateway: this.appGateway,
      logger: this.logger,
      dataDir: path.join(gatewayDataDir, 'app-gateway'),
      ...(config.headless || {})
    }).attach();

    this.serviceController = new ServiceController({
      projectRoot: path.resolve(__dirname, '../..'),
      pidPath: require('../config/Paths').pidPath(),
      httpPort: this.httpPort,
      followRuntime: this.autoPort.http // a broker that may move ports restarts itself onto ports it cannot predict
    });

    this.zrokManager = config.zrokManager || null;

    // Where projects created from the dashboard are saved, and what relative project paths resolve against
    // (overridable so tests never touch this machine's real config/local.json or data/)
    this.localConfigPath = config.localConfigPath || LOCAL_CONFIG_PATH;
    this.projectsRoot = config.projectsRoot || undefined;
    this.agentSetup = config.agentSetup || null;

    // ─── Projects ───────────────────────────────────────────────
    // Each project has its own mailbox watcher, StateStore, board and progress reader.
    // Agents, usage, email and the activity log are shared across projects.
    const normalized = Array.isArray(config.projectList)
      ? { defaultProject: config.defaultProject || (config.projectList[0] && config.projectList[0].id), projects: config.projectList }
      : normalizeProjects({ projects: config.projects, defaultProject: config.defaultProject, mailbox: config.mailbox });

    let projectDefs = normalized.projects;
    if (projectDefs.length === 0) {
      // No mailbox configured at all: a watcher-less default project still owns task state
      projectDefs = [this._placeholderDef()];
    }
    this.defaultProjectId = normalized.defaultProject || projectDefs[0].id;

    const { AgentDomainService, UsageDomainService, EmailDomainService } = require('../domain');
    this.projects = new Map(); // projectId -> ProjectContext
    for (const def of projectDefs) {
      const isDefault = def.id === this.defaultProjectId;
      // Broker-level statePath/boardStoragePath (used by tests and legacy callers) apply to the default project
      const resolved = {
        ...def,
        statePath: (isDefault && config.statePath) || def.statePath,
        boardPath: (isDefault && config.boardStoragePath) || def.boardPath
      };
      this.projects.set(def.id, this._createProjectContext(resolved, { isDefault }));
    }

    // Shared (cross-project) domain services
    const defaultCtx = this.projects.get(this.defaultProjectId);
    this.domainServices = {
      ...defaultCtx.services,
      agentService: new AgentDomainService({ agentRegistry: this.agentRegistry, telemetryMap: this.agentTelemetry }),
      usageService: new UsageDomainService({ storagePath: config.usageStoragePath }),
      emailService: new EmailDomainService({
        logger: this.logger,
        getPublicUrl: () => (this.zrokManager ? this.zrokManager.getStatus().publicUrl : null),
        zrokManager: this.zrokManager
      })
    };

    // Backward-compatible aliases: the default project's state store and watcher
    this.stateStore = defaultCtx.stateStore;
    this.watcher = defaultCtx.watcher;

    // Initialize telemetry from registered agents
    for (const a of this.agentRegistry.getAll()) {
      this.agentTelemetry.set(a.id.toLowerCase(), {
        status: a.enabled ? (a.paused ? 'paused' : 'offline') : 'disabled',
        lastHeartbeat: null,
        lastSeen: null,
        currentTaskId: null,
        currentTaskTitle: null,
        project: null,
        completedCount: 0,
        failedCount: 0,
        lastError: null
      });
    }

    this.metrics = {
      connectionsAccepted: 0,
      authFailures: 0,
      notificationsSent: 0,
      acksReceived: 0,
      renewalsReceived: 0,
      retriesTriggered: 0,
      deadLettersCount: 0
    };

    this.distPath = path.resolve(__dirname, '../../client/dist');
    // Dashboard build progress, shown on the placeholder page while client/dist is missing (see ClientBuilder)
    this.clientBuild = { state: 'unknown', message: '' };
    // Tracks which agents have already been logged as dispatched per (project, messageId)
    this.dispatchedAgents = new Map();
    this.loopDetector = new LoopDetector({
      threshold: config.loopThreshold,
      windowMs: config.loopWindowMs
    });
  }

  /**
   * Builds the runtime context for one project: StateStore, project-scoped domain
   * services and (when the mailbox exists) a MailboxWatcher.
   * A missing mailbox is never fatal (default project included): the project starts
   * without a watcher and reports `exists: false` / `watcherError`.
   */
  _createProjectContext(def, { isDefault }) {
    const ctx = {
      id: def.id,
      name: def.name || def.id,
      def,
      isDefault,
      watcher: null,
      watcherError: null
    };

    ctx.stateStore = new StateStore({
      statePath: def.statePath,
      maxRetries: this.maxRetries,
      projectId: def.id
    });

    const { createProjectServices } = require('../domain');
    ctx.services = createProjectServices({
      mailboxPath: def.mailboxPath,
      httpPort: this.httpPort,
      stateStore: ctx.stateStore,
      logger: this.logger,
      projectId: def.id,
      headerFormat: def.headerFormat,
      mutexName: def.mutexName,
      docsDir: def.docsDir,
      boardStoragePath: def.boardPath,
      onEvent: (eventType, data) => this.broadcastDashboardEvent(eventType, { ...(data || {}), project: def.id })
    });

    if (def.mailboxPath) {
      try {
        ctx.watcher = new MailboxWatcher({
          mailboxPath: def.mailboxPath,
          projectId: def.id,
          headerFormat: def.headerFormat,
          debounceIntervalMs: 150,
          pollIntervalMs: def.pollFallbackMs || 10000,
          failFastOnMissing: true
        });
      } catch (err) {
        // Never fatal, not even for the default project: a broker that exits here also takes the dashboard down, so the
        // user could not even open it to fix or remove the project (typical after moving / copying a project folder or
        // installing the app on another machine). The mailbox is still NOT created (no split mailbox): the project just runs
        // without a watcher and reports watcherError / exists:false until its mailbox path is fixed.
        ctx.watcherError = err.message;
        console.warn(`[EventBroker] Project '${def.id}' mailbox unavailable, watcher disabled: ${err.message}`);
      }
    }

    ctx.gitSignals = this._makeGitSignals(ctx);

    if (ctx.watcher) {
      ctx.watcher.on('new_message', (msg) => {
        this.publishMessage(msg, ctx);
      });

      ctx.watcher.on('scan', ({ messages }) => {
        this._handleIntegrityScan(ctx, messages);
      });

      // Usually a hand-edited mailbox: the duplicate heading is not dispatched to anyone
      ctx.watcher.on('duplicate_id', (dup) => {
        console.warn(`[EventBroker] [${def.id}] Duplicate message id ${dup.messageId}: "${dup.headerLine}" (not dispatched)`);
        this.logger.log({
          level: 'WARN',
          type: 'DUPLICATE_MESSAGE_ID',
          project: def.id,
          messageId: dup.messageId,
          details: { headerLine: dup.headerLine, firstHeaderLine: dup.firstHeaderLine },
          summary: `Duplicate id ${dup.messageId} in mailbox (likely hand-written, not via send_message); second copy was not dispatched`
        });
      });

      ctx.watcher.on('error', (err) => {
        this.lastError = `[${def.id}] ${err.message}`;
        console.error(`[EventBroker] MailboxWatcher error (${def.id}): ${err.message}`);
        this.logger.log({
          level: 'ERROR',
          type: 'MAILBOX_ERROR',
          project: def.id,
          summary: `MailboxWatcher error: ${err.message}`
        });
      });
    }

    return ctx;
  }

  /** The read-only git/gh checker of one project, or null (off, no code folder, or it could not start: never fatal) */
  _makeGitSignals(ctx) {
    if (!this.gitConfig || ctx.def.placeholder) return null;
    try {
      const { GitSignalService } = require('../domain/GitSignalService');
      return new GitSignalService({
        projectId: ctx.id,
        workingDir: ctx.def.workingDir || null,
        getBoard: () => ctx.services.boardService.getBoard(),
        config: { gh: this.gitConfig.gh !== false, prIntervalMinutes: this.gitConfig.prIntervalMinutes || 10 },
        logger: this.logger,
        broadcast: (event, data) => this.broadcastDashboardEvent(event, { ...(data || {}), project: ctx.id })
      });
    } catch (err) {
      console.warn(`[EventBroker] Code progress is off for project '${ctx.id}': ${err.message}`);
      return null;
    }
  }

  /** Checks every project's code folder, one project at a time (background timer only; never inside a request or a lock) */
  async refreshGitSignals() {
    if (this._gitRunning) return;
    this._gitRunning = true;
    try {
      for (const ctx of Array.from(this.projects.values())) {
        if (!ctx.gitSignals) continue;
        try { await ctx.gitSignals.refresh(); } catch (err) { console.warn(`[EventBroker] Git check failed for '${ctx.id}': ${err.message}`); }
      }
    } finally {
      this._gitRunning = false;
    }
  }

  /** Every Needs You item of a project: the list and the badge count come from here, so they always match */
  _needsYouAll(ctx, messages) {
    const { getNeedsYouItems } = require('../domain/NeedsYouService');
    const items = getNeedsYouItems({
      messages,
      boardTasks: ctx.services && ctx.services.boardService ? (ctx.services.boardService.getBoard().tasks || []) : [],
      stalledMessages: ctx.stateStore ? ctx.stateStore.getStalledTasks() : [],
      gitSignals: ctx.gitSignals ? ctx.gitSignals.getCached() : null
    });
    return [...items, ...this._needsYouExtras(ctx)];
  }

  /**
   * Resolves a project id (or null/undefined for the default project) to its context.
   * @throws {UnknownProjectError}
   */
  getProject(projectId) {
    const id = projectId ? String(projectId).trim().toLowerCase() : this.defaultProjectId;
    const ctx = this.projects.get(id);
    if (!ctx) throw new UnknownProjectError(projectId);
    return ctx;
  }

  /** Resolves the project named in a JSON request body, falling back to the query-scoped one */
  _projectFromBody(body, fallback) {
    return body && typeof body === 'object' && body.project ? this.getProject(body.project) : fallback;
  }

  /** Public summary of every configured project (for /api/projects and the dashboard picker) */
  listProjects() {
    const all = Array.from(this.projects.values());
    // The placeholder only shows while no real project exists (first-run state)
    const visible = all.some(c => !c.def.placeholder) ? all.filter(c => !c.def.placeholder) : all;
    return visible.map(ctx => {
      const tasks = Array.from(ctx.stateStore.tasks.values());
      return {
        id: ctx.id,
        name: ctx.name,
        isDefault: ctx.isDefault,
        placeholder: Boolean(ctx.def.placeholder),
        mailboxPath: ctx.def.mailboxPath,
        exists: ctx.def.mailboxPath ? fs.existsSync(ctx.def.mailboxPath) : false,
        headerFormat: ctx.def.headerFormat || 'broker',
        uuid: ctx.def.uuid || null,
        importedAt: ctx.def.importedAt || null,
        watcherRunning: !!(ctx.watcher && ctx.watcher.isWatching),
        watcherError: ctx.watcherError,
        taskCounts: {
          pending: tasks.filter(t => t.status === PROCESSING_STATUS.PENDING).length,
          running: tasks.filter(t => t.status === PROCESSING_STATUS.RUNNING || t.status === PROCESSING_STATUS.CLAIMED).length,
          completed: tasks.filter(t => t.status === PROCESSING_STATUS.COMPLETED).length,
          deadLetters: ctx.stateStore.deadLetters.size
        }
      };
    });
  }

  /**
   * Adds a project while the broker is running (no restart). `def` is a normalized definition
   * (see ProjectConfig.normalizeProject). The first real project replaces the first-run placeholder
   * and becomes the default.
   */
  async addProject(def, { makeDefault = false } = {}) {
    if (this.projects.has(def.id)) throw new Error(`Project '${def.id}' already exists.`);
    const placeholder = Array.from(this.projects.values()).find(c => c.def.placeholder);
    const becomesDefault = makeDefault || Boolean(placeholder);

    const ctx = this._createProjectContext(def, { isDefault: false });
    this.projects.set(def.id, ctx);
    ctx.stateStore.reconcileCrashedTasks();
    if (ctx.watcher) {
      try {
        await ctx.watcher.initBaseline();
        ctx.watcher.start();
        console.log(`[EventBroker] Watching new project '${ctx.id}' mailbox: ${def.mailboxPath}`);
      } catch (err) {
        ctx.watcherError = err.message;
        ctx.watcher.stop();
        console.warn(`[EventBroker] New project '${ctx.id}' watcher failed to start: ${err.message}`);
      }
    }

    if (placeholder) this._dropProject(placeholder.id);
    if (becomesDefault) this._setDefaultProject(def.id);

    this.logger.log({ level: 'INFO', type: 'PROJECT_ADDED', project: def.id, summary: `Project '${def.name}' (${def.id}) added` });
    this.broadcastDashboardEvent('PROJECTS_CHANGED', { added: def.id });
    return ctx;
  }

  /**
   * Removes a project from the running broker. Its mailbox, board and task state files are not touched.
   * Removing the last project brings the first-run placeholder back.
   */
  removeProject(projectId) {
    const ctx = this.getProject(projectId);
    const wasDefault = ctx.id === this.defaultProjectId;
    this._dropProject(ctx.id);

    if (this.projects.size === 0) {
      const placeholderDef = this._placeholderDef();
      this.projects.set(placeholderDef.id, this._createProjectContext(placeholderDef, { isDefault: false }));
      this._setDefaultProject(placeholderDef.id);
    } else if (wasDefault) {
      this._setDefaultProject(this.projects.keys().next().value);
    }

    this.logger.log({ level: 'WARN', type: 'PROJECT_REMOVED', project: ctx.id, summary: `Project '${ctx.name}' (${ctx.id}) removed from MailSocket (files kept)` });
    this.broadcastDashboardEvent('PROJECTS_CHANGED', { removed: ctx.id });
    return ctx.id;
  }

  /** Stands in until the first real project is created (dashboard or `npm run project:add`) */
  _placeholderDef() {
    // Under the writable HOME, never the code folder: an installed app (C:\Program Files) cannot write next to its own code.
    // In development the home IS the repository, so nothing changes there.
    const dir = path.resolve(this.projectsRoot || require('../config/Paths').home(), 'data/projects/_placeholder');
    return {
      id: LEGACY_PROJECT_ID, name: 'Default', mailboxPath: null, headerFormat: 'broker', mutexName: null,
      statePath: path.join(dir, 'mailbox_state.json'), boardPath: path.join(dir, 'board.json'),
      docsDir: null, legacy: true, placeholder: true
    };
  }

  _dropProject(id) {
    const ctx = this.projects.get(id);
    if (!ctx) return;
    if (ctx.watcher) ctx.watcher.stop();
    if (ctx.gitSignals) { try { ctx.gitSignals.stop(); } catch (_) { /* nothing running */ } }
    this.projects.delete(id);
    this._purgeProjectRuntimeState(id);
  }

  /** Forgets per-project in-memory dedupe/loop state so a re-created project with the same id starts clean */
  _purgeProjectRuntimeState(id) {
    const prefix = `${id}:`;
    try {
      for (const k of Array.from(this.dispatchedAgents.keys())) if (String(k).startsWith(prefix)) this.dispatchedAgents.delete(k);
      if (this.loopDetector && this.loopDetector.pairs) {
        for (const k of Array.from(this.loopDetector.pairs.keys())) if (String(k).startsWith(prefix)) this.loopDetector.pairs.delete(k);
      }
      for (const st of this.clients.values()) {
        if (!st || !st.deliveredMessages) continue;
        for (const k of Array.from(st.deliveredMessages)) if (String(k).startsWith(prefix)) st.deliveredMessages.delete(k);
      }
      for (const t of this.agentTelemetry.values()) {
        if (t && t.project === id) { t.project = null; t.currentTaskId = null; t.currentTaskTitle = null; if (t.status === 'working') t.status = 'idle'; }
      }
    } catch (err) {
      console.warn(`[EventBroker] purge of project '${id}' runtime state failed: ${err.message}`);
    }
  }

  _setDefaultProject(id) {
    this.defaultProjectId = id;
    for (const c of this.projects.values()) c.isDefault = c.id === id;
    const defaultCtx = this.projects.get(id);
    this.stateStore = defaultCtx.stateStore;
    this.watcher = defaultCtx.watcher;
    if (this.domainServices) Object.assign(this.domainServices, defaultCtx.services);
  }

  /** Number of authenticated sockets currently bound to an agent id */
  _countAgentSockets(normId, exceptWs = null) {
    let n = 0;
    for (const [ws, st] of this.clients.entries()) {
      if (ws !== exceptWs && st.authenticated && st.agentId && st.agentId.toLowerCase() === normId) n++;
    }
    return n;
  }

  /**
   * Broadcasts structured real-time events to connected dashboard clients
   */
  broadcastDashboardEvent(eventType, data) {
    const payload = JSON.stringify({
      type: 'DASHBOARD_EVENT',
      eventType,
      data,
      timestamp: new Date().toISOString()
    });

    for (const [ws, state] of this.clients.entries()) {
      if (state.authenticated && state.subscriptions.has('dashboard')) {
        try {
          ws.send(payload);
        } catch (_) {}
      }
    }
  }

  /**
   * Binds the WebSocket and HTTP servers. Binding IS the availability check (no "is it free?" probe that
   * could race with another program). Without autoPort only the configured port is tried, exactly as before.
   * Afterwards this.port / this.httpPort are the real ports and every holder of the old numbers is updated.
   */
  async _bindPorts() {
    const last = this.lastUsedPorts || {};
    const retryable = (err) => err && (err.code === 'EADDRINUSE' || err.code === 'EACCES');

    // WebSocket server
    const wsCandidates = this.autoPort.ws
      ? Ports.candidatePorts(this.preferredPort, { lastUsed: last.ws, avoid: [this.preferredHttpPort] })
      : [this.preferredPort];
    let lastErr = null;
    for (const cand of wsCandidates) {
      try {
        this.wss = await new Promise((resolve, reject) => {
          const wss = new WebSocket.Server({ host: this.host, port: cand, maxPayload: 524288 }, () => resolve(wss));
          wss.on('error', reject);
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!retryable(err)) break;
      }
    }
    if (lastErr || !this.wss) throw lastErr || new Error('WebSocket server did not start');
    this.port = this.wss.address().port;
    console.log(`[EventBroker] WebSocket Server running on ws://${this.host}:${this.port}`);

    // HTTP server
    const httpCandidates = this.autoPort.http
      ? Ports.candidatePorts(this.preferredHttpPort, { lastUsed: last.http, avoid: [this.port] })
      : [this.httpPort];
    lastErr = null;
    for (const cand of httpCandidates) {
      try {
        this.httpServer = await new Promise((resolve, reject) => {
          const srv = http.createServer((req, res) => {
            try {
              const r = this.handleHttpRequest(req, res);
              // handleHttpRequest may be async: a rejected promise must not become an unhandled rejection
              if (r && typeof r.catch === 'function') r.catch((err) => this._httpFailure(res, err));
            } catch (err) {
              this._httpFailure(res, err);
            }
          });
          srv.once('error', reject);
          srv.listen(cand, this.host, () => { srv.removeListener('error', reject); srv.on('error', () => {}); resolve(srv); });
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!retryable(err)) break;
      }
    }
    if (lastErr || !this.httpServer) {
      // Do not leave the WebSocket server listening when the broker as a whole cannot start
      try { this.wss.close(); } catch (_) { /* already closed */ }
      this.wss = null;
      throw lastErr || new Error('HTTP server did not start');
    }
    this.httpPort = this.httpServer.address().port;
    console.log(`[EventBroker] HTTP API Server running on http://${this.host}:${this.httpPort}`);

    // Everything that captured the preferred numbers before the real ones were known
    if (this.serviceController) this.serviceController.httpPort = this.httpPort;
    for (const ctx of this.projects.values()) {
      if (ctx.services && ctx.services.mailboxService) ctx.services.mailboxService.httpPort = this.httpPort;
    }
    if (this.port !== this.preferredPort || this.httpPort !== this.preferredHttpPort) {
      const msg = `Preferred port busy; using ${Ports.describeMove('WS', this.preferredPort, this.port)}, ${Ports.describeMove('HTTP', this.preferredHttpPort, this.httpPort)}`;
      console.warn(`[EventBroker] ${msg}`);
      this.logger.log({ level: 'WARN', type: 'PORT_MOVED', summary: msg });
    }
  }

  /** { port, httpPort, preferredPort, preferredHttpPort, moved } for status endpoints and the dashboard. */
  getPortInfo() {
    return {
      port: this.port, httpPort: this.httpPort,
      preferredPort: this.preferredPort, preferredHttpPort: this.preferredHttpPort,
      moved: this.port !== this.preferredPort || this.httpPort !== this.preferredHttpPort
    };
  }

  /**
   * Starts WebSocket and HTTP servers
   */
  async start() {
    for (const ctx of this.projects.values()) {
      // 1. Reconcile crashed tasks from previous broker run
      const reconciled = ctx.stateStore.reconcileCrashedTasks();
      if (reconciled > 0) {
        console.log(`[EventBroker] [${ctx.id}] Reconciled ${reconciled} unfinished tasks from previous session.`);
        this.logger.log({
          level: 'WARN',
          type: 'TASK_RECONCILED',
          project: ctx.id,
          summary: `Reconciled ${reconciled} unfinished tasks from previous session.`
        });
      }

      // 2. Initialize MailboxWatcher baseline if configured (fatal only for the default project)
      if (ctx.watcher) {
        try {
          await ctx.watcher.initBaseline();
          ctx.watcher.start();
          if (ctx.stateStore && !ctx.stateStore.getMailboxChecksums()) {
            this._rebaselineIntegrity(ctx);
          }
          console.log(`[EventBroker] Watching project '${ctx.id}' mailbox: ${ctx.def.mailboxPath}`);
        } catch (err) {
          if (ctx.isDefault) throw err;
          ctx.watcherError = err.message;
          ctx.watcher.stop();
          console.warn(`[EventBroker] Project '${ctx.id}' watcher failed to start: ${err.message}`);
        }
      }
    }

    // 3 + 4. Start the WebSocket server and the companion HTTP server (triggers, health, status, API, Control Center UI),
    // both bound to localhost only. A busy port is skipped for the next free one when autoPort allows it.
    await this._bindPorts();
    this.wss.on('connection', (ws, req) => {
      if (!this._wsOriginAllowed(req)) {
        console.warn(`[EventBroker] Rejected WebSocket from a different website (Origin: ${String(req.headers.origin).slice(0, 100)})`);
        try { ws.close(1008, 'Origin not allowed'); } catch (_) { /* already gone */ }
        return;
      }
      this.handleConnection(ws, req);
    });

    // Support WebSocket upgrade directly on HTTP server (for remote tunneling via zrok)
    this.httpServer.on('upgrade', (req, socket, head) => {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    // 5. Start Heartbeat Timer
    // Every timer body is guarded: an exception escaping a setInterval callback (a file-lock timeout, EPERM on the state file)
    // would end the whole broker process, and with it the dashboard and every agent connection.
    this.heartbeatTimer = setInterval(() => this._guarded('heartbeat', () => this.runHeartbeat()), this.heartbeatIntervalMs);
    this.stalledTimer = setInterval(() => this._guarded('stalled check', () => this.checkStalledMessages()), this.stalledCheckIntervalMs);
    if (this.stalledTimer.unref) this.stalledTimer.unref();
    this.appSweepTimer = setInterval(() => this._guarded('app sweep', () => this.appGateway.sweep()), this.appSweepIntervalMs);
    if (this.appSweepTimer.unref) this.appSweepTimer.unref();
    if (this.gitConfig) {
      const everyMs = Math.max(1, Number(this.gitConfig.intervalMinutes) || 3) * 60 * 1000;
      this.gitTimer = setInterval(() => this._guarded('git signals', () => this.refreshGitSignals()), everyMs);
      if (this.gitTimer.unref) this.gitTimer.unref();
      this.gitFirstRun = setTimeout(() => this._guarded('git signals', () => this.refreshGitSignals()), 15000);
      if (this.gitFirstRun.unref) this.gitFirstRun.unref();
    }
    const backupEnabled = this.backupConfig.enabled !== false;
    if (backupEnabled) {
      const intervalMs = this.backupIntervalMs || ((this.backupConfig.intervalHours || 24) * 60 * 60 * 1000);
      this.backupTimer = setInterval(() => this._guarded('scheduled backup', () => this.runScheduledBackups()), intervalMs);
      if (this.backupTimer.unref) this.backupTimer.unref();
    }

    this.logger.log({
      level: 'INFO',
      type: 'SERVER_STARTED',
      summary: `EventBroker started on WS :${this.port}, HTTP :${this.httpPort}`
    });
  }

  /**
   * Handles incoming WebSocket connection
   */
  handleConnection(ws, req) {
    const clientIp = req.socket.remoteAddress;
    this.metrics.connectionsAccepted++;

    const clientState = {
      authenticated: false,
      agentId: null,
      subscriptions: new Set(),
      isAlive: true,
      connectedAt: new Date().toISOString()
    };
    this.clients.set(ws, clientState);

    // Timeout if client doesn't authenticate in 10s
    const authTimeout = setTimeout(() => {
      if (!clientState.authenticated) {
        console.warn(`[EventBroker] Authentication timeout for connection from ${clientIp}`);
        this.metrics.authFailures++;
        try {
          ws.send(JSON.stringify({
            type: EVENT_TYPES.AUTH_RESPONSE,
            success: false,
            error: 'Authentication timeout'
          }));
          ws.terminate();
        } catch (_) {}
      }
    }, 10000);

    ws.on('message', (data) => {
      try {
        if (data.length > 524288) { // 512 KB payload limit
          console.warn('[EventBroker] Message exceeds 512KB limit. Terminating connection.');
          ws.terminate();
          return;
        }
        const message = JSON.parse(data.toString());
        this.handleClientMessage(ws, clientState, message, authTimeout);
      } catch (err) {
        console.error(`[EventBroker] Invalid JSON from client: ${err.message}`);
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Malformed JSON payload' }));
      }
    });

    ws.on('pong', () => { clientState.isAlive = true; });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (clientState.isApp) {
        this._onAppDisconnected(ws, clientState);
        return;
      }
      const agentId = clientState.agentId || 'unauthenticated';
      console.log(`[EventBroker] Client disconnected: ${agentId}`);
      this.clients.delete(ws);

      if (clientState.authenticated && clientState.agentId) {
        const normId = clientState.agentId.toLowerCase();
        // Several sessions may share one agent id (e.g. two Claude windows each running
        // an MCP server). The agent is offline only when its last socket closes.
        if (this._countAgentSockets(normId) > 0) return;

        const telem = this.agentTelemetry.get(normId);
        if (telem) {
          telem.status = 'offline';
          telem.lastSeen = new Date().toISOString();
        }

        this.logger.log({
          level: 'INFO',
          type: 'AGENT_DISCONNECTED',
          agentId: clientState.agentId,
          summary: `Agent ${clientState.agentId} disconnected.`
        });

        this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', {
          agentId: clientState.agentId,
          status: 'offline'
        });
      }
    });

    ws.on('error', (err) => {
      console.warn(`[EventBroker] Socket error for ${clientState.agentId || 'unknown'}: ${err.message}`);
    });
  }

  /**
   * Processes messages from connected clients with mandatory authentication checks
   */
  handleClientMessage(ws, clientState, msg, authTimeout) {
    // 1. Unauthenticated client can ONLY send AUTH_REQUEST
    if (!clientState.authenticated) {
      if (msg.type === 'APP_AUTH') {
        return this._handleAppAuth(ws, clientState, msg, authTimeout);
      }
      if (msg.type !== EVENT_TYPES.AUTH_REQUEST) {
        this.metrics.authFailures++;
        console.warn(`[EventBroker] Rejected unauthenticated event type '${msg.type}'`);
        ws.send(JSON.stringify({
          type: 'ERROR',
          error: 'Authentication required before executing operations'
        }));
        return ws.terminate();
      }

      // Validate Auth Request (per-agent token when configured, otherwise shared token)
      const claimedNorm = msg.agentId ? String(normalizeAgentId(msg.agentId) || msg.agentId).toLowerCase() : '';
      const expectedAgentToken = claimedNorm ? this.agentTokens.get(claimedNorm) : null;
      const isAgentTokenValid = Boolean(expectedAgentToken && msg.token && this._tokensEqual(msg.token, expectedAgentToken));
      const isSharedToken = Boolean(!expectedAgentToken && msg.token && this._tokensEqual(msg.token, this.authToken));
      if (!isSharedToken && !isAgentTokenValid) {
        this.metrics.authFailures++;
        console.warn(`[EventBroker] Authentication failure: invalid token provided for agent '${msg.agentId || 'unknown'}'`);
        ws.send(JSON.stringify({
          type: EVENT_TYPES.AUTH_RESPONSE,
          success: false,
          error: 'Invalid authentication credentials'
        }));
        return ws.terminate();
      }

      clearTimeout(authTimeout);
      clientState.authenticated = true;
      clientState.agentId = normalizeAgentId(msg.agentId) || 'UnknownAgent';
      // A client may name its worker, but only one of its own ("claude-..." for Claude): never another agent's worker
      clientState.workerId = msg.workerId && workerBelongsTo(msg.workerId, String(clientState.agentId).toLowerCase()) ? String(msg.workerId) : null;
      clientState.instanceId = msg.instanceId ? String(msg.instanceId).slice(0, 128) : null;
      clientState.responder = msg.responder === true; // wants APP_REQUEST_NOTIFY (the app-watch watcher sets this)

      // Optional project scope: a client that lists projects only receives their notifications
      if (Array.isArray(msg.projects) && msg.projects.length > 0) {
        clientState.projects = new Set(msg.projects.map(p => String(p).toLowerCase()).filter(p => this.projects.has(p)));
      } else {
        clientState.projects = null; // all projects
      }

      // Auto-subscribe ONLY to own canonical name and party code, or dashboard
      const normId = clientState.agentId.toLowerCase();

      // Several live sessions may legitimately share an agent id (e.g. two Claude windows,
      // each with its own MCP server). Kicking the older socket made the two clients evict
      // each other on every reconnect (connect/disconnect loop every few seconds), so only a
      // socket from the SAME client instance (same instanceId) is treated as stale.
      if (clientState.instanceId) {
        for (const [otherWs, otherState] of this.clients.entries()) {
          if (otherWs !== ws && otherState.authenticated && otherState.instanceId === clientState.instanceId &&
              otherState.agentId && otherState.agentId.toLowerCase() === normId) {
            try {
              otherWs.terminate();
            } catch (_) {}
            this.clients.delete(otherWs);
          }
        }
      }
      const alreadyOnline = this._countAgentSockets(normId, ws) > 0;

      clientState.subscriptions.add(normId);

      if (normId === 'dashboard') {
        clientState.subscriptions.add('dashboard');
      }

      // Update telemetry
      let telem = this.agentTelemetry.get(normId);
      if (!telem) {
        telem = {
          status: 'idle',
          lastHeartbeat: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
          currentTaskId: null,
          currentTaskTitle: null,
          completedCount: 0,
          failedCount: 0,
          lastError: null
        };
        this.agentTelemetry.set(normId, telem);
      } else {
        // Another live session of this agent may be mid-task: keep its status
        if (!alreadyOnline || telem.status === 'offline') telem.status = 'idle';
        telem.lastHeartbeat = new Date().toISOString();
        telem.lastSeen = new Date().toISOString();
      }

      const sessionCount = this._countAgentSockets(normId);
      console.log(`[EventBroker] Agent authenticated successfully: ${clientState.agentId}` +
        (sessionCount > 1 ? ` (${sessionCount} concurrent sessions)` : ''));
      this.logger.log({
        level: 'INFO',
        type: 'AGENT_CONNECTED',
        agentId: clientState.agentId,
        summary: `Agent ${clientState.agentId} authenticated successfully.`
      });

      this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', {
        agentId: clientState.agentId,
        status: telem.status
      });

      ws.send(JSON.stringify({
        type: EVENT_TYPES.AUTH_RESPONSE,
        success: true,
        agentId: clientState.agentId
      }));
      return;
    }

    // 2. Authenticated operations
    if (clientState.isApp) return this._handleAppMessage(ws, clientState, msg);
    switch (msg.type) {
      case EVENT_TYPES.SUBSCRIBE: {
        const requested = Array.isArray(msg.channels) ? msg.channels : [msg.channel || clientState.agentId];
        const granted = [];

        for (const ch of requested) {
          const norm = String(ch).toLowerCase();
          const ownId = clientState.agentId.toLowerCase();

          // Strict channel permission check:
          const isOwnParty = (ownId === 'claude' && (norm === 'c' || norm === 'claude')) ||
                             (ownId === 'codex' && (norm === 'x' || norm === 'codex')) ||
                             (ownId === 'antigravity' && (norm === 'a' || norm === 'ag' || norm === 'antigravity')) ||
                             (ownId === 'owner' && (norm === 'h' || norm === 'owner')) ||
                             (ownId === 'dashboard' && norm === 'dashboard') ||
                             (norm === ownId);

          if (isOwnParty) {
            clientState.subscriptions.add(norm);
            granted.push(norm);
          } else {
            console.warn(`[EventBroker] Denied unauthorized subscription to '${ch}' for agent '${clientState.agentId}'`);
          }
        }

        ws.send(JSON.stringify({
          type: EVENT_TYPES.SUBSCRIBE_ACK,
          grantedChannels: granted
        }));
        break;
      }

      case EVENT_TYPES.PONG: {
        clientState.isAlive = true;
        const telem = this.agentTelemetry.get(clientState.agentId.toLowerCase());
        if (telem) {
          telem.lastHeartbeat = new Date().toISOString();
          telem.lastSeen = new Date().toISOString();
        }
        break;
      }

      // Task operations take an optional `project` (default project when omitted)
      case EVENT_TYPES.MESSAGE_ACK:
      case EVENT_TYPES.LEASE_RENEW:
      case EVENT_TYPES.REPLAY_REQUEST: {
        let ctx;
        try {
          ctx = this.getProject(msg.project);
        } catch (err) {
          ws.send(JSON.stringify({ type: 'ERROR', error: err.message, messageId: msg.messageId || null }));
          break;
        }
        if (msg.type === EVENT_TYPES.MESSAGE_ACK) {
          this.metrics.acksReceived++;
          const ackResult = this.handleMessageAck(clientState.agentId, msg, ctx, clientState.workerId);
          if (ackResult && ackResult.error) {
            ws.send(JSON.stringify({ type: 'ERROR', error: ackResult.error, messageId: msg.messageId || null }));
          }
        } else if (msg.type === EVENT_TYPES.LEASE_RENEW) {
          this.metrics.renewalsReceived++;
          this.handleLeaseRenew(ws, clientState, msg, ctx);
        } else {
          this.handleReplayRequest(ws, clientState, msg, ctx);
        }
        break;
      }

      case 'AGENT_STATUS_UPDATE': {
        const normId = clientState.agentId.toLowerCase();
        let telem = this.agentTelemetry.get(normId);
        if (telem) {
          if (msg.status) telem.status = msg.status;
          if (msg.currentTaskId !== undefined) {
            telem.currentTaskId = msg.currentTaskId;
            telem.project = msg.currentTaskId ? (msg.project || clientState.project || telem.project || null) : null;
          }
          if (msg.currentTaskTitle !== undefined) telem.currentTaskTitle = msg.currentTaskTitle;
          telem.lastHeartbeat = new Date().toISOString();
          telem.lastSeen = new Date().toISOString();
        }
        this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', {
          agentId: clientState.agentId,
          status: msg.status || 'idle',
          project: msg.project || clientState.project || undefined,
          currentTaskId: msg.currentTaskId,
          currentTaskTitle: msg.currentTaskTitle
        });
        break;
      }

      default: {
        console.warn(`[EventBroker] Unknown event type '${msg.type}' from ${clientState.agentId}`);
        ws.send(JSON.stringify({ type: 'ERROR', error: `Unknown event type '${msg.type}'` }));
      }
    }
  }

  /**
   * Periodic heartbeat to detect dead connections and check for expired task leases
   */
  runHeartbeat() {
    // Check client socket liveness
    for (const [ws, state] of this.clients.entries()) {
      if (!state.isAlive) {
        console.warn(`[EventBroker] Dropping dead connection for ${state.agentId || 'unauthenticated'}`);
        ws.terminate();
        this.clients.delete(ws);

        if (state.agentId && this._countAgentSockets(state.agentId.toLowerCase()) === 0) {
          const telem = this.agentTelemetry.get(state.agentId.toLowerCase());
          if (telem) {
            telem.status = 'offline';
            telem.lastSeen = new Date().toISOString();
          }
          this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', {
            agentId: state.agentId,
            status: 'offline'
          });
        }
        continue;
      }

      state.isAlive = false;
      try {
        if (state.isApp) ws.ping();
        else ws.send(JSON.stringify({ type: EVENT_TYPES.PING, timestamp: new Date().toISOString() }));
      } catch (err) {
        ws.terminate();
        this.clients.delete(ws);
      }
    }

    // Check for expired task leases in every project's StateStore
    const now = Date.now();
    for (const ctx of this.projects.values()) {
      for (const [msgId, task] of ctx.stateStore.tasks.entries()) {
        if ((task.status === PROCESSING_STATUS.CLAIMED || task.status === PROCESSING_STATUS.RUNNING) &&
            task.leaseExpiresAt > 0 && now > task.leaseExpiresAt) {
          // markFailed clears claimOwner, so capture it first for logging
          const expiredOwner = task.claimOwner;
          console.warn(`[EventBroker] [${ctx.id}] Lease expired for message ${msgId} assigned to ${expiredOwner}`);
          const failResult = ctx.stateStore.markFailed(msgId, expiredOwner, 'Lease expired without renewal or completion');

          this.logger.log({
            level: 'WARN',
            type: 'LEASE_EXPIRED',
            messageId: msgId,
            agentId: expiredOwner,
            project: ctx.id,
            summary: `Lease expired for message ${msgId} assigned to ${expiredOwner}`
          });

          if (failResult.retry) {
            this.metrics.retriesTriggered++;
            console.log(`[EventBroker] Retrying expired message ${msgId} (attempt ${failResult.attempt}/${failResult.maxAttempts})`);
            this.publishMessage({
              messageId: msgId,
              sender: task.sender,
              recipientRaw: task.recipient,
              _isRetry: true
            }, ctx);
          } else {
            this.metrics.deadLettersCount++;
            console.error(`[EventBroker] [DEAD LETTER] Message ${msgId} moved to DLQ: Lease expired after max retries`);
            this.logger.log({
              level: 'ERROR',
              type: 'DEAD_LETTER',
              messageId: msgId,
              project: ctx.id,
              summary: `Message ${msgId} moved to DLQ after lease expiration.`
            });
          }

          this.broadcastDashboardEvent('TASK_LIFECYCLE', {
            messageId: msgId,
            status: task.status,
            project: ctx.id,
            task
          });
        }
      }
    }
  }

  _isBroadcastOrOwner(recipientStr) {
    const r = String(recipientStr || '').trim().toLowerCase();
    return !r || r === 'all' || r === 'owner' || r === 'h' || r === 'human';
  }

  /**
   * Scans open/pending tasks across projects for unclaimed messages past stalledThresholdMs.
   */
  // ─── App gateway ────────────────────────────────────────────

  /**
   * HTTP side of the gateway.
   *  Responders (any valid token; with the shared token the body/query must name the agent):
   *    GET  /api/app-requests?state=queued&app=   list requests (payload included)
   *    POST /api/app-requests/claim  { requestId, app? }
   *    POST /api/app-requests/reply  { requestId, app?, payload }
   *    POST /api/app-requests/fail   { requestId, app?, code?, message? }
   *  Owner only (shared token + local request, never a per-agent token):
   *    GET /api/apps, POST /api/apps {name}, POST /api/apps/:name/rotate|revoke|headless, DELETE /api/apps/:name,
   *    GET /api/app-requests/log
   * Tokens are only ever returned by create and rotate, once.
   */
  async _handleGatewayHttp(req, res, url, identity, readJsonBody) {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (!identity.ok) {
      this.metrics.authFailures++;
      return send(401, { error: 'Unauthorized' });
    }
    const p = url.pathname;
    const isOwner = identity.isShared && this.isLocalBrowserRequest(req);
    const ownerOnly = () => {
      if (isOwner) return true;
      send(403, { error: 'Forbidden: app management needs the owner token from a local request' });
      return false;
    };
    const agentFor = (body) => {
      if (identity.instance) return identity.instance; // a computer key acts as its computer, never as the plain type
      if (identity.agent) return normalizeAgentId(identity.agent) || identity.agent;
      const named = body && body.agent ? body.agent : url.searchParams.get('agent');
      return named ? (normalizeAgentId(named) || String(named)) : null;
    };
    const gw = this.appGateway;
    try {
      // ── responders
      if (req.method === 'GET' && p === '/api/app-requests') {
        const list = gw.list({ state: url.searchParams.get('state') || undefined, app: url.searchParams.get('app') || undefined, limit: url.searchParams.get('limit') || undefined });
        return send(200, { requests: list.map(r => AppGateway.view(r)) });
      }
      if (req.method === 'GET' && p === '/api/app-requests/log') {
        if (!ownerOnly()) return;
        const list = gw.list({ app: url.searchParams.get('app') || undefined, limit: Number(url.searchParams.get('limit')) || 100 });
        return send(200, { requests: list.reverse().map(r => AppGateway.view(r, { previewChars: 160 })) });
      }
      if (req.method === 'POST' && ['/api/app-requests/claim', '/api/app-requests/reply', '/api/app-requests/fail'].includes(p)) {
        const body = await readJsonBody();
        const agent = agentFor(body);
        if (!agent) return send(400, { error: 'agent is required when the shared token is used' });
        const found = gw.findByRequestId(String(body.requestId || ''), body.app ? String(body.app) : null);
        if (found.error) return send(found.error.code === 'AMBIGUOUS' ? 400 : 404, { error: found.error.message, code: found.error.code });
        const r = found.record;
        const result = p.endsWith('/claim') ? gw.claim(r.app, r.requestId, agent)
          : p.endsWith('/reply') ? gw.answer(r.app, r.requestId, agent, body.payload)
          : gw.fail(r.app, r.requestId, agent, body.code, body.message);
        if (result.error) return send(result.error.code === 'NOT_AVAILABLE' || result.error.code === 'NOT_YOURS' ? 409 : result.error.code === 'NOT_FOUND' ? 404 : 400, { error: result.error.message, code: result.error.code });
        return send(200, { success: true, request: AppGateway.view(result.record) });
      }

      // ── owner: app management
      if (req.method === 'GET' && p === '/api/apps') {
        if (!ownerOnly()) return;
        return send(200, { apps: this.appsOverview() });
      }
      if (req.method === 'POST' && p === '/api/apps') {
        if (!ownerOnly()) return;
        const body = await readJsonBody();
        const created = gw.createApp(body.name);
        this.logger.log({ level: 'INFO', type: 'APP_CREATED', summary: `App '${created.name}' created.`, details: { app: created.name } });
        return send(201, { app: created.name, token: created.token, note: 'Copy the token now: it is shown once and is not stored.' });
      }
      const m = /^\/api\/apps\/([^/]+)(?:\/(rotate|revoke|headless))?$/.exec(p);
      if (m) {
        if (!ownerOnly()) return;
        const name = decodeURIComponent(m[1]);
        if (!gw.getApp(name)) return send(404, { error: `Unknown app '${name}'` });
        if (req.method === 'POST' && m[2] === 'rotate') {
          const rotated = gw.rotateApp(name);
          this._closeAppSockets(rotated.name);
          this.logger.log({ level: 'INFO', type: 'APP_TOKEN_ROTATED', summary: `App '${rotated.name}' token rotated.`, details: { app: rotated.name } });
          return send(200, { app: rotated.name, token: rotated.token, note: 'Copy the token now: it is shown once and is not stored.' });
        }
        if (req.method === 'POST' && m[2] === 'revoke') {
          gw.revokeApp(name);
          this.logger.log({ level: 'WARN', type: 'APP_REVOKED', summary: `App '${name}' revoked.`, details: { app: name } });
          return send(200, { app: name, revoked: true });
        }
        if (req.method === 'POST' && m[2] === 'headless') {
          const body = await readJsonBody();
          const headless = gw.setHeadless(name, { enabled: body.enabled === true });
          this.logger.log({ level: 'WARN', type: 'APP_HEADLESS_CHANGED', summary: `Headless responder for app '${name}' is now ${headless.enabled ? 'ON' : 'OFF'}.`, details: { app: name, enabled: headless.enabled } });
          return send(200, { app: name, headless });
        }
        if (req.method === 'DELETE' && !m[2]) {
          gw.deleteApp(name);
          this.logger.log({ level: 'WARN', type: 'APP_DELETED', summary: `App '${name}' deleted.`, details: { app: name } });
          return send(200, { app: name, deleted: true });
        }
      }
      return send(404, { error: 'Not found' });
    } catch (err) {
      return send(err.statusCode || 400, { error: err.message });
    }
  }

  _handleAppAuth(ws, clientState, msg, authTimeout) {
    const name = AppGateway.normalizeAppName(msg.app);
    if (!name || !this.appGateway.verifyApp(name, msg.token)) {
      this.metrics.authFailures++;
      this.logger.log({ level: 'WARN', type: 'APP_AUTH_FAILED', summary: 'An app connection failed authentication.' });
      try { ws.send(JSON.stringify({ type: 'APP_ERROR', code: 'UNAUTHORIZED', message: 'Invalid app credentials' })); } catch (_) {}
      return ws.terminate();
    }
    clearTimeout(authTimeout);
    clientState.authenticated = true;
    clientState.isApp = true;
    clientState.appName = name;
    clientState.agentId = null;
    clientState.appRequestTimes = [];
    this.logger.log({ level: 'INFO', type: 'APP_CONNECTED', summary: `App '${name}' connected.`, details: { app: name } });
    this.broadcastDashboardEvent('APP_STATUS_CHANGE', { app: name, online: true });
    try { ws.send(JSON.stringify({ type: 'APP_AUTH_OK', app: name })); } catch (_) {}
  }

  _handleAppMessage(ws, clientState, msg) {
    const send = (obj) => { try { ws.send(JSON.stringify(obj)); } catch (_) {} };
    if (msg.type === 'APP_REQUEST') {
      // the envelope field "type" is APP_REQUEST, so the kind of request travels as "requestType"
      const result = this.appGateway.submit(clientState.appName, { ...msg, type: msg.requestType });
      if (result.error) {
        return send({ type: 'APP_ERROR', requestId: typeof msg.requestId === 'string' ? msg.requestId : null, code: result.error.code, message: result.error.message });
      }
      const rec = result.record;
      this.appRequestSockets.set(`${rec.app}:${rec.requestId}`, ws);
      if (result.duplicate && rec.state === 'answered') {
        return send({ type: 'APP_RESPONSE', requestId: rec.requestId, payload: rec.answer });
      }
      if (result.duplicate && (rec.state === 'failed' || rec.state === 'expired')) {
        return send({ type: 'APP_ERROR', requestId: rec.requestId, code: rec.error && rec.error.code, message: rec.error && rec.error.message });
      }
      return send({ type: 'APP_ACK', requestId: rec.requestId, state: rec.state === 'picked' ? 'picked' : 'queued' });
    }
    if (msg.type === 'PONG') { clientState.isAlive = true; return; }
    send({ type: 'APP_ERROR', requestId: typeof msg.requestId === 'string' ? msg.requestId : null, code: 'BAD_REQUEST', message: `Unsupported message type '${String(msg.type).slice(0, 40)}' for an app connection` });
  }

  _appSockets(name) {
    const out = [];
    for (const [ws, st] of this.clients.entries()) {
      if (st.isApp && st.authenticated && st.appName === name) out.push(ws);
    }
    return out;
  }

  _closeAppSockets(name) {
    for (const ws of this._appSockets(name)) {
      try { ws.send(JSON.stringify({ type: 'APP_ERROR', code: 'UNAUTHORIZED', message: 'This app token was revoked' })); } catch (_) {}
      try { ws.terminate(); } catch (_) {}
      this.clients.delete(ws);
    }
  }

  _onAppDisconnected(ws, clientState) {
    this.clients.delete(ws);
    const name = clientState.appName;
    if (this._appSockets(name).length > 0) return;
    this.logger.log({ level: 'INFO', type: 'APP_DISCONNECTED', summary: `App '${name}' disconnected.`, details: { app: name } });
    this.broadcastDashboardEvent('APP_STATUS_CHANGE', { app: name, online: false });
  }

  _onAppRequestQueued(r) {
    this.logger.log({
      level: 'INFO', type: 'APP_REQUEST_QUEUED',
      summary: `App '${r.app}' request ${r.requestId} (${r.type}, ${r.payloadBytes} bytes) queued.`,
      details: { app: r.app, requestId: r.requestId, type: r.type, bytes: r.payloadBytes }
    });
    const preview = AppGateway.view(r, { previewChars: 120 }).payloadPreview;
    for (const [ws, st] of this.clients.entries()) {
      if (!st.authenticated || st.isApp || !st.responder) continue;
      // A responder bound to specific projects only hears about requests that name one of them
      if (r.project && st.projects instanceof Set && !st.projects.has(String(r.project).toLowerCase())) continue;
      try {
        ws.send(JSON.stringify({ type: 'APP_REQUEST_NOTIFY', requestId: r.requestId, app: r.app, requestType: r.type, preview }));
      } catch (_) { /* a dead responder socket is cleaned up by the heartbeat */ }
    }
    this.broadcastDashboardEvent('APP_REQUEST_EVENT', { app: r.app, requestId: r.requestId, state: 'queued' });
  }

  _onAppRequestPicked(r) {
    this.logger.log({ level: 'INFO', type: 'APP_REQUEST_PICKED', agentId: r.pickedBy, summary: `${r.pickedBy} picked app request ${r.requestId} from '${r.app}'.`, details: { app: r.app, requestId: r.requestId } });
    this.broadcastDashboardEvent('APP_REQUEST_EVENT', { app: r.app, requestId: r.requestId, state: 'picked' });
  }

  _onAppRequestSettled(r) {
    const key = `${r.app}:${r.requestId}`;
    let ws = this.appRequestSockets.get(key);
    this.appRequestSockets.delete(key);
    const frame = r.state === 'answered'
      ? { type: 'APP_RESPONSE', requestId: r.requestId, payload: r.answer }
      : { type: 'APP_ERROR', requestId: r.requestId, code: r.error && r.error.code, message: r.error && r.error.message };
    if (!ws || ws.readyState !== WebSocket.OPEN) ws = this._appSockets(r.app)[0] || null; // the sender reconnected: use the live socket
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(frame)); } catch (_) {}
    }
    this.logger.log({
      level: r.state === 'answered' ? 'INFO' : 'WARN',
      type: r.state === 'answered' ? 'APP_REQUEST_ANSWERED' : 'APP_REQUEST_FAILED',
      agentId: r.pickedBy || undefined,
      summary: r.state === 'answered'
        ? `App request ${r.requestId} from '${r.app}' answered by ${r.pickedBy}.`
        : `App request ${r.requestId} from '${r.app}' ended: ${r.error && r.error.code}.`,
      details: { app: r.app, requestId: r.requestId, code: r.error && r.error.code }
    });
    this.broadcastDashboardEvent('APP_REQUEST_EVENT', { app: r.app, requestId: r.requestId, state: r.state });
  }

  /** Dashboard view of the apps: no secrets. */
  appsOverview() {
    const stats = this.appGateway.stats();
    return this.appGateway.listApps().map(a => ({
      ...a,
      online: this._appSockets(a.name).length > 0,
      stats: stats[a.name] || { queued: 0, picked: 0, answered: 0, failed: 0, expired: 0, lastAnsweredAt: null }
    }));
  }

  /**
   * Owner items that are not mailbox messages or cards: mailbox edits, paused agent loops (both with a button in the
   * dashboard) and app requests nobody answered recently.
   */
  _needsYouExtras(ctx) {
    const items = [];
    for (const a of (ctx.stateStore ? ctx.stateStore.getIntegrityAlerts() : [])) items.push(a);
    for (const lp of (this.loopDetector ? this.loopDetector.getPausedPairs(ctx.id) : [])) {
      items.push({
        kind: 'loop_suspected',
        pair: lp.pairKey,
        agentA: lp.agentA,
        agentB: lp.agentB,
        heldCount: lp.heldCount || 0,
        project: ctx.id,
        summary: `Loop suspected between ${lp.agentA} and ${lp.agentB} (${lp.heldCount || 0} held)`
      });
    }
    // App requests are not tied to a project: show them once, in the default project, instead of in every project
    if (ctx.id !== this.defaultProjectId) return items;
    const since = this.now() - 30 * 60 * 1000;
    const unanswered = {};
    for (const r of this.appGateway.list({ state: 'expired' })) {
      if (r.error && r.error.code === 'NO_AGENT_AVAILABLE' && r.answeredAt >= since) {
        const u = unanswered[r.app] || (unanswered[r.app] = { count: 0, lastAt: 0 });
        u.count++;
        u.lastAt = Math.max(u.lastAt, r.answeredAt);
      }
    }
    for (const [app, u] of Object.entries(unanswered)) {
      items.push({
        kind: 'app_unanswered',
        app,
        count: u.count,
        lastAt: u.lastAt,
        summary: `App '${app}' sent ${u.count} request(s) in the last 30 minutes that no AI answered. Open a Claude or Antigravity chat and start npm run app-watch (see the Apps tab).`
      });
    }
    // Computers asking to join this team wait for the owner (Needs You lists them once, in the default project)
    for (const r of this.joinRequests.list()) {
      items.push({
        kind: 'join_request',
        requestId: r.id,
        computer: r.computer,
        agents: r.agents,
        code: r.code,
        summary: `"${r.computer}" wants to join with ${r.agents.join(', ')}. Check that it shows the code ${r.code}, then approve it in AI Agents.`
      });
    }
    return items;
  }

  /** When any card of the project last changed (moved, edited or commented), in ms. 0 when unknown. */
  _boardChangedAtMs(ctx) {
    try {
      const board = ctx && ctx.services && ctx.services.boardService ? ctx.services.boardService.getBoard() : null;
      let latest = 0;
      for (const t of (board && board.tasks) || []) {
        const ms = Date.parse(t.updatedAt);
        if (Number.isFinite(ms) && ms > latest) latest = ms;
      }
      return latest;
    } catch (_) {
      return 0;
    }
  }

  /** One note to the owner per pause, so held messages are never silent. Never throws. */
  _postLoopNote(ctx, a, b, count) {
    try {
      const svc = ctx && ctx.services && ctx.services.mailboxService;
      if (!svc || typeof svc.postMessage !== 'function') return;
      Promise.resolve(svc.postMessage({
        as: 'C',
        to: 'H',
        body: `MailSocket loop protection: ${a} <-> ${b} exchanged ${count} messages in a row with no card moved and no status change, so delivery between them is paused. Messages sent now are held (they stay in the mailbox file). Open Needs You and press Resume, or wait: the pause ends by itself after 15 minutes without a new held message.`
      })).catch(() => {});
    } catch (_) { /* a note that cannot be written must not break dispatch */ }
  }

  /** Ends loop pauses that nobody resumed and delivers the messages they held. */
  _expireLoopPauses(nowMs, projectCtx = null) {
    const targets = projectCtx ? [projectCtx] : Array.from(this.projects.values());
    for (const ctx of targets) {
      for (const pause of this.loopDetector.expireStale(nowMs, ctx.id)) {
        this.logger.log({
          level: 'INFO',
          type: 'LOOP_PAUSE_EXPIRED',
          project: ctx.id,
          summary: `Loop pause between ${pause.agentA} and ${pause.agentB} expired after 15 minutes without new held messages; delivering ${pause.heldMessages.length} held message(s)`
        });
        for (const held of pause.heldMessages) this.publishMessage(held, ctx);
      }
    }
  }

  checkStalledMessages(projectCtx = null) {
    const targets = projectCtx ? [projectCtx] : Array.from(this.projects.values());
    const nowMs = this.now();
    const newlyStalled = [];
    this._expireLoopPauses(nowMs, projectCtx);

    for (const ctx of targets) {
      const store = ctx.stateStore;
      for (const [id, t] of store.tasks.entries()) {
        if (t.status !== PROCESSING_STATUS.PENDING) continue;
        if (this._isBroadcastOrOwner(t.recipient)) continue;
        if (!t.recipientStates) continue;

        for (const [agentId, rs] of Object.entries(t.recipientStates)) {
          if (rs.deliveredAt && !rs.claimedAt && !rs.repliedAt && !rs.stalledAt) {
            if (nowMs - rs.deliveredAt >= this.stalledThresholdMs) {
              store.markStalled(id, agentId, nowMs);
              newlyStalled.push({ project: ctx.id, messageId: id, agentId });
              this.logger.log({
                level: 'WARN',
                type: 'STALLED_MESSAGE',
                agentId,
                messageId: id,
                project: ctx.id,
                summary: `Message ${id} delivered to ${agentId} has been unclaimed for ${Math.round((nowMs - rs.deliveredAt) / 60000)}m`
              });
              if (this.stalledRenotifyAgent) {
                this.publishMessage({ messageId: id, sender: t.sender, recipientRaw: agentId }, ctx, { redispatch: true });
              }
              if (this.stalledEmailOwner && this.domainServices && this.domainServices.emailService && typeof this.domainServices.emailService.sendOwnerNotification === 'function') {
                this.domainServices.emailService.sendOwnerNotification({
                  subject: `[MailSocket] Stalled message ${id} (${ctx.name})`,
                  message: `Message ${id} addressed to ${agentId} in project ${ctx.name} has not been claimed or acknowledged.`,
                  urgency: 'normal',
                  taskReference: id
                }).catch(() => {});
              }
            }
          }
        }
      }
    }
    return newlyStalled;
  }

  /**
   * Publishes message notification strictly to intended recipients.
   * Deduplicates delivery per (project, messageId, socket) and logging per
   * (project, messageId, agent) unless `options.redispatch` or `msg._isRetry` is set.
   */
  publishMessage(msg, projectCtx = null, options = {}) {
    const messageId = msg.messageId || msg.id;
    if (!messageId) return 0;
    const redispatch = Boolean(options.redispatch || msg._isRetry);

    // Resolve the owning project (explicit context > msg.project > default project)
    let ctx = projectCtx;
    if (!ctx) {
      try {
        ctx = this.getProject(msg.project);
      } catch (err) {
        console.warn(`[EventBroker] Dropping message ${messageId}: ${err.message}`);
        return 0;
      }
    }
    const store = ctx.stateStore;

    // Check if malformed
    if (msg.isMalformed) {
      console.warn(`[EventBroker] Quarantining malformed message heading: ${msg.headerLine || messageId}`);
      store.markFailed(messageId, null, 'Malformed message format', true);
      this.logger.log({
        level: 'WARN',
        type: 'MALFORMED_MESSAGE',
        messageId,
        project: ctx.id,
        summary: `Quarantined malformed message heading: ${msg.headerLine || messageId}`
      });
      return 0;
    }

    // Record or retrieve task state in durable store
    const task = store.getOrCreateTask(msg);

    // If already completed, ignore
    if (task.status === PROCESSING_STATUS.COMPLETED) {
      console.log(`[EventBroker] Message ${messageId} is already COMPLETED. Skipping duplicate dispatch.`);
      return 0;
    }

    const recipientStr = msg.recipientRaw || msg.recipient || '';

    if (!redispatch && !this._isBroadcastOrOwner(recipientStr)) {
      if (this.loopDetector.isPaused(ctx.id, msg.sender, recipientStr)) {
        this.loopDetector.holdMessage(ctx.id, msg.sender, recipientStr, msg, this.now());
        this.logger.log({
          level: 'WARN',
          type: 'MESSAGE_HELD',
          project: ctx.id,
          messageId,
          agentId: msg.sender,
          summary: `Message ${messageId} held while ${msg.sender}<->${recipientStr} is paused for loop protection`
        });
        return 0;
      }
      const loopRes = this.loopDetector.recordAndCheck({
        project: ctx.id,
        sender: msg.sender,
        recipient: recipientStr,
        status: msg.status,
        timestampMs: this.now(),
        threshold: ctx.def && ctx.def.loop && ctx.def.loop.threshold,
        windowMs: ctx.def && ctx.def.loop && ctx.def.loop.windowMs,
        boardChangedAtMs: this._boardChangedAtMs(ctx)
      });
      if (loopRes.loopDetected) {
        this.logger.log({
          level: 'WARN',
          type: 'LOOP_SUSPECTED',
          project: ctx.id,
          messageId,
          agentId: msg.sender,
          summary: `Loop suspected between ${msg.sender} and ${recipientStr} (${loopRes.count} consecutive messages with no card or status change); auto-dispatch paused`
        });
        this._postLoopNote(ctx, msg.sender, recipientStr, loopRes.count);
        return 0;
      }
    }

    this.logger.log({
      level: 'INFO',
      type: 'MAILBOX_MESSAGE',
      messageId,
      agentId: msg.sender,
      project: ctx.id,
      summary: `Mailbox message ${messageId} from ${msg.sender} addressed to ${recipientStr}`
    });

    let deliveredCount = 0;
    const dispatchKey = `${ctx.id}:${messageId}`;
    const loggedThisCall = new Set();
    let sentAgents = this.dispatchedAgents.get(dispatchKey);
    if (!sentAgents) {
      if (this.dispatchedAgents.size >= 2000) {
        const oldestKey = this.dispatchedAgents.keys().next().value;
        this.dispatchedAgents.delete(oldestKey);
      }
      sentAgents = new Set();
      this.dispatchedAgents.set(dispatchKey, sentAgents);
    }
    // Tel-format senders are party codes ('C'), so compare canonical ids
    const senderNorm = msg.sender ? String(normalizeAgentId(msg.sender)).toLowerCase() : null;

    if (!this._isBroadcastOrOwner(recipientStr)) {
      for (const part of String(recipientStr).split(/[,/&]+/)) {
        const trimmed = part.trim();
        if (!trimmed || this._isBroadcastOrOwner(trimmed)) continue;
        const targetAgent = normalizeAgentId(trimmed);
        if (targetAgent && (!senderNorm || targetAgent.toLowerCase() !== senderNorm)) {
          store.recordDelivery(messageId, targetAgent, this.now());
        }
      }
    }

    // Clear stalls when an agent posts a mailbox reply (Re: <id> or ACK/IN_PROGRESS/REVIEW/DONE/ACCEPTED back to sender)
    if (msg.sender) {
      const replyAgent = normalizeAgentId(msg.sender);
      const replyStatuses = new Set(['ACK', 'IN_PROGRESS', 'REVIEW', 'DONE', 'ACCEPTED']);
      const isReplyStatus = replyStatuses.has(String(msg.status || '').toUpperCase());
      const replyIds = (msg.references && Array.isArray(msg.references.replyToIds)) ? msg.references.replyToIds : [];
      for (const rid of replyIds) {
        store.recordReply(rid, replyAgent, this.now());
      }
      if (isReplyStatus) {
        for (const [tid, t] of store.tasks.entries()) {
          // a reply from "Claude-Laptop" also answers a message that went to "Claude"
          const replyKey = t.recipientStates && t.recipientStates[replyAgent] ? replyAgent : agentTypeOf(replyAgent);
          if (t.recipientStates && t.recipientStates[replyKey] && !t.recipientStates[replyKey].repliedAt) {
            if (isRecipientMatch(t.sender, recipientStr)) {
              store.recordReply(tid, replyAgent, this.now());
            }
          }
        }
      }
    }

    for (const [ws, state] of this.clients.entries()) {
      if (!state.authenticated) continue;

      // Clients that declared a project scope only hear about their projects
      if (state.projects && !state.projects.has(ctx.id)) continue;

      // DO NOT deliver message back to the sender
      if (state.agentId && senderNorm && state.agentId.toLowerCase() === senderNorm) {
        continue;
      }

      // Check if recipient is paused in AgentRegistry
      const agentDef = this.agentRegistry.get(state.agentId);
      if (agentDef && agentDef.paused) {
        console.log(`[EventBroker] Skipping dispatch of ${messageId} to paused agent ${state.agentId}`);
        continue;
      }

      // Explicit recipient check: ONLY deliver to matching subscriber
      const isMatch = isRecipientMatch(state.agentId, recipientStr);

      if (isMatch) {
        if (!state.deliveredMessages) {
          state.deliveredMessages = new Set();
        }
        if (!redispatch && state.deliveredMessages.has(dispatchKey)) {
          continue;
        }

        const payload = {
          type: EVENT_TYPES.MAILBOX_MESSAGE_NOTIFY,
          messageId: messageId,
          party: msg.party,
          number: msg.number,
          sender: msg.sender,
          recipientRaw: recipientStr,
          timestamp: msg.timestamp || new Date().toISOString(),
          mailboxPath: msg.mailboxPath || ctx.def.mailboxPath,
          project: ctx.id,
          projectName: ctx.name
        };

        try {
          ws.send(JSON.stringify(payload));
          if (state.deliveredMessages.size >= 2000) {
            const oldestDelivered = state.deliveredMessages.keys().next().value;
            state.deliveredMessages.delete(oldestDelivered);
          }
          state.deliveredMessages.add(dispatchKey);
          if (!this._isBroadcastOrOwner(recipientStr)) {
            store.recordDelivery(messageId, state.agentId, this.now());
          }
          deliveredCount++;
          const agentKey = String(state.agentId).toLowerCase();
          if (!loggedThisCall.has(agentKey) && (redispatch || !sentAgents.has(agentKey))) {
            loggedThisCall.add(agentKey);
            sentAgents.add(agentKey);
            this.metrics.notificationsSent++;
            console.log(`[EventBroker] [${ctx.id}] Dispatched notification ${messageId} to ${state.agentId}`);

            this.logger.log({
              level: 'INFO',
              type: 'NOTIFICATION_DISPATCHED',
              agentId: state.agentId,
              messageId,
              project: ctx.id,
              summary: `Dispatched notification ${messageId} to ${state.agentId}`
            });
          }
        } catch (err) {
          console.error(`[EventBroker] Error sending notification to ${state.agentId}: ${err.message}`);
        }
      }
    }

    this.broadcastDashboardEvent('MAILBOX_MESSAGE', {
      messageId,
      sender: msg.sender,
      recipient: recipientStr,
      timestamp: msg.timestamp,
      project: ctx.id
    });

    return deliveredCount;
  }

  /**
   * Handles processing acknowledgement from agents
   */
  handleMessageAck(agentId, ack, projectCtx = null, socketWorkerId = null) {
    const { messageId, status, error, evidence } = ack;
    // The client names its worker, but it may only name one of ITS OWN workers ("claude-..." for Claude); otherwise one agent
    // could complete or fail a task that another agent holds.
    const agentWord = String(agentId || '').toLowerCase();
    const claimed = ack.workerId ? String(ack.workerId) : '';
    const workerId = claimed && workerBelongsTo(claimed, agentWord) ? claimed : (socketWorkerId || agentId);
    if (!messageId) return;
    const ctx = projectCtx || this.getProject(ack.project);
    const store = ctx.stateStore;

    console.log(`[EventBroker] ACK from ${agentId} for ${messageId}: status=${status}${error ? ' error=' + error : ''}`);
    // Finishing, running or failing a task is only for the agent that holds it (claiming is decided atomically by the store)
    const isClaim = status === PROCESSING_STATUS.CLAIMED || status === PROCESSING_STATUS.LEASE_ACQUIRED;
    const held = store.getTask(messageId);
    if (!isClaim && held && held.claimOwner && !isHolder(held, agentId)) {
      console.warn(`[EventBroker] Ignored ${status} for ${messageId} from ${agentId}: the task is held by ${held.claimOwner}`);
      return { error: `Task ${messageId} is being handled by ${held.claimOwner}, not by ${agentId}.` };
    }
    // Extra evidence is welcome, but who completed it and with which worker is recorded by the broker
    const safeEvidence = evidence && typeof evidence === 'object'
      ? { ...evidence, completedBy: agentId, workerId: (held && held.claimOwner) || workerId }
      : evidence;
    const normId = (agentId || '').toLowerCase();
    const telem = this.agentTelemetry.get(normId);

    if (status === PROCESSING_STATUS.COMPLETED) {
      store.markCompleted(messageId, workerId, safeEvidence);
      store.recordReply(messageId, agentId, this.now());
      const t = store.getTask(messageId);
      if (t && this.loopDetector) {
        this.loopDetector.resume(ctx.id, t.sender, agentId);
        // a pause between Codex and "Claude" is lifted by whichever Claude finishes the task
        if (isInstanceId(agentId)) this.loopDetector.resume(ctx.id, t.sender, agentTypeOf(agentId));
      }
      if (telem) {
        telem.completedCount = (telem.completedCount || 0) + 1;
        // Only clear the current task when it is THIS task in THIS project (telemetry is global per agent)
        if (!telem.currentTaskId || (telem.currentTaskId === messageId && (!telem.project || telem.project === ctx.id))) {
          telem.status = 'idle';
          telem.currentTaskId = null;
          telem.currentTaskTitle = null;
          telem.project = null;
        }
      }
      this.logger.log({
        level: 'INFO',
        type: 'TASK_COMPLETED',
        agentId,
        messageId,
        project: ctx.id,
        summary: `Task ${messageId} completed by ${agentId}`
      });
    } else if (status === PROCESSING_STATUS.CLAIMED || status === PROCESSING_STATUS.LEASE_ACQUIRED) {
      store.claimTask(messageId, workerId, this.leaseTimeoutMs, agentId);
      store.recordClaim(messageId, agentId, this.now());
      if (telem) {
        telem.status = 'working';
        telem.currentTaskId = messageId;
        telem.project = ctx.id;
        const t = store.getTask(messageId);
        telem.currentTaskTitle = (t && t.sender) ? `Task from ${t.sender}` : messageId;
      }
      this.logger.log({
        level: 'INFO',
        type: 'TASK_CLAIMED',
        agentId,
        messageId,
        project: ctx.id,
        summary: `Task ${messageId} claimed by ${agentId} (${workerId || ''})`
      });
    } else if (status === PROCESSING_STATUS.RUNNING) {
      store.markRunning(messageId, workerId);
      store.recordReply(messageId, agentId, this.now());
      if (telem) {
        telem.status = 'working';
      }
    } else if (status === 'FAILED' || status === PROCESSING_STATUS.RETRYABLE_FAILED || status === PROCESSING_STATUS.DEAD_LETTER) {
      const failResult = store.markFailed(messageId, workerId, error);
      if (telem) {
        telem.status = 'degraded';
        telem.lastError = error;
        telem.failedCount = (telem.failedCount || 0) + 1;
      }
      this.logger.log({
        level: 'ERROR',
        type: 'TASK_FAILED',
        agentId,
        messageId,
        project: ctx.id,
        summary: `Task ${messageId} failed: ${error || 'Unknown error'}`
      });

      if (failResult.retry) {
        this.metrics.retriesTriggered++;
        const delay = this.backoffInitialMs * Math.pow(2, failResult.attempt - 1);
        console.log(`[EventBroker] Scheduling retry for ${messageId} in ${delay}ms`);
        setTimeout(() => this._guarded('retry', () => {
          // The project may have been removed while the retry was waiting: never publish into a dropped project
          if (this.projects.get(ctx.id) !== ctx) return;
          const t = store.getTask(messageId);
          if (t && t.status !== PROCESSING_STATUS.COMPLETED) {
            this.publishMessage({
              messageId: t.messageId,
              sender: t.sender,
              recipientRaw: t.recipient,
              _isRetry: true
            }, ctx);
          }
        }), delay);
      } else {
        this.metrics.deadLettersCount++;
        this.logger.log({
          level: 'ERROR',
          type: 'DEAD_LETTER',
          messageId,
          project: ctx.id,
          summary: `Task ${messageId} exhausted retries and moved to Dead Letter Queue.`
        });
      }
    }

    const task = store.getTask(messageId);
    this.broadcastDashboardEvent('TASK_LIFECYCLE', {
      messageId,
      status,
      agentId,
      project: ctx.id,
      task
    });
    this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', {
      agentId,
      project: ctx.id,
      status: telem ? telem.status : 'unknown'
    });
  }

  /**
   * Handles periodic lease renewal during long-running work
   */
  handleLeaseRenew(ws, clientState, msg, projectCtx = null) {
    const { messageId, extendMs } = msg;
    const own = String(clientState.agentId || '').toLowerCase();
    const workerId = msg.workerId && workerBelongsTo(msg.workerId, own) ? msg.workerId : (clientState.workerId || clientState.agentId);
    const store = (projectCtx || this.getProject(msg.project)).stateStore;
    const renewTime = extendMs || 60000;
    const heldTask = store.getTask(messageId);
    // only the agent holding the claim may keep it alive (Phase 3: "Claude" cannot extend Claude-Laptop's claim)
    const renewed = heldTask && heldTask.claimAgent && !isHolder(heldTask, clientState.agentId) ? false : store.renewLease(messageId, workerId, renewTime);

    if (renewed) {
      const task = store.getTask(messageId);
      ws.send(JSON.stringify({
        type: EVENT_TYPES.LEASE_RENEW_ACK,
        success: true,
        messageId,
        project: msg.project || this.defaultProjectId,
        newExpiresAt: task.leaseExpiresAt
      }));
    } else {
      ws.send(JSON.stringify({
        type: EVENT_TYPES.LEASE_RENEW_ACK,
        success: false,
        messageId,
        project: msg.project || this.defaultProjectId,
        error: 'Lease renewal failed: worker not owner or task not active'
      }));
    }
  }

  /**
   * Handles replay request for catch-up on reconnect
   */
  async handleReplayRequest(ws, clientState, req, projectCtx = null) {
    const ctx = projectCtx || this.getProject(req.project);
    const store = ctx.stateStore;
    if (!ctx.watcher) return;
    try {
      const text = await ctx.watcher.readMailboxFile();
      if (!text) return;

      const messages = parseMailboxMessages(text, { format: ctx.def.headerFormat });
      const since = req.sinceNumber || 0;

      for (const msg of messages) {
        if (msg.number > since && isRecipientMatch(clientState.agentId, msg.recipientRaw)) {
          if (!store.isCompleted(msg.id)) {
            ws.send(JSON.stringify({
              type: EVENT_TYPES.MAILBOX_MESSAGE_NOTIFY,
              messageId: msg.id,
              party: msg.party,
              number: msg.number,
              sender: msg.sender,
              recipientRaw: msg.recipientRaw,
              timestamp: msg.timestamp,
              mailboxPath: ctx.watcher.mailboxPath,
              project: ctx.id,
              projectName: ctx.name,
              isReplay: true
            }));
          }
        }
      }
    } catch (err) {
      console.error(`[EventBroker] Replay error: ${err.message}`);
    }
  }

  /**
   * Reads and parses current mailbox content
   */
  async getMailboxMessages(projectCtx = null) {
    const ctx = projectCtx || this.getProject();
    if (!ctx.watcher) return [];
    try {
      const text = await ctx.watcher.readMailboxFile();
      return parseMailboxMessages(text, { format: ctx.def.headerFormat }).map(m => ({ ...m, project: ctx.id }));
    } catch (_) {
      return [];
    }
  }

  /**
   * Checks if an agent is currently connected and authenticated
   */
  isAgentConnected(agentId) {
    if (!agentId) return false;
    const norm = agentId.toLowerCase();
    if (this._remoteSeenRecently(norm)) return true; // working from another computer through /api/v1
    for (const [, state] of this.clients.entries()) {
      if (state.authenticated && state.agentId && state.agentId.toLowerCase() === norm) {
        return true;
      }
    }
    return false;
  }

  /**
   * True only for a browser talking to the broker directly on this machine.
   * Requests arriving through the zrok tunnel (or any reverse proxy) carry a
   * non-loopback Host header and/or forwarding headers, so they never receive
   * the auth token and must supply it themselves.
   */
  /**
   * A browser always sends Origin on a WebSocket. Allowed: no Origin (agents, scripts), this machine, or the same site the
   * page came from (the dashboard opened through the tunnel). Anything else is another website trying to use the socket.
   */
  _wsOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const o = new URL(origin);
      const oh = o.hostname.toLowerCase();
      if (oh === '127.0.0.1' || oh === 'localhost' || oh === '[::1]' || oh === '::1') return true;
      const host = String(req.headers.host || '').toLowerCase();
      return Boolean(host) && o.host.toLowerCase() === host;
    } catch (_) {
      return false;
    }
  }

  isLocalBrowserRequest(req) {
    if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['forwarded'] ||
        req.headers['x-forwarded-proto'] || req.headers['tailscale-user-login']) {
      return false;
    }
    // Headers can be written by anyone: also require that the connection itself comes from this machine. (Matters when the
    // broker is bound to a LAN/VPN address; a same-machine tunnel still shows loopback here, hence the header checks above.)
    const remote = String((req.socket && req.socket.remoteAddress) || '');
    if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      return false;
    }
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
      return false;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      try {
        const originHost = new URL(origin).hostname.toLowerCase();
        if (originHost !== '127.0.0.1' && originHost !== 'localhost' && originHost !== '[::1]') {
          return false;
        }
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  /**
   * Serves static assets from client/dist
   */
  /** Called by ServiceRunner with the ClientBuilder state: 'building' | 'ready' | 'failed' */
  setClientBuildState(state, message = '') {
    this.clientBuild = { state, message };
  }

  serveStaticFile(req, res, pathname) {
    if (!fs.existsSync(path.join(this.distPath, 'index.html'))) {
      const building = this.clientBuild.state === 'building';
      const failed = this.clientBuild.state === 'failed';
      const note = building
        ? 'The dashboard is being built (first start only). This page reloads by itself.'
        : failed
          ? `The dashboard could not be built${this.clientBuild.message ? ` (${String(this.clientBuild.message).replace(/[<>&]/g, '')})` : ''}. Run <code>npm run build:ui</code> in the MailSocket folder and look at the error.`
          : 'Frontend assets are missing. Run <code>npm run build:ui</code>, or <code>npm run dev</code> on port 5173.';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<!DOCTYPE html><html><head><title>MailSocketTactics Control Center</title>${building ? '<meta http-equiv="refresh" content="3">' : ''}</head><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:40px;"><h2>MailSocketTactics Control Center Backend Active</h2><p>${note}</p><p>API snapshot: <a style="color:#38bdf8" href="/api/snapshot">/api/snapshot</a></p></body></html>`);
    }

    let filePath = path.join(this.distPath, pathname === '/' ? 'index.html' : pathname);

    // Security check: prevent directory traversal
    if (!filePath.startsWith(this.distPath)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(this.distPath, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon'
    };
    const contentType = mimeTypes[ext] || 'application/octet-stream';

    try {
      if (ext === '.html') {
        let html = fs.readFileSync(filePath, 'utf8');
        if (!this.isLocalBrowserRequest(req)) {
          // Remote (tunnelled) viewers get the UI without the auth token
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(html);
        }
        const injection = require('./ConfigInjection').buildInjection(this.authToken);
        if (html.includes('<head>')) {
          html = html.replace('<head>', `<head>${injection}`);
        } else {
          html = injection + html;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    } catch (_) {
      res.writeHead(404);
      res.end('Not Found');
    }
  }

  /**
   * Handles HTTP API requests with mandatory authentication
   */
  /**
   * The MailSocket tool server that acts for one agent inside this broker (one per agent, created on first use). It is the
   * same code the agents run locally, but it works on this broker's own project state, so a remote agent's call changes
   * exactly the same mailbox, tasks and board as everyone else's: one source of truth.
   */
  _toolServerFor(agentId) {
    if (!this._toolServers) this._toolServers = new Map();
    const key = String(agentId).toLowerCase();
    let srv = this._toolServers.get(key);
    if (!srv) {
      const McpServer = require('../mcp/McpServer');
      srv = new McpServer({
        agentId,
        embedded: true,
        connectBroker: false,
        agentRegistry: this.agentRegistry,
        logger: this.logger,
        stateStore: this.stateStore,
        services: this.domainServices,
        projectSource: () => {
          const real = Array.from(this.projects.values()).filter(c => !c.def.placeholder);
          return { defaultProject: real.length ? this.defaultProjectId : null, projects: real.map(c => c.def) };
        },
        contextProvider: (id) => {
          const ctx = this.projects.get(id);
          return ctx && !ctx.def.placeholder ? ctx : null;
        },
        // What a local agent sends over its socket (task acks, heartbeats) arrives here directly, so the dashboard shows a
        // remote agent's work and presence exactly like a local one's
        brokerSink: (payload) => this._onRemoteAgentEvent(agentId, payload)
      });
      // agentId may be a computer's own name ("Claude-Officelaptop"): then it has its own inbox, read position and claims
      this._toolServers.set(key, srv);
    }
    return srv;
  }

  /** Task acks and heartbeats from an agent working through /api/v1 (see _toolServerFor) */
  _onRemoteAgentEvent(agentId, payload) {
    if (!payload || typeof payload !== 'object') return;
    this._markRemoteSeen(agentId);
    if (payload.type === EVENT_TYPES.MESSAGE_ACK) {
      let ctx;
      try { ctx = this.getProject(payload.project); } catch (_) { return; }
      this._guarded('remote ack', () => this.handleMessageAck(agentId, payload, ctx, String(agentId).toLowerCase()));
    }
  }

  /** A remote agent counts as online for 2 minutes after its last call (it has no socket the broker could watch) */
  _markRemoteSeen(agentId) {
    if (!this._remoteSeen) this._remoteSeen = new Map();
    // A computer ("Claude-Officelaptop") also keeps its type ("Claude") shown as online, like a local session would
    if (isInstanceId(agentId)) {
      this._remoteSeen.set(String(agentId).toLowerCase(), Date.now());
      if (this.agentKeys) this.agentKeys.touch(agentId);
      agentId = agentTypeOf(agentId);
    }
    const key = String(agentId).toLowerCase();
    const wasOnline = this._remoteSeenRecently(key);
    this._remoteSeen.set(key, Date.now());
    const telem = this.agentTelemetry.get(key);
    if (telem) {
      telem.lastSeen = new Date().toISOString();
      telem.lastHeartbeat = telem.lastSeen;
      if (telem.status === 'offline') telem.status = 'idle';
    }
    if (!wasOnline) this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', { agentId, status: telem ? telem.status : 'idle', remote: true });
  }

  _remoteSeenRecently(agentKey) {
    const t = this._remoteSeen && this._remoteSeen.get(String(agentKey).toLowerCase());
    return Boolean(t && Date.now() - t < 2 * 60 * 1000);
  }

  /**
   * Which agent a remote request acts as. An agent token IS that agent (a name in the request cannot change it). The owner
   * token may act for an agent named in the request (used for agents that have no token of their own yet).
   */
  _remoteAgentFor(identity, claimedAgent) {
    if (identity.agent) {
      const reg = this.agentRegistry.get(identity.agent);
      const agent = (reg && reg.id) || normalizeAgentId(identity.agent) || identity.agent;
      // instance: who acts. A computer key acts as its computer ("Claude-Officelaptop"); a type token as the type.
      return { agent, instance: identity.instance || agent };
    }
    if (identity.isShared) {
      const name = String(claimedAgent || '').trim();
      if (!name) return { error: 'Say which agent this is: add "agent" (for example "Claude") to the request.' };
      const norm = normalizeAgentId(name) || name;
      const reg = this.agentRegistry.get(norm) || this.agentRegistry.get(agentTypeOf(norm));
      if (!reg) return { error: `There is no agent called "${name}" in MailSocket. Add it in the dashboard first.` };
      return { agent: reg.id, instance: isInstanceId(norm) ? norm : reg.id };
    }
    return { error: 'Unauthorized' };
  }

  /**
   * The address another computer uses to reach this one: the address the owner saved (their explicit choice, e.g. a
   * tailscale serve address, or a corrected zrok address) wins; otherwise the remote-access (zrok) link while it is
   * connected; else null.
   */
  _hostAddress() {
    try {
      const saved = readJsonFile(this.localConfigPath);
      const addr = saved && saved.team && typeof saved.team.hostAddress === 'string' ? saved.team.hostAddress : null;
      if (addr) return addr.replace(/\/+$/, '');
    } catch (_) { /* fall back to the remote-access address */ }
    try {
      const z = this.zrokManager ? this.zrokManager.getStatus() : null;
      if (z && z.status === 'CONNECTED' && z.publicUrl) return String(z.publicUrl).replace(/\/+$/, '');
    } catch (_) { /* none */ }
    return null;
  }

  /** Saves "Address other computers use" after the same safety checks the joining computer makes (https, or Tailscale) */
  _saveHostAddress(raw) {
    const { checkRemoteUrl } = require('../mcp/RemoteMcpServer');
    const checked = checkRemoteUrl(String(raw || '').trim(), {});
    if (checked.error) { const err = new Error(checked.error); err.statusCode = 400; throw err; }
    const { updateLocalConfig } = require('../config/ConfigLoader');
    updateLocalConfig((cfg) => { cfg.team = { ...(cfg.team || {}), hostAddress: checked.url }; return cfg; }, { localPath: this.localConfigPath });
    return checked.url;
  }

  /**
   * Turns remote access (zrok) on or off. On: saves a pasted token in config/.env (never logged or sent back), remembers
   * "on" in local.json so it survives restarts, and starts the tunnel in the background. Off: stops it and remembers "off".
   */
  async _handleZrok(req, res, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    try {
      const z = this.zrokManager;
      if (!z) return send(409, { error: 'Remote access is not available in this copy of MailSocket. Restart the MailSocket app and try again.' });
      const body = await readJsonBody();
      const { updateLocalConfig } = require('../config/ConfigLoader');
      const remember = (on) => updateLocalConfig((cfg) => { cfg.zrok = { ...(cfg.zrok || {}), enabled: on }; return cfg; }, { localPath: this.localConfigPath });

      // zrok's own commands take seconds and block while they run: answer first, then do the work just after
      const later = (fn) => setImmediate(() => {
        Promise.resolve().then(fn)
          .catch((err) => { z.lastError = String((err && err.message) || err).split(z.token || '\u0000').join('***'); })
          .finally(() => this.broadcastDashboardEvent('ZROK_CHANGED', {}));
      });

      if (!body || body.enabled !== true) {
        const wasRunning = Boolean(z.process || z.enabled);
        z.enabled = false;
        z.status = 'DISABLED';
        z.lastError = null;
        remember(false);
        send(200, { ok: true, zrok: this._publicZrokStatus() });
        if (wasRunning) later(async () => { await z.stop(); z.status = 'DISABLED'; });
        else this.broadcastDashboardEvent('ZROK_CHANGED', {});
        return;
      }

      const token = typeof body.token === 'string' ? body.token.trim() : '';
      if (token && !/^[A-Za-z0-9_-]{6,100}$/.test(token)) return send(400, { error: 'That does not look like a zrok token. Copy it again from your zrok account.' });
      const setup = await z.checkSetup();
      if (!setup.installed) {
        return send(400, { error: 'zrok is not installed on this computer. Download it from https://zrok.io (it is free), then click Turn on again. If it still says this, restart MailSocket.' });
      }
      // a saved token zrok already rejected is not tried again: ask for a new one
      if (!token && !setup.signedIn && (!z.token || z.tokenRejected)) {
        return send(400, { needsToken: true, error: z.tokenRejected
          ? 'zrok did not accept the saved token. Paste your token again (copy it from your zrok account page).'
          : 'Paste your zrok token first. You get it free at https://zrok.io (sign up, then copy the token from your account page).' });
      }
      if (token) {
        require('../config/EnvBootstrap').setEnvValue('ZROK_TOKEN', token);
        z.token = token;
        z.tokenRejected = false;
      }
      z.enabled = true;
      z.lastError = null;
      z.status = 'STARTING';
      remember(true);
      // the tunnel takes a few seconds: the dashboard shows STARTING, then the address (ZROK_CHANGED / snapshot)
      send(200, { ok: true, zrok: this._publicZrokStatus() });
      later(() => z.start());
      return;
    } catch (err) {
      return send(err.statusCode || 400, { error: err.message });
    }
  }

  /** The three "ask to join" endpoints another computer calls before it has a key (see JoinRequests.js) */
  async _handleJoinAnonymous(req, res, url, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      if (url.pathname === '/api/v1/join/info') {
        if (!this.joinRequests.allow()) return send(429, { error: 'Too many requests. Wait a minute and try again.' });
        if (req.method !== 'GET') return send(405, { error: 'Use GET' });
        // only what the join form needs: this computer's name and its AI helpers (no version, no project details)
        return send(200, { ok: true, protocol: 1, name: require('os').hostname(), agents: JoinRequests.AGENTS });
      }
      if (req.method !== 'POST') return send(405, { error: 'Use POST' });
      const body = await readJsonBody();
      // a waiting computer checking its own request (right id and secret) is not counted: only strangers are limited
      const ownCheck = url.pathname === '/api/v1/join/status' && this.joinRequests.owns(body && body.requestId, body && body.secret);
      if (!ownCheck && !this.joinRequests.allow()) return send(429, { error: 'Too many requests. Wait a minute and try again.' });
      if (url.pathname === '/api/v1/join/request') {
        const made = this.joinRequests.create({ computer: body && body.computer, agents: body && body.agents });
        this.broadcastDashboardEvent('JOIN_REQUESTS_CHANGED', {});
        try { this.logger.log({ level: 'INFO', type: 'JOIN_REQUESTED', summary: `A computer called "${String(body.computer).slice(0, 40)}" asked to join` }); } catch (_) { /* logging never blocks */ }
        return send(200, { ok: true, requestId: made.id, secret: made.secret, code: made.code });
      }
      const out = this.joinRequests.status(body && body.requestId, body && body.secret);
      return send(200, { ok: true, ...out });
    } catch (err) {
      return send(400, { error: err.message });
    }
  }

  /** Owner answers a computer that asked to join: approve makes its keys (like Add a computer) and hands them over once */
  async _handleJoinRequests(req, res, url) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'join-requests', id?, 'approve'|'deny'?]
    try {
      if (parts.length === 2 && req.method === 'GET') return send(200, { ok: true, requests: this.joinRequests.list() });
      const id = parts[2] ? decodeURIComponent(parts[2]) : null;
      if (!id || parts.length !== 4 || req.method !== 'POST') return send(405, { error: 'Not supported' });
      const r = this.joinRequests.get(id);
      if (!r || r.state !== 'pending') return send(404, { error: 'That request is gone (it was answered already or ran out after 15 minutes).' });
      if (parts[3] === 'deny') {
        this.joinRequests.deny(id);
        this.broadcastDashboardEvent('JOIN_REQUESTS_CHANGED', {});
        return send(200, { ok: true });
      }
      if (parts[3] !== 'approve') return send(405, { error: 'Not supported' });
      if (!this._hostAddress()) {
        return send(409, { error: "Set this computer's address first (turn on remote access, or save a Tailscale address), then approve again." });
      }
      // the same keys Add a computer makes. A helper this computer already has a key for (it asked again, e.g. after a
      // failed first try) gets a NEW key: the old one stops working
      const keys = [];
      const fresh = r.agents.filter(agent => !this.agentKeys.get(AgentKeyStore.instanceIdFor(agent, r.computer)));
      if (fresh.length) keys.push(...this.agentKeys.createMany({ label: r.computer, agents: fresh }).keys);
      for (const agent of r.agents.filter(a => !fresh.includes(a))) {
        const { entry, key } = this.agentKeys.rotate(AgentKeyStore.instanceIdFor(agent, r.computer));
        this._forgetInstance(entry.id);
        keys.push({ id: entry.id, agent: entry.agent, key });
      }
      const made = { keys };
      const { joinFile } = this._joinFile(made.keys);
      this.joinRequests.approve(id, joinFile);
      this._tellLeader('added', r.computer, made.keys.map(k => k.id));
      try { this.logger.log({ level: 'INFO', type: 'JOIN_APPROVED', summary: `Approved "${r.computer}" (${r.agents.join(', ')})` }); } catch (_) { /* logging never blocks */ }
      this.broadcastDashboardEvent('JOIN_REQUESTS_CHANGED', {});
      this.broadcastDashboardEvent('AGENT_KEYS_CHANGED', {});
      return send(200, { ok: true, keys: made.keys.map(k => ({ id: k.id, agent: k.agent })) });
    } catch (err) {
      return send(err.statusCode || 400, { error: err.message });
    }
  }

  /**
   * The joining side (this computer asks a host to join). The dashboard cannot call another computer directly, so this
   * broker does it: look up the host, send the request, then check it until the owner answers. On approval the join text
   * goes through the same checks as a pasted one (tested first, only saved when the host answers).
   */
  async _handleTeamRequest(req, res, url, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const { checkRemoteUrl } = require('../mcp/RemoteMcpServer');
    const call = async (base, apiPath, body) => {
      const r = await fetch(base + apiPath, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      });
      let json = null;
      try { json = await r.json(); } catch (_) { /* not MailSocket */ }
      if (!json) throw new Error('That address did not answer like a MailSocket host. Check the address (it is shown on the host in AI Agents).');
      if (r.status === 404) throw new Error('The host runs an older MailSocket that cannot take join requests. Update MailSocket on the host, or paste a join text instead.');
      if (r.status === 429) { const e = new Error(json.error || 'The host is busy.'); e.busy = true; throw e; }
      if (!r.ok || json.ok === false) throw new Error(json.error || `The host answered with an error (HTTP ${r.status}).`);
      return json;
    };
    const TeamConfig = require('../setup/TeamConfig');
    const dir = path.dirname(this.localConfigPath);
    const unreachable = (err) => (err && /fetch failed|abort|timeout|ENOTFOUND|ECONNREFUSED/i.test(String(err.message || err.name || err)))
      ? "Can't reach that address. Check that the host computer is on, MailSocket is running there, and remote access is on."
      : err.message;
    try {
      const body = await readJsonBody();
      if (url.pathname === '/api/team/lookup' || url.pathname === '/api/team/request') {
        const checked = checkRemoteUrl(String((body && body.hostUrl) || '').trim(), {});
        if (checked.error) return send(400, { error: checked.error });
        let info;
        try { info = await call(checked.url, '/api/v1/join/info'); } catch (err) { return send(400, { error: unreachable(err) }); }
        if (url.pathname === '/api/team/lookup') return send(200, { ok: true, host: checked.url, name: info.name, agents: info.agents, version: info.version || null });
        // already part of ANOTHER host's team: ask first (like pasting a join text does)
        const current = TeamConfig.readTeamFile(dir);
        const originOf = (u) => { try { return new URL(String(u)).origin; } catch (_) { return null; } };
        if (current.exists && current.data && originOf(current.data.url) && originOf(current.data.url) !== originOf(checked.url) && !(body && body.replace === true)) {
          const currentHost = TeamConfig.hostOf(current.data.url);
          const newHost = TeamConfig.hostOf(checked.url);
          return send(409, { needsConfirm: true, currentHost, newHost, error: `This computer is already part of ${currentHost}'s team. Joining ${newHost} will leave that team.` });
        }
        let made;
        try { made = await call(checked.url, '/api/v1/join/request', { computer: body.computer, agents: body.agents }); } catch (err) { return send(400, { error: unreachable(err) }); }
        // remembered in memory until answered: the secret never goes to the dashboard
        this._pendingJoin = { hostUrl: checked.url, requestId: made.requestId, secret: made.secret, code: made.code, name: info.name };
        return send(200, { ok: true, state: 'pending', code: made.code, name: info.name });
      }
      // POST /api/team/request/check
      const p = this._pendingJoin;
      if (!p) return send(404, { error: 'There is no request waiting. Ask to join again.' });
      // the approved join text is kept here until it works: a failed connection test can simply be tried again
      if (!p.joinText) {
        let st;
        try { st = await call(p.hostUrl, '/api/v1/join/status', { requestId: p.requestId, secret: p.secret }); } catch (err) {
          // a busy host or a short network problem is not the end: keep waiting
          if (err.busy || /fetch failed|abort|timeout/i.test(String(err.message || err.name || ''))) return send(200, { ok: true, state: 'pending', code: p.code, name: p.name, retrying: true });
          return send(400, { error: unreachable(err) });
        }
        if (st.state === 'pending') return send(200, { ok: true, state: 'pending', code: p.code, name: p.name });
        if (st.state === 'denied') { this._pendingJoin = null; return send(200, { ok: true, state: 'denied' }); }
        if (st.state !== 'approved' || !st.joinText) { this._pendingJoin = null; return send(200, { ok: true, state: 'expired' }); }
        p.joinText = st.joinText;
      }
      // approved: save it like a pasted join text, tested first
      const incoming = TeamConfig.parseJoinText(p.joinText);
      // use the address this computer just reached the host on (the host may list another one it cannot reach)
      try { if (new URL(incoming.url).origin !== new URL(p.hostUrl).origin) incoming.url = p.hostUrl; } catch (_) { incoming.url = p.hostUrl; }
      const current = TeamConfig.readTeamFile(dir);
      const merged = TeamConfig.mergeTeam(current.exists && current.data ? current.data : null, incoming);
      const result = await TeamConfig.testTeam(merged.data, { timeoutMs: 8000 });
      if (!result.agents || !result.agents.some(a => a.ok)) {
        const firstError = (result.agents || []).map(a => a.error).find(Boolean);
        return send(400, { state: result.state, approved: true, error: `The host approved, but the connection test failed: ${firstError || result.state}. Click Try again.` });
      }
      this._pendingJoin = null;
      for (const a of result.agents) if (a.refused) delete merged.data.tokens[a.agent];
      TeamConfig.writeTeamFile(dir, merged.data);
      try { this.logger.log({ level: 'INFO', type: 'TEAM_JOINED', summary: `Joined ${result.host}'s team after approval` }); } catch (_) { /* logging never blocks */ }
      this.broadcastDashboardEvent('TEAM_CHANGED', {});
      // state "joined"; testState is the connection result (connected, project_replaced, a helper refused...)
      return send(200, { ok: true, ...result, testState: result.state, state: 'joined' });
    } catch (err) {
      return send(err.statusCode || 400, { error: err.message });
    }
  }

  /**
   * Does this address lead back to THIS computer? Asks the address's public join info and compares the computer name.
   * { ok: true } | { ok: false, message } in plain words. Never throws.
   */
  async _checkHostAddress(addr) {
    if (!addr) return { ok: false, message: "This computer has no address yet. Turn on remote access, or save a Tailscale address." };
    const host = (() => { try { return new URL(addr).host; } catch (_) { return addr; } })();
    try {
      const r = await fetch(`${String(addr).replace(/\/+$/, '')}/api/v1/join/info`, { redirect: 'error', signal: AbortSignal.timeout(6000) });
      let json = null;
      try { json = await r.json(); } catch (_) { /* not MailSocket */ }
      if (!json || !json.ok) {
        return { ok: false, message: `Nothing answers at ${host}: the address is wrong or remote access is off. Other computers will not be able to join with it.` };
      }
      if (json.name !== require('os').hostname()) {
        return { ok: false, message: `${host} leads to another computer ("${json.name}"), not this one. Change "This computer's address".` };
      }
      return { ok: true };
    } catch (_) {
      return { ok: false, message: `Can't reach ${host} from here. If remote access is on, wait a moment and check again; otherwise fix the address.` };
    }
  }

  /**
   * Where a joined computer can download a project's code: the "origin" remote of the project's code folder (git), with
   * any user name or password removed. Cached for 5 minutes; null when unknown. Never throws, no shell.
   */
  async _projectRepoUrl(ctx) {
    const dir = ctx && ctx.def && ctx.def.workingDir;
    if (!dir) return null;
    const cached = ctx._repoUrl;
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.url;
    const url = await new Promise((resolve) => {
      require('child_process').execFile('git', ['-C', dir, 'remote', 'get-url', 'origin'],
        { timeout: 5000, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
        (err, stdout) => resolve(err ? null : String(stdout || '').trim().split(/\r?\n/)[0] || null));
    });
    let clean = null;
    if (url) {
      if (/^https?:\/\//i.test(url)) {
        try { const u = new URL(url); u.username = ''; u.password = ''; clean = u.toString().replace(/\/$/, ''); } catch (_) { clean = null; }
      } else if (/^(ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/.test(url)) {
        clean = url; // ssh form (git@github.com:owner/repo.git): no secret in it
      }
    }
    ctx._repoUrl = { url: clean, at: Date.now() };
    return clean;
  }

  /**
   * Tells each project's leader agent (config "team.leader", default Claude) in its mailbox that a computer was added to or
   * removed from the team, so the leader can hand out (or take back) work. Posted as the Owner; never blocks or throws.
   */
  _tellLeader(what, label, instanceIds) {
    if (!this.teamNotices) return;
    let leader = 'Claude';
    try {
      const cfg = readJsonFile(this.localConfigPath);
      if (cfg && cfg.team && typeof cfg.team.leader === 'string' && cfg.team.leader.trim()) leader = cfg.team.leader.trim();
    } catch (_) { /* default leader */ }
    const names = (instanceIds || []).join(', ');
    const body = what === 'removed'
      ? `Team update: the computer "${label}" was removed from the team (${names}). Its AI helpers can no longer connect. Anything they had claimed returns to the queue in about 2 minutes; please re-assign their cards.`
      : `Team update: the computer "${label}" was added to the team with ${names}. They work on this project from that computer, through this host. You can assign them cards (assignee ${names.split(', ')[0] || ''}) or message them directly by that name. A message to "Claude" (or Codex / Antigravity) reaches every computer's helper of that kind; the first to claim it does the work.`;
    for (const ctx of this.projects.values()) {
      if (ctx.def.placeholder || !ctx.services || !ctx.services.mailboxService) continue;
      this._guarded('team notice', () => ctx.services.mailboxService.postMessage({ as: 'H', to: leader, body }));
    }
  }

  /**
   * "Get the code" on a joined computer: POST /api/team/clone { projectId, folder } runs git clone of the host's project
   * repository into a new folder here (in the background, with this computer's own Git login); GET /api/team/clone says
   * how it went. The mailbox and board are never copied: the host keeps them.
   */
  async _handleTeamClone(req, res, readJsonBody, projectsList = false) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'GET' && projectsList) {
      // GET /api/team/projects: the host's projects and where their code is (asked with this computer's key)
      try {
        const TeamConfig = require('../setup/TeamConfig');
        const team = TeamConfig.readTeamFile(path.dirname(this.localConfigPath));
        if (!team.exists || !team.data) return send(200, { ok: true, joined: false, projects: [] });
        const token = Object.values(team.data.tokens || {})[0];
        const r = await fetch(`${team.data.url}/api/v1/hello?agent=Claude`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
        const hello = await r.json().catch(() => null);
        if (!r.ok || !hello || !hello.ok) return send(200, { ok: true, joined: true, projects: [], error: "Can't reach the host right now." });
        return send(200, { ok: true, joined: true, projects: (hello.projects || []).map(p => ({ id: p.id, name: p.name, repo: p.repo || null })) });
      } catch (_) {
        return send(200, { ok: true, joined: true, projects: [], error: "Can't reach the host right now." });
      }
    }
    if (req.method === 'GET') return send(200, { ok: true, clone: this._clone || null });
    try {
      if (this._clone && this._clone.state === 'running') return send(409, { error: 'A download is already running. Wait until it finishes.' });
      const body = await readJsonBody();
      const TeamConfig = require('../setup/TeamConfig');
      const team = TeamConfig.readTeamFile(path.dirname(this.localConfigPath));
      if (!team.exists || !team.data) return send(400, { error: 'Join the team first (Settings > Team), then download the code.' });
      // ask the host (with this computer's key) where the project's code lives
      const token = Object.values(team.data.tokens || {})[0];
      const r = await fetch(`${team.data.url}/api/v1/hello?agent=Claude`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
      const hello = await r.json().catch(() => null);
      if (!r.ok || !hello || !hello.ok) return send(400, { error: "Can't ask the host where the code is. Check the connection in Settings > Team." });
      const project = (hello.projects || []).find(p => p.id === String(body && body.projectId || ''));
      if (!project) return send(400, { error: 'The host has no project with that name.' });
      if (!project.repo) return send(400, { error: `The host does not know where "${project.name}" keeps its code. On the host, set the project's code folder (Settings > This project) to a Git project with an online repository (for example on GitHub).` });
      // the target: a new (or empty) folder in an existing parent folder on this computer
      const { assertLocalAbsolutePath } = require('../config/ProjectCreator');
      let folder;
      try {
        folder = (assertLocalAbsolutePath || ((p) => path.resolve(p)))(String(body && body.folder || ''), 'Folder');
      } catch (err) { return send(400, { error: err.message }); }
      if (!fs.existsSync(path.dirname(folder))) return send(400, { error: `The folder ${path.dirname(folder)} does not exist.` });
      if (fs.existsSync(folder) && fs.readdirSync(folder).length) return send(400, { error: `${folder} is not empty. Pick a new folder name.` });
      this._clone = { state: 'running', project: project.id, folder, repo: project.repo, startedAt: new Date().toISOString(), error: null };
      send(202, { ok: true, clone: this._clone });
      require('child_process').execFile('git', ['clone', '--', project.repo, folder],
        { timeout: 30 * 60 * 1000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
        (err, _stdout, stderr) => {
          if (!err) {
            this._clone = { ...this._clone, state: 'done', finishedAt: new Date().toISOString() };
          } else {
            const text = String(stderr || err.message || '');
            let message = 'Git could not download the code.';
            if (err.code === 'ENOENT') message = 'Git is not installed on this computer. Install Git (git-scm.com), then try again.';
            else if (/Authentication failed|could not read Username|Permission denied|Repository not found/i.test(text)) message = `Git could not log in to ${project.repo}. Sign in to your Git account on this computer (for example with GitHub Desktop, or "gh auth login"), then try again.`;
            else if (err.killed) message = 'The download took longer than 30 minutes and was stopped.';
            this._clone = { ...this._clone, state: 'failed', error: message, finishedAt: new Date().toISOString() };
          }
          this.broadcastDashboardEvent('TEAM_CLONE_CHANGED', {});
        });
      return undefined;
    } catch (err) {
      return send(400, { error: err.message });
    }
  }

  /** zrok status for the dashboard and /health, without the share token (it lets anyone manage the share) */
  _publicZrokStatus() {
    if (!this.zrokManager) return { enabled: false, status: 'DISABLED', publicUrl: null };
    const { shareToken, ...rest } = this.zrokManager.getStatus() || {};
    return rest;
  }

  /** This computer's team settings (config/remote.json next to local.json): never the keys, only the host name */
  _teamStatus() {
    try {
      const TeamConfig = require('../setup/TeamConfig');
      const file = TeamConfig.readTeamFile(path.dirname(this.localConfigPath));
      if (!file.exists) return { joined: false, host: null, agents: [], fileProblem: null };
      if (file.error || !file.data) return { joined: true, host: null, agents: [], fileProblem: file.error || 'The team settings file on this computer is damaged.' };
      return { joined: true, host: TeamConfig.hostOf(file.data.url), agents: Object.keys(file.data.tokens || {}), fileProblem: null };
    } catch (_) {
      return { joined: false, host: null, agents: [], fileProblem: null };
    }
  }

  /**
   * Join or leave a team from this computer's dashboard (Settings > Team). Owner only, on this computer only: it writes
   * config/remote.json, which the AI helpers read when they start.
   */
  async _handleTeam(req, res, url, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const TeamConfig = require('../setup/TeamConfig');
    const dir = path.dirname(this.localConfigPath);
    const hostLabel = (data) => { try { return TeamConfig.hostOf(data.url); } catch (_) { return null; } };
    try {
      if (url.pathname === '/api/team' && req.method === 'GET') return send(200, this._teamStatus());

      if (url.pathname === '/api/team/join' && req.method === 'POST') {
        const body = await readJsonBody();
        let incoming;
        try { incoming = TeamConfig.parseJoinText(body && body.text); } catch (err) { return send(400, { error: err.message }); }
        const current = TeamConfig.readTeamFile(dir);
        const merged = TeamConfig.mergeTeam(current.exists && current.data ? current.data : null, incoming);
        if (merged.replacesOtherHost && !(body && body.replace === true)) {
          const currentHost = hostLabel(current.data);
          const newHost = hostLabel(incoming);
          return send(409, { needsConfirm: true, currentHost, newHost, error: `This computer is already part of ${currentHost}'s team. Joining ${newHost} will leave that team.` });
        }
        const result = await TeamConfig.testTeam(merged.data, { timeoutMs: 8000 });
        // never leave this computer half-joined: nothing is written unless at least one AI helper got in
        if (!result.agents || !result.agents.some(a => a.ok)) {
          const firstError = (result.agents || []).map(a => a.error).find(Boolean);
          return send(400, { state: result.state, host: result.host, error: firstError || `Could not join the team (${result.state}).` });
        }
        // keys the host refused (removed or replaced there) are not kept: they would fail on every start
        for (const a of result.agents) if (a.refused) delete merged.data.tokens[a.agent];
        TeamConfig.writeTeamFile(dir, merged.data);
        try { this.logger.log({ level: 'INFO', type: 'TEAM_JOINED', summary: `Joined ${result.host}'s team (${Object.keys(merged.data.tokens).join(', ')})` }); } catch (_) { /* logging never blocks */ }
        this.broadcastDashboardEvent('TEAM_CHANGED', {});
        return send(200, { ok: true, ...result });
      }

      if (url.pathname === '/api/team/test' && req.method === 'POST') {
        const current = TeamConfig.readTeamFile(dir);
        if (!current.exists) return send(404, { error: 'This computer is not part of a team.' });
        if (current.error || !current.data) return send(400, { state: 'error', error: current.error || 'The team settings file on this computer is damaged.' });
        const result = await TeamConfig.testTeam(current.data, { timeoutMs: 8000 });
        return send(200, { ok: true, ...result });
      }

      if (url.pathname === '/api/team' && req.method === 'DELETE') {
        const current = TeamConfig.readTeamFile(dir);
        TeamConfig.removeTeamFile(dir);
        const who = current.data ? `${hostLabel(current.data)}'s` : 'the';
        try { this.logger.log({ level: 'INFO', type: 'TEAM_LEFT', summary: `Left ${who} team` }); } catch (_) { /* logging never blocks */ }
        this.broadcastDashboardEvent('TEAM_CHANGED', {});
        return send(200, { ok: true });
      }
      return send(405, { error: 'Not supported' });
    } catch (err) {
      return send(err.statusCode || 400, { error: err.message });
    }
  }

  /**
   * Gives every real project a stable id if it has none yet (projects made before Phase 3). Done when a computer is added,
   * the first moment the id matters, and saved in local.json "projectUuids" so it survives restarts. If it cannot be saved
   * the project stays without one, which means "not checked" (an id that changes on restart would lock joined computers out).
   */
  _ensureProjectUuids() {
    const { updateLocalConfig } = require('../config/ConfigLoader');
    for (const c of this.projects.values()) {
      if (c.def.placeholder || c.def.uuid) continue;
      const uuid = require('crypto').randomUUID();
      try {
        updateLocalConfig((cfg) => {
          cfg.projectUuids = { ...(cfg.projectUuids || {}), [c.id]: uuid };
          return cfg;
        }, { localPath: this.localConfigPath });
        c.def.uuid = uuid;
      } catch (err) {
        console.warn(`[EventBroker] Could not save an id for project '${c.id}': ${err.message}`);
      }
    }
  }

  /** The text of config/remote.json for a joining computer: host address, its keys, and the project ids it may check */
  _joinFile(keys) {
    this._ensureProjectUuids();
    const host = this._hostAddress();
    const projectUuids = {};
    for (const c of this.projects.values()) if (!c.def.placeholder && c.def.uuid) projectUuids[c.id] = c.def.uuid;
    const tokens = {};
    for (const k of keys) tokens[k.agent] = k.key;
    // Pasting this in Settings > Team on that computer ADDS these keys to the ones it already has (other helpers keep working)
    return {
      agents: keys.map(k => k.agent),
      hostAddressKnown: Boolean(host),
      joinFile: JSON.stringify({ url: host || 'https://PUT-HOST-ADDRESS-HERE', tokens, projectUuids }, null, 2)
    };
  }

  /** A removed or replaced computer key stops at once: its tool server, saved answers and online mark go */
  _forgetInstance(id) {
    const key = String(id || '').toLowerCase();
    if (!key) return;
    if (this._toolServers) {
      const srv = this._toolServers.get(key);
      if (srv) { try { srv.close(); } catch (_) { /* nothing to close */ } }
      this._toolServers.delete(key);
    }
    if (this._remoteResults) {
      for (const k of [...this._remoteResults.keys()]) if (k.startsWith(`${key}:`)) this._remoteResults.delete(k);
    }
    if (this._remoteSeen) this._remoteSeen.delete(key);
  }

  async _handleAgentKeys(req, res, url, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const changed = (type, entry) => {
      // id and label only: a key never goes to the log or the dashboard
      try {
        this.logger.log({ level: 'INFO', type, agentId: entry.id, summary: `${type === 'AGENT_KEY_REMOVED' ? 'Removed' : type === 'AGENT_KEY_ROTATED' ? 'New key for' : 'Added'} ${entry.agent} on ${entry.label}` });
      } catch (_) { /* logging never blocks */ }
      this.broadcastDashboardEvent('AGENT_KEYS_CHANGED', {});
    };
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'agent-keys', id?, 'rotate'?]
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;
    try {
      // "Address other computers use" can come with Add a computer / New key (only from this computer's own dashboard)
      const maybeSaveAddress = (body) => {
        if (body && typeof body.hostAddress === 'string' && body.hostAddress.trim() && this.isLocalBrowserRequest(req)) this._saveHostAddress(body.hostAddress);
      };
      // PUT /api/agent-keys/host-address { hostAddress }: change (or clear with "") the address other computers use
      if (id === 'host-address' && parts.length === 3 && req.method === 'PUT') {
        if (!this.isLocalBrowserRequest(req) || !req.headers.origin) return send(403, { ok: false, error: 'This can only be done in MailSocket on this computer.' });
        const body = await readJsonBody();
        const raw = body && typeof body.hostAddress === 'string' ? body.hostAddress.trim() : '';
        if (raw) {
          this._saveHostAddress(raw);
        } else {
          const { updateLocalConfig } = require('../config/ConfigLoader');
          updateLocalConfig((cfg) => { if (cfg.team) delete cfg.team.hostAddress; return cfg; }, { localPath: this.localConfigPath });
        }
        return send(200, { ok: true, hostAddress: this._hostAddress() });
      }
      // POST /api/agent-keys/check-address: does "this computer's address" really lead back to this computer?
      if (id === 'check-address' && parts.length === 3 && req.method === 'POST') {
        return send(200, { ok: true, hostAddress: this._hostAddress(), check: await this._checkHostAddress(this._hostAddress()) });
      }
      if (!id && req.method === 'GET') {
        const keys = this.agentKeys.list().map(k => ({ ...k, online: this._remoteSeenRecently(k.id) }));
        return send(200, { ok: true, keys, problem: this.agentKeys.problem || null, hostAddress: this._hostAddress() });
      }
      if (!id && req.method === 'POST') {
        const body = await readJsonBody();
        maybeSaveAddress(body);
        const made = this.agentKeys.createMany({ label: body && body.label, agents: body && body.agents });
        for (const k of made.keys) changed('AGENT_KEY_CREATED', { id: k.id, agent: k.agent, label: made.computer });
        this._tellLeader('added', made.computer, made.keys.map(k => k.id));
        const addressCheck = await this._checkHostAddress(this._hostAddress());
        return send(200, { ok: true, computer: made.computer, keys: made.keys.map(k => ({ id: k.id, agent: k.agent })), ...this._joinFile(made.keys), addressCheck });
      }
      if (id && parts[3] === 'rotate' && parts.length === 4 && req.method === 'POST') {
        let body = null;
        try { body = await readJsonBody(); } catch (_) { body = null; } // New key may come without a body
        maybeSaveAddress(body);
        const { entry, key } = this.agentKeys.rotate(id);
        this._forgetInstance(entry.id);
        changed('AGENT_KEY_ROTATED', entry);
        return send(200, { ok: true, id: entry.id, ...this._joinFile([{ id: entry.id, agent: entry.agent, key }]) });
      }
      if (id && parts.length === 3 && req.method === 'DELETE') {
        const entry = this.agentKeys.get(id);
        if (!entry) return send(404, { ok: false, error: `There is no computer key called ${id}.` });
        this.agentKeys.remove(id);
        this._forgetInstance(entry.id);
        changed('AGENT_KEY_REMOVED', entry);
        this._tellLeader('removed', entry.label, [entry.id]);
        return send(200, { ok: true });
      }
      return send(405, { ok: false, error: 'Not supported' });
    } catch (err) {
      // the store's messages are written for people ("You already have Claude on Office laptop.")
      return send(err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  // ─── Profile (house, character, look), Room members and chat ─────────────────────────────────────────

  /** This computer's person from local.json "profile": { house, character, theme }, or null when not set or not valid */
  _readProfile() {
    try {
      return HogwartsCast.cleanProfile((readJsonFile(this.localConfigPath) || {}).profile);
    } catch (_) {
      return null;
    }
  }

  /** MailSocket's writable folder on this computer (the one holding config/); crest pictures go in <home>/crests */
  _homeDir() {
    return path.dirname(path.dirname(this.localConfigPath));
  }

  /**
   * The crest picture the owner put on this computer for a house: { file, type } or null. Only the four house ids are
   * accepted and the file name is built here, never taken from the request.
   */
  _crestFile(house) {
    const id = HogwartsCast.houseId(house);
    if (!id || id !== house) return null;
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp' };
    for (const ext of Object.keys(types)) {
      const file = path.join(this._homeDir(), 'crests', `${id}.${ext}`);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.size > 0 && st.size <= 5 * 1024 * 1024) return { file, type: types[ext] };
      } catch (_) { /* not there: try the next kind */ }
    }
    return null;
  }

  /** Lines of <home>/quotes.txt (at most 500 lines of 300 characters), or null when there is no such file */
  _ownQuotes() {
    try {
      const file = path.join(this._homeDir(), 'quotes.txt');
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 512 * 1024) return null;
      const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
        .map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.slice(0, 300)).slice(0, 500);
      return lines.length ? lines : null;
    } catch (_) {
      return null;
    }
  }

  /** { gryffindor: true|false, ... }: which houses have a crest picture on this computer */
  _crestsAvailable() {
    const out = {};
    for (const id of HogwartsCast.HOUSE_IDS) out[id] = Boolean(this._crestFile(id));
    return out;
  }

  /** GET /api/theme/crest/:house: sends the owner's crest picture for that house */
  _handleCrest(req, res, url) {
    const fail = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error }));
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'Use GET');
    let house = '';
    try { house = decodeURIComponent(url.pathname.slice('/api/theme/crest/'.length)); } catch (_) { house = ''; }
    const crest = this._crestFile(house);
    if (!crest) return fail(404, 'There is no crest picture for that house on this computer.');
    let data;
    try { data = fs.readFileSync(crest.file); } catch (_) { return fail(404, 'The crest picture could not be read.'); }
    res.writeHead(200, {
      'Content-Type': crest.type,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      // an SVG opened on its own must not run scripts in the dashboard's address
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
    });
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  /** 'Claude-Pc28' -> 'Pc28': the computer (Room member) a computer key belongs to */
  _memberOfInstance(instanceId) {
    const s = String(instanceId || '');
    const i = s.indexOf('-');
    const m = i > 0 ? s.slice(i + 1) : '';
    return m && m.toLowerCase() !== 'host' ? m : null; // "host" is the host's own member id
  }

  _chatSeenRecently(member) {
    const t = this._chatSeen && this._chatSeen.get(String(member).toLowerCase());
    return Boolean(t && Date.now() - t < 2 * 60 * 1000);
  }

  /**
   * Everyone in this Room: the host (always online) and one member per joined computer (from the computer keys; several
   * keys of one computer are one member). name = the character when known, else the computer's label.
   */
  _roomMembers() {
    const hostProfile = this._readProfile();
    const hostLabel = require('os').hostname();
    const members = [{
      member: 'host',
      name: hostProfile ? hostProfile.character : hostLabel,
      house: hostProfile ? hostProfile.house : null,
      character: hostProfile ? hostProfile.character : null,
      label: hostLabel,
      online: true
    }];
    const computers = new Map();
    for (const k of this.agentKeys.list()) {
      const member = this._memberOfInstance(k.id);
      if (!member) continue;
      const e = computers.get(member.toLowerCase()) || { member, label: k.label, ids: [] };
      e.ids.push(k.id);
      computers.set(member.toLowerCase(), e);
    }
    for (const e of computers.values()) {
      const p = this.chatStore.getProfile(e.member);
      members.push({
        member: e.member,
        name: p ? p.character : e.label,
        house: p ? p.house : null,
        character: p ? p.character : null,
        label: e.label,
        online: e.ids.some(id => this._remoteSeenRecently(id)) || this._chatSeenRecently(e.member)
      });
    }
    return members;
  }

  /** What `me` sees: { ok, me, members, messages (id > since, last 200 at most) } */
  _chatView(me, since) {
    const n = Number.parseInt(since, 10);
    return { ok: true, me, members: this._roomMembers(), messages: this.chatStore.listFor(me, Number.isFinite(n) && n > 0 ? n : 0) };
  }

  /** Checks "to" (null = the Room) and saves a message from `from`; tells this host's dashboards */
  _postChatMessage(from, body) {
    const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };
    if (!body || typeof body !== 'object') throw bad('Write a message first.');
    const members = this._roomMembers();
    const me = members.find(m => m.member === from);
    let to = null;
    if (body.to !== undefined && body.to !== null && body.to !== '') {
      if (typeof body.to !== 'string') throw bad('Say who the message is for.');
      const target = members.find(m => m.member === body.to) || members.find(m => m.member.toLowerCase() === body.to.toLowerCase());
      if (!target) throw bad('That person is not in this Room any more.');
      if (target.member === from) throw bad('You cannot send a one-to-one message to yourself.');
      to = target.member;
    }
    const message = this.chatStore.add({ from, fromName: me ? me.name : from, fromHouse: me ? me.house : null, to, text: body.text });
    // no text in the event: a one-to-one message between two other computers is not for the host's dashboard
    this.broadcastDashboardEvent('CHAT_MESSAGE', { id: message.id, from: message.from, to: message.to });
    return message;
  }

  /** The host this computer joined (config/remote.json): { url, token, host } when usable, else null */
  _joinedTeam() {
    try {
      const TeamConfig = require('../setup/TeamConfig');
      const file = TeamConfig.readTeamFile(path.dirname(this.localConfigPath));
      if (!file.exists || file.error || !file.data) return null;
      const { checkRemoteUrl } = require('../mcp/RemoteMcpServer');
      const checked = checkRemoteUrl(file.data.url, {});
      if (checked.error) return null;
      const token = Object.values(file.data.tokens || {}).find(t => typeof t === 'string' && t.startsWith('msk_'));
      if (!token) return null;
      return { url: checked.url, token, host: TeamConfig.hostOf(checked.url) };
    } catch (_) {
      return null;
    }
  }

  /** Calls the host's /api/v1/chat with this computer's key. Throws an Error with a plain message and a status. */
  async _hostChatCall(team, method, apiPath, body, timeoutMs = 8000) {
    const fail = (status, msg) => { const e = new Error(msg); e.statusCode = status; return e; };
    let r;
    try {
      r = await fetch(team.url + apiPath, {
        method,
        headers: { Authorization: `Bearer ${team.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (_) {
      throw fail(502, "Can't reach the host computer for the chat. Check that it is on, MailSocket is running there, and remote access is on.");
    }
    let json = null;
    try { json = await r.json(); } catch (_) { /* not MailSocket */ }
    if (r.status === 404) throw fail(502, 'The host runs an older MailSocket without chat. Update MailSocket on the host.');
    if (!json) throw fail(502, 'The host did not answer like MailSocket. Its address may have changed: join the team again.');
    if (r.status === 401) throw fail(502, "The host did not accept this computer's key (it was removed or replaced). Join the team again.");
    if (!r.ok || json.ok === false) {
      const status = r.status === 429 ? 429 : r.status >= 500 ? 502 : 400;
      throw fail(status, typeof json.error === 'string' ? json.error : `The host answered with an error (HTTP ${r.status}).`);
    }
    return json;
  }

  /** Character names other people in this Room already use (on a joined computer: asked from the host) */
  async _roomTaken() {
    const team = this._joinedTeam();
    if (team) {
      try {
        const json = await this._hostChatCall(team, 'GET', `/api/v1/chat?since=${Number.MAX_SAFE_INTEGER}`, null, 4000);
        return (Array.isArray(json.members) ? json.members : []).filter(m => m && m.member !== json.me && typeof m.character === 'string').map(m => m.character);
      } catch (_) {
        return []; // the host is not reachable now: the house default is fine
      }
    }
    return this._roomMembers().filter(m => m.member !== 'host' && m.character).map(m => m.character);
  }

  /** GET/PUT /api/profile (the caller already checked owner, and for PUT this computer + Origin) */
  async _handleProfile(req, res, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      if (req.method === 'GET') {
        return send(200, {
          ok: true,
          profile: this._readProfile(),
          houses: HogwartsCast.HOUSES,
          cast: HogwartsCast.CAST,
          taken: await this._roomTaken(),
          crests: this._crestsAvailable()
        });
      }
      if (req.method !== 'PUT') return send(405, { ok: false, error: 'Use GET or PUT' });
      let body;
      try { body = await readJsonBody(); } catch (_) { return send(400, { ok: false, error: 'The request was not valid JSON.' }); }
      // only needed when the server picks the character (a house without one)
      const needsTaken = body && typeof body === 'object' && body.house && !body.character;
      const taken = needsTaken ? await this._roomTaken() : [];
      const saved = HogwartsCast.applyProfileChange(this._readProfile(), body, taken);
      const { updateLocalConfig } = require('../config/ConfigLoader');
      updateLocalConfig((cfg) => { cfg.profile = saved; return cfg; }, { localPath: this.localConfigPath });
      this.broadcastDashboardEvent('PROFILE_CHANGED', { profile: saved });
      return send(200, { ok: true, profile: saved });
    } catch (err) {
      return send(err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  /** /api/chat on this computer's dashboard: the host's own chat, or passed on to the host when this computer joined one */
  async _handleChat(req, res, url, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      if (req.method !== 'GET' && req.method !== 'POST') return send(405, { ok: false, error: 'Use GET or POST' });
      let body = null;
      if (req.method === 'POST') {
        try { body = await readJsonBody(); } catch (_) { return send(400, { ok: false, error: 'The request was not valid JSON.' }); }
      }
      const team = this._joinedTeam();
      if (!team) {
        // this computer is its own Room
        if (req.method === 'GET') return send(200, { ...this._chatView('host', url.searchParams.get('since')), joined: false, host: null });
        return send(200, { ok: true, message: this._postChatMessage('host', body) });
      }
      // joined: the host keeps the chat. This computer's house and character go along so the host can show them.
      const profile = this._readProfile();
      if (req.method === 'GET') {
        const q = new URLSearchParams();
        const n = Number.parseInt(url.searchParams.get('since'), 10);
        q.set('since', String(Number.isFinite(n) && n > 0 ? n : 0));
        if (profile) { q.set('house', profile.house); q.set('character', profile.character); }
        const json = await this._hostChatCall(team, 'GET', `/api/v1/chat?${q}`);
        return send(200, { ok: true, me: json.me, members: json.members || [], messages: json.messages || [], joined: true, host: team.host });
      }
      const json = await this._hostChatCall(team, 'POST', '/api/v1/chat', {
        text: body && body.text,
        to: body && body.to,
        profile: profile ? { house: profile.house, character: profile.character } : undefined
      });
      if (json.message) this.broadcastDashboardEvent('CHAT_MESSAGE', { id: json.message.id, from: json.message.from, to: json.message.to });
      return send(200, { ok: true, message: json.message || null });
    } catch (err) {
      return send(err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  /** /api/v1/chat on the host: a person on a joined computer, signed in with one of that computer's keys */
  async _handleChatV1(req, res, url, identity, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      if (!identity.ok) {
        this.metrics.authFailures++;
        return send(401, { ok: false, error: "This computer is not allowed to chat here: its key is missing, wrong, or was removed or replaced. Join the team again." });
      }
      // chat is between people on computers: the owner key and AI helper type keys are not a computer
      const member = identity.instance && !identity.isShared ? this._memberOfInstance(identity.instance) : null;
      if (!member) return send(403, { ok: false, error: "Chat here is only for joined computers. Use one of this computer's keys from its team settings." });
      if (req.method !== 'GET' && req.method !== 'POST') return send(405, { ok: false, error: 'Use GET or POST' });
      if (!this._chatSeen) this._chatSeen = new Map();
      this._chatSeen.set(member.toLowerCase(), Date.now());
      // the house and character that computer uses (shown to everyone in the Room); ignored when not valid
      const remember = (p) => {
        const clean = HogwartsCast.cleanProfile(p);
        if (clean) this.chatStore.setProfile(member, { house: clean.house, character: clean.character });
      };
      if (req.method === 'GET') {
        if (url.searchParams.get('house')) remember({ house: url.searchParams.get('house'), character: url.searchParams.get('character') });
        return send(200, this._chatView(member, url.searchParams.get('since')));
      }
      let body;
      try { body = await readJsonBody(); } catch (_) { return send(400, { ok: false, error: 'The request was not valid JSON.' }); }
      if (body && body.profile) remember(body.profile);
      return send(200, { ok: true, message: this._postChatMessage(member, body) });
    } catch (err) {
      return send(err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  async _handleRemoteV1(req, res, url, identity, readJsonBody) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (!identity.ok) {
      this.metrics.authFailures++;
      return send(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'This computer is not allowed to talk to MailSocket: its key is missing, wrong, or was removed or replaced. Ask the owner for a new one from the MailSocket app.' } });
    }

    if (url.pathname === '/api/v1/hello') {
      if (req.method !== 'GET') return send(405, { ok: false, error: { code: 'METHOD', message: 'Use GET' } });
      const who = this._remoteAgentFor(identity, url.searchParams.get('agent'));
      if (who.error) return send(identity.isShared ? 400 : 401, { ok: false, error: { code: 'AGENT', message: who.error } });
      // The remote client asks this every minute, which keeps the agent shown as online while it is idle
      this._markRemoteSeen(who.instance);
      const real = Array.from(this.projects.values()).filter(c => !c.def.placeholder);
      return send(200, {
        ok: true,
        protocol: 1,
        agent: who.agent,
        instance: who.instance,
        server: { name: 'MailSocket', version: this._appVersion() },
        defaultProject: real.length ? this.defaultProjectId : null,
        // repo: where a joined computer can download the project's code (git clone), when the host knows it
        projects: await Promise.all(real.map(async c => ({ id: c.id, name: c.name, uuid: c.def.uuid || null, repo: await this._projectRepoUrl(c) })))
      });
    }

    if (req.method !== 'POST') return send(405, { ok: false, error: { code: 'METHOD', message: 'Use POST' } });
    let body;
    try {
      body = await readJsonBody();
    } catch (err) {
      return send(400, { ok: false, error: { code: 'BAD_REQUEST', message: err.message } });
    }
    const tool = body && typeof body.tool === 'string' ? body.tool : '';
    const args = body && body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? { ...body.args } : {};
    const requestId = body && body.requestId ? String(body.requestId).slice(0, 128) : null;
    if (!tool) return send(400, { ok: false, error: { code: 'BAD_REQUEST', message: 'Missing "tool".' } });

    const who = this._remoteAgentFor(identity, body.agent);
    if (who.error) return send(identity.isShared ? 400 : 401, { ok: false, error: { code: 'AGENT', message: who.error } });

    // A remote call must finish well inside an HTTP timeout: long waits are cut to 25 s (the client simply asks again)
    if (tool === 'wait_for_message') {
      const t = Number(args.timeoutSeconds);
      args.timeoutSeconds = Number.isFinite(t) && t > 0 ? Math.min(t, 25) : 25;
    }

    // Retry-safe: a request id seen before (same agent) returns the first answer instead of running the tool again.
    // Matters for reads too: get_pending_messages and wait_for_message move the agent's read position.
    if (!this._remoteResults) this._remoteResults = new Map();
    const cacheKey = requestId ? `${who.instance.toLowerCase()}:${requestId}` : null;
    if (cacheKey && this._remoteResults.has(cacheKey)) {
      const prior = this._remoteResults.get(cacheKey);
      const out = await prior.promise;
      return send(200, { ...out, replayed: true });
    }

    const started = Date.now();
    this._markRemoteSeen(who.instance);
    const run = (async () => {
      try {
        const result = await this._toolServerFor(who.instance).executeTool(tool, args);
        // The key may have been removed while the call ran (a long wait_for_message): its answer is not handed out
        if (identity.instance && !(identity.stillValid ? identity.stillValid() : this.agentKeys.isActive(identity.instance))) {
          return { ok: false, revoked: true, error: { code: 'UNAUTHORIZED', message: 'This computer\'s key was removed or replaced. Ask the owner for a new one from the MailSocket app.' } };
        }
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: { code: 'TOOL_ERROR', message: err.message } };
      }
    })();
    if (cacheKey) {
      this._remoteResults.set(cacheKey, { promise: run, at: started });
      // keep the last 10 minutes, at most 2000 answers
      for (const [k, v] of this._remoteResults) {
        if (this._remoteResults.size <= 2000 && started - v.at < 10 * 60 * 1000) break;
        this._remoteResults.delete(k);
      }
    }
    const out = await run;
    if (out.revoked) {
      if (cacheKey) this._remoteResults.delete(cacheKey);
      return send(401, { ok: false, error: out.error });
    }

    // Audit trail: who, what, which project, result. Never the arguments themselves (message bodies, possible secrets).
    try {
      this.logger.log({
        level: out.ok ? 'INFO' : 'WARN',
        type: 'REMOTE_TOOL_CALL',
        agentId: who.instance,
        project: args.project ? String(args.project).toLowerCase() : undefined,
        summary: `${who.instance} ran ${tool} remotely: ${out.ok ? 'ok' : `failed (${out.error.message})`} in ${Date.now() - started} ms`,
        details: { tool, requestId }
      });
    } catch (_) { /* logging never breaks the call */ }
    return send(200, out);
  }

  _appVersion() {
    try { return require('../../package.json').version; } catch (_) { return 'unknown'; }
  }

  /** Runs a timer / callback body; logs instead of letting an exception end the broker process. */
  _guarded(label, fn) {
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') r.catch((err) => this._reportBackgroundError(label, err));
    } catch (err) {
      this._reportBackgroundError(label, err);
    }
  }

  _reportBackgroundError(label, err) {
    this.lastError = `${label}: ${err && err.message}`;
    console.error(`[EventBroker] ${label} failed: ${err && err.stack || err}`);
    try {
      this.logger.log({ level: 'ERROR', type: 'BACKGROUND_ERROR', summary: `${label} failed: ${err && err.message}` });
    } catch (_) { /* logging must never throw here */ }
  }

  _httpFailure(res, err) {
    this._reportBackgroundError('http request', err);
    try {
      if (!res.headersSent) res.writeHead(err && err.statusCode ? err.statusCode : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err && err.statusCode ? err.message : 'Internal error' }));
    } catch (_) { /* socket already gone */ }
  }

  handleHttpRequest(req, res) {
    const url = new URL(req.url, `http://${this.host}:${this.httpPort}`);

    // CORS headers: open for /health, local-origin reflection for API routes
    const reqOrigin = req.headers.origin;
    if (url.pathname === '/health') {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (reqOrigin) {
      try {
        const originHost = new URL(reqOrigin).hostname.toLowerCase();
        if (originHost === '127.0.0.1' || originHost === 'localhost' || originHost === '[::1]') {
          res.setHeader('Access-Control-Allow-Origin', reqOrigin);
          res.setHeader('Vary', 'Origin');
        }
      } catch (_) {}
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    // Helper for auth verification (supports shared token and per-agent tokens)
    const resolveHttpIdentity = () => {
      const authHeader = req.headers['authorization'];
      if (!authHeader) return { ok: false, isShared: false, agent: null, instance: null };
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (token && this._tokensEqual(token, this.authToken)) return { ok: true, isShared: true, agent: null, instance: null };
      for (const [agent, tok] of this.agentTokens.entries()) {
        if (token && this._tokensEqual(token, tok)) return { ok: true, isShared: false, agent, instance: null };
      }
      // A computer key: the agent type ("claude") for type-level checks, the instance ("Claude-Officelaptop") for who it is
      const key = token ? this.agentKeys.verify(token) : null;
      if (key) {
        const id = { ok: true, isShared: false, agent: String(key.agent).toLowerCase(), instance: key.id };
        // kept out of JSON and logs: lets a long call check that THIS key is still current when it finishes
        Object.defineProperty(id, 'stillValid', { enumerable: false, value: () => { const k = this.agentKeys.verify(token); return Boolean(k && k.id === key.id); } });
        return id;
      }
      return { ok: false, isShared: false, agent: null, instance: null };
    };
    const verifyAuth = () => resolveHttpIdentity().ok;
    // Owner actions (projects, agents, service control, deleting cards...) need the owner token, which only the dashboard has.
    // An agent's own token is accepted for agent work but not for these. Writes the 401/403 itself; returns true when denied.
    const denyUnlessOwner = () => {
      const id = resolveHttpIdentity();
      if (!id.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return true;
      }
      if (!id.isShared) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Only the MailSocket owner can do this (from the dashboard). Agents cannot change projects, agents, services or delete cards.' }));
        return true;
      }
      return false;
    };
    // Who did it: an agent token always records that agent, whatever name the request body claims; the owner token keeps the
    // name the dashboard sends (or the fallback).
    const actorName = (claimed, fallback) => {
      const id = resolveHttpIdentity();
      if (id.ok && !id.isShared && id.instance) return id.instance;
      if (id.ok && !id.isShared && id.agent) {
        const reg = this.agentRegistry.get(id.agent);
        return (reg && reg.id) || normalizeAgentId(id.agent) || id.agent;
      }
      return claimed || fallback;
    };

    // Helper to read JSON request body
    const readJsonBody = () => new Promise((resolve, reject) => {
      // Collect raw bytes and decode once: decoding per chunk corrupts multi-byte UTF-8 split across chunks
      const chunks = [];
      let received = 0;
      req.on('data', chunk => {
        received += chunk.length;
        if (received > 524288) { // 512 KB
          reject(new Error('Payload too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve(body ? JSON.parse(body) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });

    // ─── Ask to join (another computer, no key yet): rate limited, answered by the owner on this computer ───
    // GET  /api/v1/join/info      this computer's name and AI helpers (so the other computer can pick)
    // POST /api/v1/join/request   { computer, agents } -> { requestId, secret, code }
    // POST /api/v1/join/status    { requestId, secret } -> pending | denied | approved (join text, once)
    if (url.pathname === '/api/v1/join/info' || url.pathname === '/api/v1/join/request' || url.pathname === '/api/v1/join/status') {
      return this._handleJoinAnonymous(req, res, url, readJsonBody);
    }

    // Read-only data endpoints: a tunnelled/remote viewer must present the token.
    // A browser on this machine keeps working without it.
    if (req.method === 'GET' &&
        (url.pathname.startsWith('/api/') || url.pathname === '/health' || url.pathname === '/status') &&
        url.pathname !== '/api/config' &&
        !this.isLocalBrowserRequest(req) && !verifyAuth()) {
      this.metrics.authFailures++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid Bearer token' }));
    }

    // ─── Remote agents (another computer): v1 ───────────────────────────────────────────
    // GET  /api/v1/hello      who am I, which projects exist (a connection test for the remote client and the app)
    // POST /api/v1/mcp/call   run one MailSocket tool here, on this computer, as the agent the token belongs to
    if (url.pathname === '/api/v1/hello' || url.pathname === '/api/v1/mcp/call') {
      return this._handleRemoteV1(req, res, url, resolveHttpIdentity(), readJsonBody);
    }

    // ─── Remote access (zrok): turn it on or off from the dashboard. Owner, on this computer only ───
    // POST /api/zrok { enabled: true|false, token?: "<zrok account token>" }
    if (url.pathname === '/api/zrok' && req.method === 'POST') {
      if (denyUnlessOwner()) return;
      if (!this.isLocalBrowserRequest(req) || !req.headers.origin) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleZrok(req, res, readJsonBody);
    }

    // ─── Computers asking to join (owner answers): GET /api/join-requests, POST /api/join-requests/:id/approve|deny ───
    if (url.pathname === '/api/join-requests' || url.pathname.startsWith('/api/join-requests/')) {
      if (denyUnlessOwner()) return;
      if (req.method !== 'GET' && (!this.isLocalBrowserRequest(req) || !req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleJoinRequests(req, res, url);
    }

    // ─── Ask a host to join (this computer): look up, ask, check. Owner, on this computer only ───
    if (req.method === 'POST' && (url.pathname === '/api/team/lookup' || url.pathname === '/api/team/request' || url.pathname === '/api/team/request/check')) {
      if (denyUnlessOwner()) return;
      if (!this.isLocalBrowserRequest(req) || !req.headers.origin) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleTeamRequest(req, res, url, readJsonBody);
    }

    // ─── Get the project's code on a joined computer: GET /api/team/projects, GET/POST /api/team/clone (owner, this computer) ───
    if (url.pathname === '/api/team/projects' || url.pathname === '/api/team/clone') {
      if (denyUnlessOwner()) return;
      if (req.method !== 'GET' && (!this.isLocalBrowserRequest(req) || !req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleTeamClone(req, res, readJsonBody, url.pathname === '/api/team/projects');
    }

    // ─── Team (this computer joins another computer's team): owner, on this computer only ───
    if (url.pathname === '/api/team' || url.pathname === '/api/team/join' || url.pathname === '/api/team/test') {
      if (denyUnlessOwner()) return;
      if (!this.isLocalBrowserRequest(req) || (req.method !== 'GET' && !req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleTeam(req, res, url, readJsonBody);
    }

    // ─── Computer keys (owner only): let an agent on another computer join ─────────────
    // GET    /api/agent-keys              the computers, never their keys
    // POST   /api/agent-keys              { label, agents: ['Claude', ...] } -> the join file, shown once
    // POST   /api/agent-keys/:id/rotate   new key for one computer (the old one stops working at once)
    // DELETE /api/agent-keys/:id          remove a computer
    if (url.pathname === '/api/agent-keys' || url.pathname.startsWith('/api/agent-keys/')) {
      if (denyUnlessOwner()) return;
      return this._handleAgentKeys(req, res, url, readJsonBody);
    }

    // ─── Profile: this computer's house, character and look (owner; changes only in MailSocket on this computer) ───
    // GET /api/profile -> { ok, profile|null, houses, cast, taken, crests }     PUT /api/profile { house?, character?, theme? }
    if (url.pathname === '/api/profile') {
      if (denyUnlessOwner()) return;
      if (req.method === 'PUT' && (!this.isLocalBrowserRequest(req) || !req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleProfile(req, res, readJsonBody);
    }

    // ─── House crest pictures the owner put in <home>/crests (never shipped with the app): GET /api/theme/crest/:house ───
    // (the read-only gate above already asks a remote viewer for a key)
    if (url.pathname.startsWith('/api/theme/crest/')) {
      return this._handleCrest(req, res, url);
    }

    // ─── The owner's own footer quotes: <home>/quotes.txt, one per line (never shipped with the app) ───
    if (req.method === 'GET' && url.pathname === '/api/theme/quotes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, quotes: this._ownQuotes() }));
    }

    // ─── Chat on this computer's dashboard (owner): GET /api/chat?since=<id>, POST /api/chat { text, to? } ───
    // On a joined computer these are passed on to the host; otherwise this computer is its own Room.
    if (url.pathname === '/api/chat') {
      if (denyUnlessOwner()) return;
      if (req.method === 'POST' && (!this.isLocalBrowserRequest(req) || !req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'This can only be done in MailSocket on this computer.' }));
      }
      return this._handleChat(req, res, url, readJsonBody);
    }

    // ─── Chat for joined computers (a person on another computer, signed in with one of that computer's keys) ───
    // GET /api/v1/chat?since=<id>[&house=&character=], POST /api/v1/chat { text, to?, profile?: { house, character } }
    if (url.pathname === '/api/v1/chat') {
      return this._handleChatV1(req, res, url, resolveHttpIdentity(), readJsonBody);
    }

    // Project scope: ?project=<id> (default project when omitted). POST bodies may
    // also carry "project", which overrides the query parameter.
    let ctx;
    try {
      ctx = this.getProject(url.searchParams.get('project'));
    } catch (err) {
      // Bootstrap endpoints must keep working when a client remembers a removed project
      if (url.pathname === '/api/config' || url.pathname === '/api/projects' || url.pathname === '/api/projects/inspect' || !url.pathname.startsWith('/api/') && url.pathname !== '/publish' && url.pathname !== '/requeue' && url.pathname !== '/status' && url.pathname !== '/health') {
        ctx = this.getProject();
      } else {
        res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message, projects: Array.from(this.projects.keys()) }));
      }
    }

    // GET /api/projects (configured projects for the dashboard picker / MCP clients)
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ defaultProject: this.defaultProjectId, projects: this.listProjects() }));
    }

    // Inspect a copied project folder without changing it. Local browser only: paths are machine-local.
    if (req.method === 'POST' && url.pathname === '/api/projects/inspect') {
      if (!verifyAuth() || !this.isLocalBrowserRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Folder inspection is only available from the MailSocket machine.' }));
      }
      readJsonBody().then(body => inspectProjectFolder(body.folderPath || body.folder)).then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
      }).catch(err => { res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: err.message })); });
      return;
    }

    // POST /api/projects (create a project at runtime: no config editing, no restart)
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      if (!verifyAuth()) this.metrics.authFailures++;
      if (denyUnlessOwner()) return;
      const sendJson = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      readJsonBody().then(async (body) => {
        // Custom folders are only honoured for requests from this machine, never through the tunnel
        const allowExternal = this.isLocalBrowserRequest(req);
        const existingIds = Array.from(this.projects.values()).filter(c => !c.def.placeholder).map(c => c.id);
        const existingDefs = Array.from(this.projects.values()).filter(c => !c.def.placeholder).map(c => c.def);
        const created = ProjectCreator.createProject(body, { existingIds, existingDefs, allowExternal, localPath: this.localConfigPath, root: this.projectsRoot });
        let projectCtx;
        try {
          projectCtx = await this.addProject(created.def, { makeDefault: created.makeDefault });
        } catch (err) {
          ProjectCreator.removeProjectFromLocalConfig(created.id, { localPath: this.localConfigPath });
          throw err;
        }

        // Tell the agents inside the project's own mailbox (they see it with get_pending_messages)
        let welcomePosted = false;
        let welcomeError = null;
        if (body.welcome !== false && projectCtx.services && projectCtx.services.mailboxService && projectCtx.def.mailboxPath) {
          try {
            await projectCtx.services.mailboxService.postMessage({
              as: 'H',
              to: 'All',
              body: ProjectCreator.buildAgentBrief(created.def),
              status: 'OPEN'
            });
            welcomePosted = true;
          } catch (err) {
            welcomeError = err.message; // creation still succeeded; the owner can paste the brief by hand
          }
        }

        const summary = this.listProjects().find(p => p.id === created.id);
        sendJson(201, {
          success: true,
          project: summary,
          createdMailbox: created.createdMailbox,
          welcomePosted,
          welcomeError,
          brief: ProjectCreator.buildAgentBrief(created.def)
        });
      }).catch((err) => {
        sendJson(err.statusCode || 400, { error: err.message });
      });
      return;
    }

    // PATCH /api/projects/<id> { workingDir } (owner, on this computer only): the project's code folder for code progress
    if (req.method === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(url.pathname)) {
      if (denyUnlessOwner()) return;
      if (!this.isLocalBrowserRequest(req) || !req.headers.origin) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This can only be done in MailSocket on this computer.' }));
      }
      const id = decodeURIComponent(url.pathname.split('/').pop()).toLowerCase();
      readJsonBody().then((body) => {
        try {
          const target = this.getProject(id);
          const saved = ProjectCreator.setProjectWorkingDir(id, body && body.workingDir, { localPath: this.localConfigPath });
          target.def.workingDir = saved;
          if (target.gitSignals) { try { target.gitSignals.stop(); } catch (_) { /* nothing running */ } }
          target.gitSignals = this._makeGitSignals(target);
          if (target.gitSignals) this._guarded('git signals', () => target.gitSignals.refresh());
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, project: { id, workingDir: saved } }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // DELETE /api/projects/<id> (stop watching and unlist; mailbox, board and state files are kept)
    if (req.method === 'DELETE' && /^\/api\/projects\/[^/]+$/.test(url.pathname)) {
      if (!verifyAuth()) this.metrics.authFailures++;
      if (denyUnlessOwner()) return;
      const id = decodeURIComponent(url.pathname.split('/').pop()).toLowerCase();
      try {
        this.getProject(id);
        const local = readJsonFile(this.localConfigPath);
        if (!local.projects || !Object.prototype.hasOwnProperty.call(local.projects, id)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Project '${id}' is defined outside config/local.json (e.g. in config/default.json) and cannot be removed from the dashboard.` }));
        }
        this._backupProjectSafe(this.getProject(id), 'pre_delete_project');
        ProjectCreator.removeProjectFromLocalConfig(id, { localPath: this.localConfigPath });
        this.removeProject(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, removed: id, defaultProject: this.defaultProjectId, projects: this.listProjects() }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // GET /api/projects/brief (text an owner can paste into an agent chat for the scoped project)
    if (req.method === 'GET' && url.pathname === '/api/projects/brief') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ project: ctx.id, brief: ProjectCreator.buildAgentBrief(ctx.def) }));
    }

    // GET /api/setup/agents (where each agent keeps its MCP config + the exact snippet; read-only)
    if (req.method === 'GET' && url.pathname === '/api/setup/agents') {
      const ownerView = resolveHttpIdentity().isShared === true;
      const installed = AgentConfigInstaller.detectInstalledApps(this.agentSetup || {});
      const detected = AgentConfigInstaller.detectAgentConfigs(this.agentSetup || {}).map(a => {
        const files = (a.files || []).map(f => {
          let current = false;
          if (f.exists && f.installed && !f.invalid) {
            try {
              current = AgentConfigInstaller.applyAgentConfig({ agentKey: a.key, file: f.path, dryRun: true }).action === 'unchanged';
            } catch (_) { current = false; }
          }
          return { ...f, current };
        });
        return {
          ...a,
          installed: Boolean(installed[a.key] || files.some(f => f.exists)),
          current: files.some(f => f.current),
          files,
          // The copy-paste snippet carries that agent's token: shown in full only to the owner (dashboard), hidden otherwise
          snippet: AgentConfigInstaller.manualSnippet(a.key, { redactToken: !ownerView })
        };
      });
      const unconfigured = detected
        .filter(a => a.installed && !a.current)
        .map(a => ({ key: a.key, label: a.label }));
      const needsSetup = unconfigured.length > 0;
      const canApply = this.isLocalBrowserRequest(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        projectRoot: AgentConfigInstaller.PROJECT_ROOT,
        setupCommand: 'npm run setup:agents',
        claudeCodeCommand: AgentConfigInstaller.claudeCodeCommand(),
        needsSetup,
        unconfigured,
        canApply,
        agents: detected
      }));
    }

    // POST /api/setup/agents/apply (and /api/setup/agents) — automatic MCP setup
    if (req.method === 'POST' && (url.pathname === '/api/setup/agents/apply' || url.pathname === '/api/setup/agents')) {
      if (denyUnlessOwner()) return;
      if (!req.headers.origin || !this.isLocalBrowserRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Forbidden: local Origin required' }));
      }
      readJsonBody().then(async (parsed) => {
        const agent = parsed && parsed.agent ? String(parsed.agent).trim() : undefined;
        if (agent) {
          const known = AgentConfigInstaller.detectAgentConfigs().map(a => a.key);
          if (!known.includes(agent)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Unknown agent '${agent}'` }));
          }
        }
        const { runAutoSetup } = require('../setup/AutoSetup');
        const result = await runAutoSetup({
          apply: true,
          agents: agent ? [agent] : null,
          installerOptions: this.agentSetup || {},
          runClaude: this.agentSetup && this.agentSetup.runClaude
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, ...result }));
      }).catch((err) => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // App gateway: responders (agent tokens) and the owner's app management
    if (/^\/api\/(apps|app-requests)(\/|$)/.test(url.pathname)) {
      return this._handleGatewayHttp(req, res, url, resolveHttpIdentity(), readJsonBody);
    }

    // GET /api/doctor (run Doctor health checks; requires auth + local request)
    if (req.method === 'GET' && url.pathname === '/api/doctor') {
      if (denyUnlessOwner()) return;
      if (!this.isLocalBrowserRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Forbidden' }));
      }
      runDoctor(this.rootDir ? { rootDir: this.rootDir } : {}).then((report) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(report));
      }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // UI bootstrap configuration. The auth token is only disclosed to a
    // browser on this machine, never to tunnelled/proxied requests.
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const cfg = { wsPort: this.port, httpPort: this.httpPort, defaultProject: this.defaultProjectId };
      if (this.isLocalBrowserRequest(req)) cfg.authToken = this.authToken;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(cfg));
    }

    // 1. Existing /health and /status endpoints
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/status')) {
      const connected = [];
      for (const [, state] of this.clients.entries()) {
        if (state.authenticated) {
          connected.push({
            agentId: state.agentId,
            subscriptions: Array.from(state.subscriptions),
            connectedAt: state.connectedAt
          });
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'UP',
        timestamp: new Date().toISOString(),
        metrics: this.metrics,
        zrok: this._publicZrokStatus(),
        activeTasks: Array.from(ctx.stateStore.tasks.values()).filter(t => t.status === PROCESSING_STATUS.CLAIMED || t.status === PROCESSING_STATUS.RUNNING),
        completedCount: Array.from(ctx.stateStore.tasks.values()).filter(t => t.status === PROCESSING_STATUS.COMPLETED).length,
        deadLetterCount: ctx.stateStore.deadLetters.size,
        deadLetters: Array.from(ctx.stateStore.deadLetters.values()),
        connectedAgents: connected,
        project: ctx.id,
        defaultProject: this.defaultProjectId,
        projects: this.listProjects()
      }, null, 2));
    }

    // 2. Existing /publish endpoint
    if (req.method === 'POST' && url.pathname === '/publish') {
      if (!verifyAuth()) {
        this.metrics.authFailures++;
        console.warn(`[EventBroker] Unauthorized HTTP /publish attempt from ${req.socket.remoteAddress}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid Bearer token' }));
      }

      readJsonBody().then(async (parsed) => {
        ctx = this._projectFromBody(parsed, ctx);
        try {
          // Which project(s) to re-scan: explicit project > matching mailbox path > every watched project
          const explicit = parsed.project || url.searchParams.get('project') || (parsed.message && parsed.message.project);
          let targets;
          if (explicit) {
            targets = [this.getProject(explicit)];
          } else if (parsed.message && parsed.message.mailboxPath) {
            const def = findProjectByMailboxPath(Array.from(this.projects.values()).map(c => c.def), parsed.message.mailboxPath);
            targets = def ? [this.projects.get(def.id)] : Array.from(this.projects.values());
          } else {
            targets = Array.from(this.projects.values());
          }

          const watched = targets.filter(t => t.watcher);
          if (watched.length > 0) {
            let newFound = 0;
            for (const t of watched) {
              newFound += (await t.watcher.checkNow()).length;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: true, newMessagesFound: newFound, projects: watched.map(t => t.id) }));
          }

          if (parsed.message) {
            this.publishMessage(parsed.message, explicit || targets.length === 1 ? targets[0] : (this.projects.get(this.defaultProjectId) || ctx));
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 2b. GET /api/needs-you (Owner inbox: messages/cards/stalled work waiting on owner)
    if (req.method === 'GET' && url.pathname === '/api/needs-you') {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      this.getMailboxMessages(ctx).then((messages) => {
        const pausedLoops = this.loopDetector ? this.loopDetector.getPausedPairs(ctx.id) : [];
        const allItems = this._needsYouAll(ctx, messages);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, count: allItems.length, items: allItems, pausedLoops }));
      }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 2c. POST /api/loops/resume (Resume a paused agent pair)
    if (req.method === 'POST' && url.pathname === '/api/loops/resume') {
      if (denyUnlessOwner()) return;
      readJsonBody().then(async (parsed) => {
        ctx = this._projectFromBody(parsed, ctx);
        const { resumed, heldMessages } = this.loopDetector.resumeWithHeld(ctx.id, parsed.agentA, parsed.agentB);
        if (!resumed) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, resumed: false, project: ctx.id }));
        }
        for (const heldMsg of heldMessages) {
          this.publishMessage(heldMsg, ctx);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, resumed: true, replayed: heldMessages.length, project: ctx.id }));
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 2d. POST /api/integrity/accept (Re-baseline mailbox integrity checksums and clear alerts)
    if (req.method === 'POST' && url.pathname === '/api/integrity/accept') {
      if (denyUnlessOwner()) return;
      readJsonBody().then(async (parsed) => {
        ctx = this._projectFromBody(parsed, ctx);
        this._backupProjectSafe(ctx, 'pre_integrity_accept');
        const count = this._rebaselineIntegrity(ctx);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, project: ctx.id, count }));
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 3. Existing /requeue endpoint
    if (req.method === 'POST' && url.pathname === '/requeue') {
      if (denyUnlessOwner()) return;

      readJsonBody().then(async (parsed) => {
        ctx = this._projectFromBody(parsed, ctx);
        const requeued = ctx.stateStore.requeue(parsed.messageId);
        if (requeued) {
          const t = ctx.stateStore.getTask(parsed.messageId);
          this.publishMessage({
            messageId: t.messageId,
            sender: t.sender,
            recipientRaw: t.recipient,
            _isRetry: true
          }, ctx);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, messageId: parsed.messageId, project: ctx.id }));
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Task not found in dead letters' }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 4. GET /api/snapshot (Comprehensive system snapshot for Dashboard)
    if (req.method === 'GET' && url.pathname === '/api/snapshot') {
      this.getMailboxMessages(ctx).then((messages) => {
        const connectedMap = new Map();
        for (const [, state] of this.clients.entries()) {
          if (state.authenticated && state.agentId) {
            connectedMap.set(state.agentId.toLowerCase(), state);
          }
        }

        // Aggregate agent registry with dynamic telemetry
        const agentList = this.agentRegistry.getAll().map(a => {
          const norm = a.id.toLowerCase();
          const conn = connectedMap.get(norm) || (this._remoteSeenRecently(norm) ? { remote: true, connectedAt: (this.agentTelemetry.get(norm) || {}).lastSeen } : null);
          const rawTelem = this.agentTelemetry.get(norm) || {};
          // Telemetry is global per agent: show task fields only in the project the task belongs to
          const otherProject = !!(rawTelem.currentTaskId && rawTelem.project && rawTelem.project !== ctx.id);
          const telem = otherProject
            ? { ...rawTelem, currentTaskId: null, currentTaskTitle: null, status: rawTelem.status === 'working' ? 'idle' : rawTelem.status }
            : rawTelem;

          let calculatedStatus = 'offline';
          if (!a.enabled) {
            calculatedStatus = 'disabled';
          } else if (a.paused) {
            calculatedStatus = 'paused';
          } else if (conn) {
            calculatedStatus = telem.status === 'working' ? 'working' : (telem.status === 'waiting' ? 'waiting' : (telem.status === 'degraded' ? 'degraded' : 'idle'));
          } else if (telem.status === 'degraded') {
            calculatedStatus = 'degraded';
          }

          const boardTasks = ctx.services && ctx.services.boardService ? (ctx.services.boardService.getBoard().tasks || []) : [];
          const workQueueCount = boardTasks.filter(t => {
            if (t.column !== 'in-progress' && t.column !== 'todo') return false;
            const assigneeNorm = String(normalizeAgentId(t.assignee || '') || t.assignee || '').toLowerCase();
            return assigneeNorm === norm;
          }).length;
          // read position in file positions ("pos:" key, Phase 3); an install that has not read since the upgrade shows its old value
          const posKey = MailboxDomainService.cursorKey(a.id);
          const readCursor = ctx.stateStore
            ? ((ctx.stateStore.hasReadCursor(posKey) ? ctx.stateStore.getReadCursor(posKey) : ctx.stateStore.getReadCursor(a.id)) || 0)
            : 0;

          return {
            ...a,
            connected: !!conn,
            workQueueCount,
            readCursor,
            status: calculatedStatus, // 'connected' | 'idle' | 'working' | 'waiting' | 'degraded' | 'offline' | 'disabled' | 'paused'
            lastHeartbeat: telem.lastHeartbeat || null,
            lastSeen: conn ? conn.connectedAt : telem.lastSeen,
            currentTaskId: telem.currentTaskId || null,
            currentTaskTitle: telem.currentTaskTitle || null,
            completedCount: telem.completedCount || 0,
            failedCount: telem.failedCount || 0,
            lastError: telem.lastError || null
          };
        });

        const allTasks = Array.from(ctx.stateStore.tasks.values());
        const deadLetters = Array.from(ctx.stateStore.deadLetters.values());

        const snapshot = {
          timestamp: new Date().toISOString(),
          broker: {
            status: 'UP',
            host: this.host,
            port: this.port,
            httpPort: this.httpPort,
            preferredPort: this.preferredPort,
            preferredHttpPort: this.preferredHttpPort,
            uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
            startTime: new Date(this.startTime).toISOString(),
            metrics: this.metrics,
            lastError: this.lastError
          },
          zrok: this._publicZrokStatus(),
          // the MailSocket version running here (shown at the bottom of the sidebar)
          appVersion: this._appVersion(),
          // this computer's team (Phase 5): joined, host name and AI helpers; never the keys
          // joined only with a usable file (a damaged one means the AI helpers use this computer's own board)
          team: (({ joined, host, agents, fileProblem }) => ({ joined: joined && !fileProblem, host, agents, damaged: Boolean(fileProblem) }))(this._teamStatus()),
          // this computer's person: { house, character, theme } or null (the dashboard then asks "Which house are you in?")
          profile: this._readProfile(),
          project: { id: ctx.id, name: ctx.name, isDefault: ctx.isDefault, headerFormat: ctx.def.headerFormat || 'broker' },
          defaultProject: this.defaultProjectId,
          projects: this.listProjects(),
          services: {
            brokerRunning: true,
            watcherRunning: !!ctx.watcher,
            watcherPath: ctx.watcher ? ctx.watcher.mailboxPath : null,
            watcherError: ctx.watcherError,
            stateStoreHealthy: true
          },
          mailbox: {
            path: ctx.def.mailboxPath || null,
            exists: ctx.def.mailboxPath ? fs.existsSync(ctx.def.mailboxPath) : false,
            headerFormat: ctx.def.headerFormat || 'broker',
            mutexName: ctx.def.mutexName || null,
            totalMessages: messages.length,
            messages: messages.slice(-50) // last 50 messages
          },
          agents: agentList,
          tasks: {
            all: allTasks,
            deadLetters: deadLetters,
            pendingCount: allTasks.filter(t => t.status === PROCESSING_STATUS.PENDING).length,
            runningCount: allTasks.filter(t => t.status === PROCESSING_STATUS.RUNNING || t.status === PROCESSING_STATUS.CLAIMED).length,
            completedCount: allTasks.filter(t => t.status === PROCESSING_STATUS.COMPLETED).length,
            failedCount: allTasks.filter(t => t.status === PROCESSING_STATUS.FAILED).length,
            deadLetterCount: deadLetters.length,
            stalledCount: ctx.stateStore.getStalledTasks().length,
            stalledMessages: ctx.stateStore.getStalledTasks()
          },
          needsYouCount: this._needsYouAll(ctx, messages).length,
          // code progress on cards (branch, pull request, merged); null when off or no code folder
          git: ctx.gitSignals ? ctx.gitSignals.getCached() : null,
          usage: this.domainServices ? this.domainServices.usageService.getUsageSummary() : null,
          board: ctx.services.boardService.getBoard(),
          logs: this.logger.getEvents({ limit: 100, project: ctx.id })
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snapshot));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // GET /api/progress (read-only project progress parsed from the markdown docs + AI conversation)
    if (req.method === 'GET' && url.pathname === '/api/progress') {
      try {
        const limit = Math.min(Math.max(parseInt(url.searchParams.get('messages') || '25', 10) || 25, 1), 100);
        const progress = ctx.services.progressService.getProgress({ messageLimit: limit });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(progress));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 5. GET /api/agents (List all registered agents)
    if (req.method === 'GET' && url.pathname === '/api/agents') {
      const agents = this.agentRegistry.getAll();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ agents }));
    }

    // 6. POST /api/agents (Register new AI agent)
    if (req.method === 'POST' && url.pathname === '/api/agents') {
      if (denyUnlessOwner()) return;

      readJsonBody().then((agentData) => {
        try {
          const registered = this.agentRegistry.register(agentData);
          this.logger.log({
            level: 'INFO',
            type: 'AGENT_REGISTERED',
            agentId: registered.id,
            summary: `New agent '${registered.id}' registered.`
          });
          this.broadcastDashboardEvent('AGENT_REGISTERED', { agent: registered });

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, agent: registered }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 7. PATCH /api/agents/:id (Update agent config e.g. pause, enable, role)
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/agents/')) {
      if (denyUnlessOwner()) return;

      const agentId = decodeURIComponent(url.pathname.substring('/api/agents/'.length));
      readJsonBody().then((updates) => {
        try {
          const updated = this.agentRegistry.update(agentId, updates);
          this.logger.log({
            level: 'INFO',
            type: 'AGENT_UPDATED',
            agentId: updated.id,
            summary: `Agent '${updated.id}' updated.`
          });
          this.broadcastDashboardEvent('AGENT_STATUS_CHANGE', { agentId: updated.id, updates });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, agent: updated }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 8. POST /api/agents/:id/test (Capability check / connectivity test)
    if (req.method === 'POST' && url.pathname.match(/^\/api\/agents\/([^/]+)\/test$/)) {
      if (denyUnlessOwner()) return;
      const match = url.pathname.match(/^\/api\/agents\/([^/]+)\/test$/);
      const agentId = decodeURIComponent(match[1]);
      const agentDef = this.agentRegistry.get(agentId);

      if (!agentDef) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Agent not found' }));
      }

      // Check capability based on integrationMethod
      const method = agentDef.integrationMethod;
      let checkResult = { capable: false, status: 'Configuration required', details: '' };

      if (method === 'cli') {
        const cmd = agentDef.cliCommand;
        if (!cmd) {
          checkResult = { capable: false, status: 'Configuration required', details: 'Executable path not configured' };
        } else if (fs.existsSync(cmd)) {
          checkResult = { capable: true, status: 'Verified', details: `Executable found at ${cmd}` };
        } else {
          // Check if available on system PATH
          checkResult = { capable: true, status: 'Assumed valid on system PATH', details: `Command '${cmd}' configured` };
        }
      } else if (method === 'agentapi') {
        checkResult = { capable: true, status: 'AgentAPI Configured', details: 'Language server agentapi protocol configured' };
      } else if (method === 'mcp') {
        const isOnline = this.isAgentConnected(agentId);
        const mcpScript = path.resolve(__dirname, '../mcp/McpServer.js');
        if (isOnline) {
          checkResult = { capable: true, status: 'Connected via MCP', details: `Active MCP session running for ${agentId}` };
        } else if (fs.existsSync(mcpScript)) {
          checkResult = { capable: true, status: 'MCP Ready', details: `MCP stdio server available at ${mcpScript} (--agent ${agentId})` };
        } else {
          checkResult = { capable: false, status: 'Configuration required', details: 'McpServer.js not found' };
        }
      } else {
        checkResult = { capable: false, status: 'Configuration required', details: 'Custom adapter integration required' };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ agentId, ...checkResult }));
    }

    // 9. POST /api/prompt/generate (Generate team onboarding prompt)
    if (req.method === 'POST' && url.pathname === '/api/prompt/generate') {
      if (denyUnlessOwner()) return;
      readJsonBody().then((agentConfig) => {
        const prompt = PromptGenerator.generate(agentConfig, {
          mailbox: ctx.def.mailboxPath ? {
            path: ctx.def.mailboxPath,
            mutexName: ctx.def.mutexName,
            headerFormat: ctx.def.headerFormat,
            projectId: ctx.id
          } : null
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, prompt }));
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 10. GET /api/tasks (List tasks)
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      const allTasks = Array.from(ctx.stateStore.tasks.values());
      const statusFilter = url.searchParams.get('status');
      const agentFilter = url.searchParams.get('agent');

      let filtered = allTasks;
      if (statusFilter) filtered = filtered.filter(t => t.status === statusFilter);
      if (agentFilter) filtered = filtered.filter(t => isRecipientMatch(agentFilter, t.recipient));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ project: ctx.id, tasks: filtered }));
    }

    // 11. POST /api/tasks/:id/cancel (Cancel pending task)
    if (req.method === 'POST' && url.pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/)) {
      if (denyUnlessOwner()) return;
      const match = url.pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      const taskId = decodeURIComponent(match[1]);
      const task = ctx.stateStore.getTask(taskId);

      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Task not found' }));
      }

      ctx.stateStore.updateTask(taskId, (t) => {
        t.status = 'CANCELLED';
        t.lastError = 'Cancelled by administrator via Control Center';
      });

      this.logger.log({
        level: 'WARN',
        type: 'TASK_CANCELLED',
        messageId: taskId,
        project: ctx.id,
        summary: `Task ${taskId} cancelled by administrator.`
      });
      this.broadcastDashboardEvent('TASK_LIFECYCLE', { messageId: taskId, status: 'CANCELLED', project: ctx.id, task });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, taskId, project: ctx.id }));
    }

    // 11b. GET /api/tasks/:id/history (Get task lifecycle and attempt history)
    const taskHistMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/history$/);
    if (req.method === 'GET' && taskHistMatch) {
      const taskId = decodeURIComponent(taskHistMatch[1]);
      const history = ctx.services.taskService.getTaskHistory(taskId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(history));
    }

    // 11c. GET /api/usage (AI Usage and Quota Monitoring, Section 11)
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      const summary = this.domainServices ? this.domainServices.usageService.getUsageSummary() : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(summary));
    }

    // 11d. GET /api/notify/status (Email notification configuration status)
    if (req.method === 'GET' && url.pathname === '/api/notify/status') {
      const emailStatus = this.domainServices?.emailService ? this.domainServices.emailService.getStatus() : { enabled: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(emailStatus));
    }

    // 11e. POST /api/notify/owner (Send direct notification email to the human owner)
    if (req.method === 'POST' && url.pathname === '/api/notify/owner') {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid Bearer token' }));
      }

      readJsonBody().then(async (bodyData) => {
        ctx = this._projectFromBody(bodyData, ctx);
        try {
          const { subject, message, urgency, taskReference } = bodyData;
          const senderAgent = actorName(bodyData.senderAgent, null); // an agent token always signs as that agent
          if (!subject || !message) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: "Missing required fields: 'subject', 'message'" }));
          }
          if (!this.domainServices?.emailService) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Email service not initialized' }));
          }

          // Owner mail carries no project of its own: name the project so cards of one project are not mistaken for another
          const projectTag = `[${ctx.name || ctx.id}]`;
          const taggedSubject = String(subject).startsWith(projectTag) ? subject : `${projectTag} ${subject}`;
          const result = await this.domainServices.emailService.sendOwnerEmail({
            senderAgent: senderAgent || 'Human Owner / Control Center',
            subject: taggedSubject,
            message: `Project: ${ctx.name || ctx.id} (${ctx.id})\n\n${message}`,
            urgency: urgency || 'GENERAL_UPDATE',
            taskReference: taskReference || null
          });

          this.logger.log({
            level: result.status === 'error' ? 'ERROR' : 'INFO',
            type: 'OWNER_EMAIL_DISPATCHED',
            agentId: senderAgent || 'Operator',
            summary: `Owner email dispatched: '${subject}' (${result.status})`
          });

          res.writeHead(result.status === 'error' ? 500 : 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 12. GET /api/mailbox (Get messages parsed from TEAM_MAILBOX.md)
    if (req.method === 'GET' && url.pathname === '/api/mailbox/search') {
      ctx.services.mailboxService.searchMessages({
        query: url.searchParams.get('query') || '',
        from: url.searchParams.get('from') || null,
        to: url.searchParams.get('to') || null,
        status: url.searchParams.get('status') || null,
        limit: url.searchParams.get('limit') || 25
      }).then(messages => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, count: messages.length, messages }));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    const mailboxThreadMatch = url.pathname.match(/^\/api\/mailbox\/thread\/([^/]+)$/);
    if (req.method === 'GET' && mailboxThreadMatch) {
      const msgId = decodeURIComponent(mailboxThreadMatch[1]);
      ctx.services.mailboxService.getThread(msgId).then(messages => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, messageId: msgId, count: messages.length, messages }));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mailbox/unread') {
      const agent = url.searchParams.get('agent');
      if (!agent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: "Missing required query parameter: 'agent'" }));
      }
      if (!this._isValidUnreadAgent(agent)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Unknown agent '${agent}'` }));
      }
      const limit = url.searchParams.get('limit') || 50;
      ctx.services.mailboxService.getUnreadSince(agent, { markRead: false, limit }).then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, ...result }));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/mailbox/unread/mark') {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      readJsonBody().then(async (parsed) => {
        ctx = this._projectFromBody(parsed, ctx);
        // An agent token can only move its OWN read position (it cannot mark another agent's messages as read)
        const agent = actorName(parsed && parsed.agent, null);
        if (!agent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: "Missing required field: 'agent'" }));
        }
        if (!this._isValidUnreadAgent(agent)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Unknown agent '${agent}'` }));
        }
        const upTo = Number(parsed.upToPosition || 0);
        const posKey = MailboxDomainService.cursorKey(agent);
        const current = ctx.stateStore.getReadCursor(posKey) || 0;
        if (Number.isFinite(upTo) && upTo > current) {
          ctx.stateStore.setReadCursor(posKey, upTo);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ project: ctx.id, agent, readCursor: ctx.stateStore.getReadCursor(posKey) || 0 }));
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/mailbox/by-card/')) {
      const cardId = decodeURIComponent(url.pathname.slice('/api/mailbox/by-card/'.length)).toUpperCase();
      this.getMailboxMessages(ctx).then(messages => {
        const linked = messages.filter(m => m.references && Array.isArray(m.references.cardIds) && m.references.cardIds.map(c => c.toUpperCase()).includes(cardId));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, cardId, total: linked.length, messages: linked }));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mailbox') {
      this.getMailboxMessages(ctx).then(messages => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: ctx.id, total: messages.length, messages }));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 12b. GET /api/mailbox/:id (Get single message by ID)
    const mailboxMsgMatch = url.pathname.match(/^\/api\/mailbox\/([^/]+)$/);
    if (req.method === 'GET' && mailboxMsgMatch) {
      const msgId = decodeURIComponent(mailboxMsgMatch[1]);
      if (this.domainServices) {
        ctx.services.mailboxService.getMessageById(msgId).then(msg => {
          if (!msg) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Message '${msgId}' not found` }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(msg));
        }).catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Domain services not initialized' }));
      }
      return;
    }

    // 13. POST /api/mailbox/post (Post new message to TEAM_MAILBOX.md under mutex)
    if (req.method === 'POST' && url.pathname === '/api/mailbox/post') {
      const identity = resolveHttpIdentity();
      if (!identity.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      readJsonBody().then(async (bodyData) => {
        ctx = this._projectFromBody(bodyData, ctx);
        const { as, to, body } = bodyData;
        if (!as || !to || !body) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: "Missing required fields: 'as', 'to', 'body'" }));
        }
        let postAs = as;
        if (!identity.isShared && identity.agent) {
          const asNorm = String(normalizeAgentId(as) || as).toLowerCase();
          const ownInstance = identity.instance && asNorm === identity.instance.toLowerCase();
          if (asNorm !== identity.agent && !ownInstance) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Forbidden: token for '${identity.instance || identity.agent}' cannot post as '${as}'` }));
          }
          // a computer key always posts under its own name ("Claude-Officelaptop")
          if (identity.instance) postAs = identity.instance;
        }

        try {
          const result = await ctx.services.mailboxService.postMessage({ as: postAs, to, body });
          this.logger.log({
            level: 'INFO',
            type: 'MAILBOX_POST',
            agentId: postAs,
            messageId: result.messageId,
            project: ctx.id,
            summary: `Message posted as ${postAs} to ${to}`
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 14. GET /api/logs (Query activity logs, JSON or CSV)
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const format = url.searchParams.get('format') || 'json';
      const filters = {
        agentId: url.searchParams.get('agent'),
        type: url.searchParams.get('type'),
        level: url.searchParams.get('level'),
        messageId: url.searchParams.get('messageId'),
        project: url.searchParams.get('project') || ctx.id,
        limit: url.searchParams.get('limit') || 200
      };
      if (String(filters.project).toLowerCase() === 'all') filters.project = undefined;

      if (format.toLowerCase() === 'csv') {
        const csv = this.logger.exportCSV(filters);
        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="activity_log.csv"'
        });
        return res.end(csv);
      }

      const logs = this.logger.getEvents(filters);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ logs }));
    }

    // 15. POST /api/service/control (Safe allowlisted service management)
    if (req.method === 'POST' && url.pathname === '/api/service/control') {
      if (denyUnlessOwner()) return;

      readJsonBody().then(async ({ action, target }) => {
        try {
          const result = await this.serviceController.execute(action, target || 'all');
          this.logger.log({
            level: 'INFO',
            type: 'SERVICE_CONTROL',
            summary: `Executed service action '${action}' on '${target || 'all'}'.`
          });
          this.broadcastDashboardEvent('SERVICE_ACTION', { action, target, result });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, result }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16. GET /api/board (Full board snapshot)
    if (req.method === 'GET' && url.pathname === '/api/board') {
      const board = ctx.services.boardService.getBoard();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(board));
    }

    // 16a. GET /api/board/metrics (Flow metrics: cycle time, WIP, stuck cards)
    if (req.method === 'GET' && url.pathname === '/api/board/metrics') {
      const board = ctx.services.boardService.getBoard();
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      const stuckDaysParam = Number(url.searchParams.get('stuckDays'));
      const stuckDays = Number.isFinite(stuckDaysParam) && stuckDaysParam > 0 ? stuckDaysParam : 3;
      const metrics = computeFlowMetrics(board.tasks || [], { includeArchived, stuckDays });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ project: ctx.id, ...metrics }));
    }

    // 16b. GET /api/board/tasks (Filtered task list)
    if (req.method === 'GET' && url.pathname === '/api/board/tasks') {
      const filters = {
        column: url.searchParams.get('column') || undefined,
        assignee: url.searchParams.get('assignee') || undefined,
        priority: url.searchParams.get('priority') || undefined
      };
      const tasks = ctx.services.boardService.getTasks(filters);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tasks }));
    }

    // 16c. POST /api/board/tasks (Create new board task)
    if (req.method === 'POST' && url.pathname === '/api/board/tasks') {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        try {
          const task = ctx.services.boardService.createTask({ ...body, createdBy: actorName(body.createdBy, 'Dashboard') });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, task }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16d. POST /api/board/tasks/bulk (Create multiple tasks at once)
    if (req.method === 'POST' && url.pathname === '/api/board/tasks/bulk') {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        try {
          const tasks = ctx.services.boardService.createBulk(
            body.tasks || [],
            actorName(body.createdBy, 'Lead')
          );
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, created: tasks.length, tasks }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16e. PATCH /api/board/tasks/:id (Update task fields)
    const boardTaskPatchMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)$/);
    if (req.method === 'PATCH' && boardTaskPatchMatch) {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      const taskId = decodeURIComponent(boardTaskPatchMatch[1]);
      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        try {
          const task = ctx.services.boardService.updateTask(taskId, body, actorName(body.updatedBy, 'Dashboard'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, task }));
        } catch (err) {
          res.writeHead(err.message.includes('not found') ? 404 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16f. POST /api/board/tasks/:id/move (Move task to another column)
    const boardTaskMoveMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)\/move$/);
    if (req.method === 'POST' && boardTaskMoveMatch) {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      const taskId = decodeURIComponent(boardTaskMoveMatch[1]);
      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        try {
          const task = ctx.services.boardService.moveTask(taskId, body.column, actorName(body.movedBy, 'Dashboard'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, task }));
        } catch (err) {
          res.writeHead(err.message.includes('not found') ? 404 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16g. POST /api/board/tasks/:id/comment (Add comment to a task)
    const boardCommentMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)\/comment$/);
    if (req.method === 'POST' && boardCommentMatch) {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }

      const taskId = decodeURIComponent(boardCommentMatch[1]);
      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        try {
          const comment = ctx.services.boardService.addComment(taskId, body.text, actorName(body.author, 'Dashboard'));
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, comment }));
        } catch (err) {
          res.writeHead(err.message.includes('not found') ? 404 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16g2. POST /api/board/tasks/:id/link { branch?, prUrl? } and /evidence { kind, text, url? } (Phase 4: code progress)
    const boardCodeMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)\/(link|evidence)$/);
    if (req.method === 'POST' && boardCodeMatch) {
      if (!verifyAuth()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      const taskId = decodeURIComponent(boardCodeMatch[1]);
      readJsonBody().then((body) => {
        ctx = this._projectFromBody(body, ctx);
        const by = actorName(body && body.by, 'Dashboard');
        const board = ctx.services.boardService;
        try {
          if (boardCodeMatch[2] === 'evidence') {
            const task = board.addEvidence(taskId, { kind: body.kind, text: body.text, url: body.url }, by);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: true, task }));
          }
          let out = null;
          const prHosts = (this.gitConfig && this.gitConfig.prHosts) || undefined;
          // check the pull request link first, so a bad link never leaves the branch half-saved
          if (body && Object.prototype.hasOwnProperty.call(body, 'prUrl')) require('../domain/GitLinks').normalizePrUrl(body.prUrl, prHosts);
          if (body && Object.prototype.hasOwnProperty.call(body, 'branch')) out = board.linkBranch(taskId, body.branch, by);
          if (body && Object.prototype.hasOwnProperty.call(body, 'prUrl')) {
            const task = board.linkPr(taskId, body.prUrl, by, prHosts);
            out = { task: (task && task.task) || task, hint: out && out.hint };
          }
          if (!out) throw new Error("Send 'branch' or 'prUrl'.");
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, task: out.task || out, hint: out.hint || null }));
        } catch (err) {
          res.writeHead(err.message.includes('not found') ? 404 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(err => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 16h. DELETE /api/board/tasks/:id (Delete a board task)
    const boardDeleteMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)$/);
    if (req.method === 'DELETE' && boardDeleteMatch) {
      if (denyUnlessOwner()) return;

      const taskId = decodeURIComponent(boardDeleteMatch[1]);
      try {
        const removed = ctx.services.boardService.deleteTask(taskId, 'Dashboard');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, task: removed }));
      } catch (err) {
        res.writeHead(err.message.includes('not found') ? 404 : 400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 17. Fallback: Serve static UI files from client/dist (SPA)
    if (req.method === 'GET') {
      return this.serveStaticFile(req, res, url.pathname);
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }

  /**
   * Graceful stop
   */
  _handleIntegrityScan(ctx, messages) {
    if (!ctx || !ctx.stateStore || !Array.isArray(messages)) return;
    const baseline = ctx.stateStore.getMailboxChecksums();
    if (!baseline) {
      const initial = new Map();
      for (const m of messages) {
        if (m && m.id && !initial.has(m.id)) {
          initial.set(m.id, computeMessageChecksum(m));
        }
      }
      ctx.stateStore.setMailboxChecksums(initial);
      return;
    }

    const { edited, removed, appended } = detectIntegrityViolations(baseline, messages);
    if (appended.length > 0) {
      for (const a of appended) {
        baseline.set(a.messageId, a.hash);
      }
      ctx.stateStore.setMailboxChecksums(baseline);
    }

    for (const e of edited) {
      const key = `edited:${e.messageId}:${e.newHash}`;
      const added = ctx.stateStore.addIntegrityAlert(key, {
        kind: 'mailbox_edited',
        messageId: e.messageId,
        ids: [e.messageId],
        project: ctx.id,
        oldHash: e.oldHash,
        newHash: e.newHash,
        detectedAt: new Date().toISOString(),
        summary: `Message ${e.messageId} was edited in the mailbox (checksum changed).`
      });
      if (added) {
        this.logger.log({
          level: 'WARN',
          type: 'MESSAGE_EDITED',
          project: ctx.id,
          messageId: e.messageId,
          details: { oldHash: e.oldHash, newHash: e.newHash },
          summary: `Message ${e.messageId} was edited in the mailbox`
        });
      }
    }

    for (const r of removed) {
      const key = `removed:${r.messageId}`;
      const added = ctx.stateStore.addIntegrityAlert(key, {
        kind: 'mailbox_removed',
        messageId: r.messageId,
        ids: [r.messageId],
        project: ctx.id,
        oldHash: r.oldHash,
        detectedAt: new Date().toISOString(),
        summary: `Message ${r.messageId} was removed from the mailbox.`
      });
      if (added) {
        this.logger.log({
          level: 'WARN',
          type: 'MESSAGE_REMOVED',
          project: ctx.id,
          messageId: r.messageId,
          details: { oldHash: r.oldHash },
          summary: `Message ${r.messageId} was removed from the mailbox`
        });
      }
    }
  }

  _rebaselineIntegrity(ctx) {
    if (!ctx || !ctx.stateStore) return 0;
    const mailboxPath = (ctx.def && ctx.def.mailboxPath) || (ctx.watcher && ctx.watcher.mailboxPath);
    const baseline = new Map();
    if (mailboxPath && fs.existsSync(mailboxPath)) {
      const text = fs.readFileSync(mailboxPath, 'utf8');
      const messages = parseMailboxMessages(text, { format: (ctx.def && ctx.def.headerFormat) || 'bracket' });
      for (const m of messages) {
        if (m && m.id && !baseline.has(m.id)) {
          baseline.set(m.id, computeMessageChecksum(m));
        }
      }
    }
    ctx.stateStore.setMailboxChecksums(baseline);
    ctx.stateStore.clearIntegrityAlerts();
    return baseline.size;
  }

  _backupProjectSafe(ctx, reason = 'scheduled') {
    if (!ctx || !ctx.def) return null;
    try {
      const rootDir = this.rootDir || require('../config/Paths').home();
      const keep = this.backupConfig.keep || 14;
      const result = backupProject(ctx.def, { rootDir, keep });
      this.logger.log({
        level: 'INFO',
        type: 'BACKUP_CREATED',
        project: ctx.id,
        details: { reason, timestamp: result.timestamp, files: result.files },
        summary: `Backup created for '${ctx.id}' (${reason}): ${result.files.length} file(s)`
      });
      return result;
    } catch (err) {
      this.logger.log({
        level: 'ERROR',
        type: 'BACKUP_FAILED',
        project: ctx.id,
        details: { reason, error: err.message },
        summary: `Backup failed for '${ctx.id}' (${reason}): ${err.message}`
      });
      return null;
    }
  }

  _isValidUnreadAgent(agent) {
    const norm = String(agentTypeOf(agent) || agent || '').trim().toLowerCase();
    return ['claude', 'codex', 'antigravity', 'owner', 'h', 'dashboard'].includes(norm);
  }

  _tokensEqual(a, b) {
    if (!a || !b) return false;
    const crypto = require('crypto');
    const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
    const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  runScheduledBackups() {
    for (const ctx of this.projects.values()) {
      this._backupProjectSafe(ctx, 'scheduled');
    }
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.stalledTimer) {
      clearInterval(this.stalledTimer);
      this.stalledTimer = null;
    }
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    if (this.gitTimer) { clearInterval(this.gitTimer); this.gitTimer = null; }
    if (this.gitFirstRun) { clearTimeout(this.gitFirstRun); this.gitFirstRun = null; }
    for (const ctx of this.projects.values()) {
      if (ctx.gitSignals) { try { ctx.gitSignals.stop(); } catch (_) { /* nothing running */ } }
    }
    if (this.appSweepTimer) {
      clearInterval(this.appSweepTimer);
      this.appSweepTimer = null;
    }
    if (this.headlessResponder) this.headlessResponder.detach();

    for (const ctx of this.projects.values()) {
      if (ctx.watcher) ctx.watcher.stop();
    }

    for (const [ws] of this.clients.entries()) {
      try { ws.close(); } catch (_) {}
    }
    this.clients.clear();

    await new Promise(resolve => {
      if (this.wss) {
        this.wss.close(resolve);
      } else {
        resolve();
      }
    });

    await new Promise(resolve => {
      if (this.httpServer) {
        this.httpServer.close(resolve);
      } else {
        resolve();
      }
    });

    if (this.zrokManager) {
      try { await this.zrokManager.stop(); } catch (_) {}
    }

    // StateStore persists every change itself under a file lock; nothing to flush here
    this.agentRegistry.save();
    console.log('[EventBroker] Broker stopped cleanly');
  }
}

module.exports = EventBroker;
