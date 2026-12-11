#!/usr/bin/env node
/**
 * app-watch.js
 * Wakes an AI chat session the moment an application sends a request over the MailSocket socket.
 *
 *   npm run app-watch -- --agent Claude
 *
 * It connects to the broker as the agent (with the agent's own token), and prints exactly ONE line on
 * stdout for every app request that needs an answer:
 *
 *   APP-REQUEST <requestId> <app> <requestType> <first 120 characters of the payload>
 *
 * Run it under Claude Code's Monitor tool (each stdout line becomes a notification that wakes the
 * session, measured at about 60 ms after the app sends; the Monitor lasts at most 30 minutes, so re-arm it).
 * Everything else (status, errors, reconnects) goes to stderr, never stdout. When the line arrives the
 * agent calls get_app_requests, claim_app_request and reply_app_request (MCP tools).
 *
 * Token order: --token, MAILBOX_TOKEN_<AGENT>, config/.env MAILBOX_TOKEN_<AGENT>, MAILBOX_AUTH_TOKEN.
 * Requests that were already queued when it (re)connects are printed once too, so a restart loses nothing.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readEnvFile() {
  const out = {};
  try {
    for (const line of fs.readFileSync(require('../src/config/Paths').envPath(), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].trim();
    }
  } catch (_) { /* no .env */ }
  return out;
}

const agent = arg('agent', process.env.MCP_AGENT_ID || 'Claude');
const envFile = readEnvFile();
const tokenKey = `MAILBOX_TOKEN_${agent.toUpperCase()}`;
const token = arg('token') || process.env[tokenKey] || envFile[tokenKey] || process.env.MAILBOX_AUTH_TOKEN || envFile.MAILBOX_AUTH_TOKEN || '';
let cfgBroker = {};
try { cfgBroker = require(path.join(ROOT, 'src', 'config', 'ConfigLoader')).loadMergedConfig().broker || {}; } catch (_) { /* defaults */ }
const host = arg('host', cfgBroker.host || '127.0.0.1');
// The broker moves off busy ports: ask the live broker's runtime file (Ports.js) before every connection.
// A port given by --ws-port / --http-port, the environment or config/.env is pinned and wins.
const Ports = require(path.join(ROOT, 'src', 'config', 'Ports'));
let wsPort = 0;
let httpPort = 0;
function refreshPorts() {
  const r = Ports.resolvePorts({
    wsPort: arg('ws-port', null), httpPort: arg('http-port', null), config: cfgBroker,
    env: { MAILBOX_WS_PORT: process.env.MAILBOX_WS_PORT || Ports.filePort(envFile.MAILBOX_WS_PORT), MAILBOX_HTTP_PORT: process.env.MAILBOX_HTTP_PORT || Ports.filePort(envFile.MAILBOX_HTTP_PORT) }
  });
  wsPort = r.wsPort;
  httpPort = r.httpPort;
}
refreshPorts();

const log = (text) => process.stderr.write(`[app-watch ${agent}] ${text}\n`);
const seen = new Set();
let backoff = 1000;

function oneLine(text, max = 120) {
  const t = String(text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

function emit(requestId, app, requestType, preview) {
  if (seen.has(`${app}:${requestId}`)) return;
  seen.add(`${app}:${requestId}`);
  process.stdout.write(`APP-REQUEST ${requestId} ${app} ${requestType || 'chat'} ${oneLine(preview)}\n`);
}

/** Prints requests that were already waiting (a restart of this watcher or of the broker). */
function catchUp() {
  const req = http.request({ host, port: httpPort, path: '/api/app-requests?state=queued', method: 'GET', headers: { Authorization: `Bearer ${token}` }, timeout: 5000 }, (res) => {
    let s = '';
    res.on('data', c => { s += c; });
    res.on('end', () => {
      try {
        const list = (JSON.parse(s).requests) || [];
        for (const r of list) emit(r.requestId, r.app, r.type, typeof r.payload === 'string' ? r.payload : JSON.stringify(r.payload));
      } catch (_) { /* not available yet */ }
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end();
}

function connect() {
  refreshPorts();
  const ws = new WebSocket(`ws://${host}:${wsPort}`);
  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'AUTH_REQUEST', agentId: agent, token, responder: true, instanceId: `app-watch-${process.pid}` }));
  });
  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw.toString()); } catch (_) { return; }
    if (d.type === 'AUTH_RESPONSE') {
      if (d.success) { backoff = 1000; log('connected, waiting for app requests'); catchUp(); }
      else { log('authentication failed: check the token for this agent'); process.exit(2); }
    } else if (d.type === 'APP_REQUEST_NOTIFY') {
      emit(d.requestId, d.app, d.requestType, d.preview);
    } else if (d.type === 'PING') {
      ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
    }
  });
  ws.on('close', () => {
    log(`connection closed, retrying in ${Math.round(backoff / 1000)}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 15000);
  });
  ws.on('error', (err) => log(`socket error: ${err.message}`));
}

if (!token) {
  log(`no token found: set ${tokenKey} (or MAILBOX_AUTH_TOKEN) in config/.env, or run npm run setup`);
  process.exit(2);
}
connect();
