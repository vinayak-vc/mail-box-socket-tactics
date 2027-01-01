/**
 * RemoteMcpServer.js
 * The MailSocket tool server for an agent on ANOTHER computer ("join" mode).
 *
 * It speaks the same MCP stdio protocol and lists the same tools as McpServer, but it keeps no project data of its own:
 * every tool call is sent to the host computer's broker (POST /api/v1/mcp/call), which runs it on the one shared copy of
 * the project. Nothing is written on this computer, so two computers can never disagree about the board or the mailbox.
 *
 * Where the host is (first match wins):
 *   1. --remote <url>            command-line argument
 *   2. MAILBOX_REMOTE_URL        environment variable
 *   3. <MailSocket home>/config/remote.json   { "url": "...", "token": "...", "agent": "Claude" }
 *      (written by the app when this computer joins a host, so agent configs never need to change)
 *
 * The key (token) for this agent: MAILBOX_TOKEN_<AGENT> env > remote.json "tokens"[agent] or "token" > MAILBOX_AUTH_TOKEN.
 * Exception: a computer key ("msk_...", made with "Add a computer" on the host) in remote.json wins over the environment
 * when the host address also comes from remote.json, so a stale environment key cannot hide this computer's identity.
 * Tokens are never printed.
 */

const readline = require('readline');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

/** Is this host on a link that is already private (this computer, or the Tailscale network)? Then plain http is fine. */
function isPrivateLink(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || /^127\./.test(h)) return true;
  if (h.endsWith('.ts.net')) return true; // Tailscale MagicDNS name: traffic is encrypted by Tailscale
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(h); // Tailscale addresses are 100.64.0.0/10
  return Boolean(m && Number(m[1]) >= 64 && Number(m[1]) <= 127);
}

function readRemoteFile(home) {
  try {
    const p = path.join(home, 'config', 'remote.json');
    if (!fs.existsSync(p)) return null;
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    return json && typeof json === 'object' ? json : null;
  } catch (err) {
    process.stderr.write(`[MailSocket] Ignoring config/remote.json: ${err.message}\n`);
    return null;
  }
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
}

/**
 * Checks a host address. Returns { url } (origin + path, no trailing slash) or { error } with a plain-language message.
 * Plain http:// is only allowed on a private link (this computer or Tailscale), or with MAILBOX_REMOTE_ALLOW_HTTP=1.
 */
function checkRemoteUrl(rawUrl, env = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch (_) {
    return { error: `The host address "${rawUrl}" is not a web address. It should look like https://host-computer.your-tailnet.ts.net` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: `The host address must start with https:// (got "${parsed.protocol}").` };
  }
  // The key travels with every call: never send it in the clear over a network that is not already private
  if (parsed.protocol === 'http:' && !isPrivateLink(parsed.hostname) && (env || {}).MAILBOX_REMOTE_ALLOW_HTTP !== '1') {
    return { error: `The host address uses plain http:// on an open network, which would expose this computer's key. Use the https:// address of the host (for example from "tailscale serve").` };
  }
  return { url: parsed.origin + parsed.pathname.replace(/\/+$/, '') };
}

/**
 * Works out whether this process should run in join mode. Returns null for normal (local) mode, otherwise
 * { url, agent, token, project, error? }. `error` is a plain-language problem with the settings (shown on every call).
 */
function resolveRemoteConfig({ argv = process.argv.slice(2), env = process.env, home } = {}) {
  const file = home ? readRemoteFile(home) : null;
  const argUrl = argValue(argv, '--remote') || env.MAILBOX_REMOTE_URL || '';
  const rawUrl = argUrl || (file && file.url) || '';
  if (!String(rawUrl).trim()) return null;

  const agent = argValue(argv, '--agent') || env.MCP_AGENT_ID || (file && file.agent) || 'Claude';
  const envKey = `MAILBOX_TOKEN_${String(agent).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const tokens = file && file.tokens && typeof file.tokens === 'object' ? file.tokens : {};
  // keys are listed by agent type; match "claude" to "Claude" too
  const tokenKey = Object.keys(tokens).find(k => k.toLowerCase() === String(agent).toLowerCase());
  const fileToken = file && ((tokenKey && tokens[tokenKey]) || file.token);
  const computerKey = !argUrl && typeof fileToken === 'string' && fileToken.startsWith('msk_') ? fileToken : null;
  const token = computerKey || env[envKey] || fileToken || env.MAILBOX_AUTH_TOKEN || '';
  const projectUuids = file && file.projectUuids && typeof file.projectUuids === 'object' ? { ...file.projectUuids } : {};
  const cfg = { url: '', agent, token: String(token || ''), project: env.MAILBOX_PROJECT || null, projectUuids };

  const checked = checkRemoteUrl(rawUrl, env);
  if (checked.error) return { ...cfg, error: checked.error };
  cfg.url = checked.url;
  if (!cfg.token) {
    cfg.error = `This computer has no key for ${agent}. Join the host again from the MailSocket app, or set ${envKey}.`;
  }
  return cfg;
}

/** Small HTTP client for the host's /api/v1 endpoints, with retries that reuse the request id (the host never runs a call twice) */
class RemoteToolClient {
  constructor({ url, token, agent, retryDelaysMs = [1000, 2000, 4000], requestTimeoutMs = 20000 } = {}) {
    this.url = url;
    this.token = token;
    this.agent = agent;
    this.retryDelaysMs = retryDelaysMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.hostLabel = (() => { try { return new URL(url).host; } catch (_) { return String(url); } })();
  }

  _request(method, apiPath, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const target = new URL(this.url + apiPath);
      const lib = target.protocol === 'https:' ? https : http;
      const data = body === undefined ? '' : JSON.stringify(body);
      const req = lib.request(target, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          Authorization: `Bearer ${this.token}`
        },
        timeout: timeoutMs || this.requestTimeoutMs
      }, (res) => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { s += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(s); } catch (_) { /* not JSON (a proxy page, for example) */ }
          resolve({ status: res.statusCode, json });
        });
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.end(data);
    });
  }

  _offlineError(detail) {
    const err = new Error(`MailSocket can't reach the host computer (${this.hostLabel}). Check that the host computer is on, MailSocket is running there, and this computer is on the same Tailscale network. Nothing was changed. (${detail})`);
    err.code = 'HOST_OFFLINE';
    return err;
  }

  _httpError(status, json) {
    const msg = json && json.error && json.error.message;
    if (status === 401) {
      const err = new Error(`The host computer did not accept this computer's key for ${this.agent}. Ask the person who runs the host for a new join key.${msg ? ` (${msg})` : ''}`);
      err.code = 'HOST_REFUSED';
      return err;
    }
    if (status === 404 && json) {
      // a MailSocket answered, but it does not know this route
      const err = new Error(`The host computer (${this.hostLabel}) runs an older MailSocket that cannot serve other computers yet. Update MailSocket on the host.`);
      err.code = 'HOST_TOO_OLD';
      return err;
    }
    if (status === 404) {
      // not a MailSocket answer (e.g. zrok's "not found" page): nothing is shared at this address
      const err = new Error(`Nothing answers at ${this.hostLabel}: the address is wrong, or remote access is off on the host. Ask the host owner for the address shown in AI Agents > Use AI helpers on other computers.`);
      err.code = 'HOST_NOT_FOUND';
      return err;
    }
    const err = new Error(msg || `The host computer answered with an error (HTTP ${status}).`);
    err.code = (json && json.error && json.error.code) || 'HOST_ERROR';
    return err;
  }

  /** Sends one request; retries network failures and "host busy/restarting" answers, never a real answer */
  async _withRetry(fn) {
    let lastDetail = '';
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryDelaysMs[attempt - 1]));
      let res;
      try {
        res = await fn();
      } catch (err) {
        lastDetail = err.code || err.message;
        continue; // could not talk to the host at all: try again
      }
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        lastDetail = `HTTP ${res.status}`; // a proxy (tailscale serve) answered but MailSocket behind it did not
        continue;
      }
      return res;
    }
    throw this._offlineError(lastDetail || 'no answer');
  }

  async hello() {
    const res = await this._withRetry(() => this._request('GET', `/api/v1/hello?agent=${encodeURIComponent(this.agent)}`));
    if (res.status !== 200 || !res.json || !res.json.ok) throw this._httpError(res.status, res.json);
    return res.json;
  }

  /** Runs one tool on the host. The same request id is used for every retry, so a call the host already ran is not repeated. */
  async call(tool, args, { timeoutMs } = {}) {
    const body = { tool, args: args || {}, agent: this.agent, requestId: crypto.randomUUID() };
    const res = await this._withRetry(() => this._request('POST', '/api/v1/mcp/call', body, timeoutMs));
    if (res.status !== 200 || !res.json) throw this._httpError(res.status, res.json);
    if (!res.json.ok) throw new Error((res.json.error && res.json.error.message) || 'The tool failed on the host computer.');
    return res.json.result;
  }
}

class RemoteMcpServer {
  constructor(config, options = {}) {
    // Borrowed from McpServer, which has no local state in these methods
    const McpServer = require('./McpServer');
    this._McpServer = McpServer;
    this.config = config;
    this.remote = true;
    this.canonicalAgent = { id: config.agent, displayName: config.agent, partyCode: String(config.agent).charAt(0).toUpperCase() };
    this.client = config.error ? null : new RemoteToolClient({
      url: config.url, token: config.token, agent: config.agent,
      retryDelaysMs: options.retryDelaysMs, requestTimeoutMs: options.requestTimeoutMs
    });
    this.keepAliveMs = options.keepAliveMs || 60000;
    this._keepAlive = null;
    this._online = null; // unknown until the first answer
    this._projectUuids = { ...(config.projectUuids || {}) }; // project id -> uuid this computer joined (from remote.json)
    this._mismatched = new Map(); // project id -> its name, for projects the host replaced with a copy
    this._defaultProject = null;
  }

  /** Compares the host's project ids with the ones this computer joined (a copy or re-created project gets a new id) */
  _checkProjects(hello) {
    this._defaultProject = hello.defaultProject || null;
    this._mismatched.clear();
    for (const p of hello.projects || []) {
      const joined = this._projectUuids[p.id];
      if (joined && p.uuid && joined !== p.uuid) this._mismatched.set(p.id, p.name || p.id);
    }
  }

  _setOnline(online, detail) {
    if (this._online === online) return;
    this._online = online;
    process.stderr.write(online
      ? `[MailSocket] Connected to the host computer as ${this.canonicalAgent.id}.\n`
      : `[MailSocket] The host computer is not reachable right now: ${detail}\n`);
  }

  /** Asks the host who we are; also keeps this agent shown as online on the host's dashboard */
  async probe() {
    if (!this.client) return { ok: false, error: this.config.error };
    try {
      const hello = await this.client.hello();
      // the host decides who this is: the computer's own name ("Claude-Officelaptop") when it joined with a computer key
      const me = hello.instance || hello.agent;
      if (me) this.canonicalAgent = { ...this.canonicalAgent, id: me, displayName: me };
      this._checkProjects(hello);
      this._setOnline(true);
      return hello;
    } catch (err) {
      this._setOnline(false, err.message);
      return { ok: false, error: err.message };
    }
  }

  getTools() { return this._McpServer.prototype.getTools.call(this); }
  getResources() { return this._McpServer.prototype.getResources.call(this); }
  readResource(uri) { return this._McpServer.prototype.readResource.call(this, uri); }
  getPrompts() { return this._McpServer.prototype.getPrompts.call(this); }

  getPrompt(name) {
    if (name !== 'team_onboarding') throw new Error(`Prompt not found: ${name}`);
    const text = require('../broker/PromptGenerator').generate(this.canonicalAgent);
    return { description: `Team Onboarding for ${this.canonicalAgent.displayName}`, messages: [{ role: 'user', content: { type: 'text', text } }] };
  }

  async executeTool(name, args = {}) {
    if (!this.client) throw new Error(this.config.error);
    const callArgs = { ...(args || {}) };
    // A pinned project on this computer (MAILBOX_PROJECT) is the default here too, like in local mode
    if (!callArgs.project && this.config.project) callArgs.project = this.config.project;
    // Never work on a copy of the project this computer joined (checked every minute against the host)
    const target = String(callArgs.project || this._defaultProject || '').toLowerCase();
    if (target && this._mismatched.has(target)) {
      throw new Error(`The project "${this._mismatched.get(target)}" on the host is not the one this computer joined (it was copied or re-created). Ask the owner for a new invite from the MailSocket app.`);
    }

    try {
      if (name !== 'wait_for_message') {
        const result = await this.client.call(name, callArgs);
        this._setOnline(true);
        return result;
      }
      // The host answers a wait within 25 seconds; keep asking until the time the agent asked for has passed
      const wanted = Math.min(Math.max(1, Number(callArgs.timeoutSeconds) || 30), 120);
      const deadline = Date.now() + wanted * 1000;
      let resumeFrom;
      for (;;) {
        const left = Math.ceil((deadline - Date.now()) / 1000);
        const piece = { ...callArgs, timeoutSeconds: Math.max(1, Math.min(left, 25)) };
        if (resumeFrom) piece.resumeFrom = resumeFrom; // continue where the last piece stopped (no gap between pieces)
        const result = await this.client.call(name, piece, { timeoutMs: 40000 });
        this._setOnline(true);
        if (!result || result.timeout !== true || Date.now() >= deadline - 1000) {
          if (result && result.timeout === true) {
            result.waitedSeconds = wanted;
            result.note = `No new messages for ${this.canonicalAgent.id} within ${wanted} seconds.`;
          }
          return result;
        }
        resumeFrom = result.resumeFrom;
      }
    } catch (err) {
      if (err.code === 'HOST_OFFLINE') this._setOnline(false, err.message);
      throw err;
    }
  }

  async handleRequest(request) {
    if (request && request.method === 'initialize') {
      const res = await this._McpServer.prototype.handleRequest.call(this, request);
      if (res && res.result && res.result.serverInfo) res.result.serverInfo.remote = true;
      return res;
    }
    return this._McpServer.prototype.handleRequest.call(this, request);
  }

  close() {
    if (this._keepAlive) clearInterval(this._keepAlive);
    this._keepAlive = null;
  }

  startStdio() {
    if (this.config.error) process.stderr.write(`[MailSocket] ${this.config.error}\n`);
    this.probe();
    if (this.client) {
      this._keepAlive = setInterval(() => { this.probe(); }, this.keepAliveMs);
      this._keepAlive.unref();
    }

    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req;
      try {
        req = JSON.parse(trimmed);
      } catch (err) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } }) + '\n');
        return;
      }
      let res;
      try {
        res = await this.handleRequest(req);
      } catch (err) {
        res = req && req.id !== undefined ? { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } } : null;
      }
      if (res) process.stdout.write(JSON.stringify(res) + '\n');
    });
    rl.on('close', () => { this.close(); process.exit(0); });

    const cleanup = () => { this.close(); process.exit(0); };
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
  }
}

module.exports = { RemoteMcpServer, RemoteToolClient, resolveRemoteConfig, checkRemoteUrl, isPrivateLink };
