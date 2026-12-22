/**
 * MailboxWriter.js
 * Plain-Node replacement for scripts/MailboxPostSocket.ps1 (works on Windows, macOS, Linux; no PowerShell).
 *
 * Appends ONE message to a mailbox file under a cross-process file lock (`<mailbox>.lock`, see FileLock.js),
 * allocating the next id while the lock is held so two writers can never pick the same number.
 * Output is byte-compatible with the script: UTF-8 without BOM, CRLF line endings, local `yyyy-MM-dd HH:mm`.
 *
 * NOTE: the old script serialises through a Windows named mutex. That mutex and this file lock do NOT
 * exclude each other, so once this writer is enabled (the default) it must be the only writer.
 */

const fs = require('fs');
const Ports = require('../config/Ports');
const http = require('http');
const path = require('path');
const { withFileLockSync } = require('./FileLock');
const Paths = require('../config/Paths');
const { isInstanceId, getPartyCode } = require('../protocol/MessageProtocol');

const PARTY_NAMES = { C: 'Claude', X: 'Codex', A: 'Antigravity', H: 'Owner' };
const VALID_STATUSES = ['OPEN', 'ACK', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'REVIEW', 'ACCEPTED', 'CHANGES_REQUESTED'];

/** Local time as yyyy-MM-dd HH:mm (same as PowerShell Get-Date -Format). */
function localStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** Maps recipient names to party codes for the compact "tel" header: "Claude, Antigravity" -> "C, A". */
function toPartyCodes(recipients) {
  return String(recipients).split(/\s*[,/&]\s*/).map((t) => t.trim()).filter(Boolean).map((t) => {
    const l = t.toLowerCase();
    if (isInstanceId(t)) return t; // an agent on another computer ("Claude-Laptop") is addressed by its own name
    if (/^(c|claude.*)$/.test(l)) return 'C';
    if (/^(x|codex.*)$/.test(l)) return 'X';
    if (/^(a|ag|antigravity.*)$/.test(l)) return 'A';
    if (/^(h|owner|human)$/.test(l)) return 'H';
    return t;
  }).join(', ');
}

/**
 * Appends one message. Synchronous and safe across processes.
 * `sender` (optional): the name written in the heading for an agent on another computer ("Claude-Laptop"). It must
 * belong to the party `as`; the message still takes the party's next number (C-n), so threading is unchanged.
 * @returns {{ id, party, sender, recipientRaw, timestamp, mailboxPath }}
 */
function appendMessage({ mailboxPath, as, to, body, format = 'broker', status = 'OPEN', lockTimeoutMs = 15000, sender: senderName = null }) {
  if (!PARTY_NAMES[as]) throw new Error(`Invalid party '${as}': must be one of C, X, A, H`);
  if (senderName != null) {
    if (!/^[A-Za-z0-9-]{1,32}$/.test(String(senderName)) || getPartyCode(senderName) !== as) {
      throw new Error(`Invalid sender '${senderName}' for party '${as}'`);
    }
  }
  if (!to || !String(to).trim()) throw new Error("Missing recipient ('to')");
  if (!mailboxPath) throw new Error('Missing mailboxPath');
  if (format !== 'broker' && format !== 'tel') throw new Error(`Invalid format '${format}'`);
  const st = String(status || 'OPEN').trim().toUpperCase();
  if (format === 'tel' && !VALID_STATUSES.includes(st)) throw new Error(`Invalid status '${status}'`);

  const text = String(body == null ? '' : body).trim();
  if (!text) throw new Error('empty body, nothing posted');
  if (/^###\s*\[/m.test(text)) throw new Error('the body must not contain a "### [id]" heading line: the writer adds it');
  if (format === 'tel' && /^##\s*\[/m.test(text)) throw new Error('the body must not contain a "## [MSG-###]" heading line: the writer adds it');

  // The mailbox lock is shared with the PowerShell writer's mutex semantics and is mostly taken from the per-agent
  // MCP processes (not the broker event loop), so it keeps the longer 15s wait; broker-side callers may pass less.
  return withFileLockSync(mailboxPath, () => {
    let existing = '';
    try { existing = fs.readFileSync(mailboxPath, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (existing.charCodeAt(0) === 0xFEFF) existing = existing.slice(1);

    const crlfBody = text.replace(/\r?\n/g, '\r\n');
    const stamp = localStamp();
    let id; let sender; let recipient; let message;
    let max = 0;
    if (format === 'tel') {
      for (const m of existing.matchAll(/^##\s+\[MSG-(\d+)\]/gm)) max = Math.max(max, parseInt(m[1], 10));
      id = `MSG-${String(max + 1).padStart(3, '0')}`;
      sender = senderName || as;
      recipient = toPartyCodes(to);
      message = `\r\n## [${id}] ${sender} -> ${recipient} | ${stamp} | ${st}\r\n${crlfBody}\r\n`;
    } else {
      const re = new RegExp(`^#{2,3} \\[?${as}-(\\d+)\\]?`, 'gm');
      for (const m of existing.matchAll(re)) max = Math.max(max, parseInt(m[1], 10));
      id = `${as}-${max + 1}`;
      sender = senderName || PARTY_NAMES[as];
      recipient = String(to);
      message = `\r\n### [${id}] ${sender} -> ${recipient}, ${stamp}\r\n${crlfBody}\r\n`;
    }
    fs.mkdirSync(path.dirname(mailboxPath), { recursive: true });
    const fd = fs.openSync(mailboxPath, 'a');
    try { fs.writeSync(fd, Buffer.from(message, 'utf8')); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return { id, party: as, sender, recipientRaw: recipient, timestamp: stamp, mailboxPath };
  }, { timeoutMs: lockTimeoutMs });
}

/** Token order: explicit, MAILBOX_TOKEN_<AGENT>, MAILBOX_AUTH_TOKEN, config/.env (agent key, then generic). */
function resolveAuthToken({ authToken, as, envFile = Paths.envPath() } = {}) {
  if (authToken) return authToken;
  const agentKey = { C: 'MAILBOX_TOKEN_CLAUDE', X: 'MAILBOX_TOKEN_CODEX', A: 'MAILBOX_TOKEN_ANTIGRAVITY' }[as];
  if (agentKey && process.env[agentKey]) return process.env[agentKey];
  if (process.env.MAILBOX_AUTH_TOKEN) return process.env.MAILBOX_AUTH_TOKEN;
  try {
    const content = fs.readFileSync(envFile, 'utf8');
    for (const key of [agentKey, 'MAILBOX_AUTH_TOKEN']) {
      if (!key) continue;
      const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
      if (m) return m[1].trim();
    }
  } catch (_) { /* no env file */ }
  return '';
}

/** Best-effort POST /publish so the broker dispatches instantly. Never rejects. */
function notifyBroker({ posted, project = '', httpPort = null, authToken = '' }) {
  return new Promise((resolve) => {
    try {
      // No explicit port: only a broker we can positively locate gets the notification (explicit port, MAILBOX_HTTP_PORT, or the
      // live broker's runtime file). The bearer token is never sent to whatever happens to listen on a default port; the broker's
      // mailbox watcher picks the post up anyway, this call only makes the dispatch instant.
      const r = Ports.resolvePorts({});
      const port = httpPort || (r.source.http === 'default' ? null : r.httpPort);
      if (!port) return resolve(false);
      const payload = JSON.stringify({ project, message: { ...posted, project } });
      const req = http.request({
        host: '127.0.0.1', port, path: '/publish', method: 'POST', timeout: 2000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        }
      }, (res) => { res.resume(); res.on('end', () => resolve(true)); });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
      req.end(payload);
    } catch (_) { resolve(false); }
  });
}

/** appendMessage + broker notification. Returns the posted record. */
async function postMessage(opts) {
  const posted = appendMessage(opts);
  await notifyBroker({
    posted,
    project: opts.projectId || opts.project || '',
    httpPort: opts.httpPort || null,
    authToken: resolveAuthToken({ authToken: opts.authToken, as: opts.as, envFile: opts.envFile })
  });
  return posted;
}

module.exports = { appendMessage, notifyBroker, postMessage, resolveAuthToken, toPartyCodes, localStamp, VALID_STATUSES };
