/**
 * MailboxDomainService.js
 * Domain service for authoritative mailbox operations on TEAM_MAILBOX.md.
 * Shared by REST API, WebSocket event broker, and MCP server.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseMailboxMessages, isRecipientMatch, normalizeAgentId, isReplyTo } = require('../protocol/MessageProtocol');
const { postMessage: nodePost } = require('./MailboxWriter');
const Ports = require('../config/Ports');
const { resolvePowerShellExecutable, powerShellEnvironment } = require('../protocol/PowerShellExecutable');

class MailboxDomainService {
  constructor(options = {}) {
    this.mailboxPath = options.mailboxPath || require('../config/Paths').defaultMailboxPath();
    this.httpPort = options.httpPort || null; // null = resolve the live broker's HTTP port on every post (Ports.js)
    this.postScriptPath = options.postScriptPath || path.resolve(__dirname, '../../scripts/MailboxPostSocket.ps1');
    this.projectId = options.projectId || null; // Owning project id (multi-project installs)
    this.headerFormat = options.headerFormat || 'broker'; // Heading format: 'broker' | 'tel'
    this.mutexName = options.mutexName || null; // Named mutex guarding appends (null = script default)
    this.stateStore = options.stateStore || null;
    // 'node' (default, plain Node file lock, no PowerShell) | 'powershell' (legacy script + named mutex).
    // The two lock kinds do not exclude each other: run ONE writer kind per mailbox.
    this.postWriter = options.postWriter || process.env.MAILSOCKET_POST_WRITER || 'node';
  }

  /**
   * The broker's HTTP port: the one given at construction, else one that can be LOCATED (MAILBOX_HTTP_PORT or the live
   * broker's runtime file), else null. Never the built-in default: the bearer token must not be sent to whatever happens
   * to listen there (the broker's mailbox watcher picks the post up anyway).
   */
  _httpPort() {
    if (this.httpPort) return this.httpPort;
    const r = Ports.resolvePorts({});
    return r.source.http === 'default' ? null : r.httpPort;
  }

  /**
   * Sets the authoritative mailbox path
   */
  setMailboxPath(p) {
    if (p) this.mailboxPath = p;
  }

  /**
   * Reads and parses all messages from TEAM_MAILBOX.md
   */
  async getAllMessages() {
    if (!fs.existsSync(this.mailboxPath)) {
      return [];
    }

    try {
      const content = await fs.promises.readFile(this.mailboxPath, 'utf8');
      return parseMailboxMessages(content, { format: this.headerFormat });
    } catch (err) {
      console.error(`[MailboxDomainService] Error reading mailbox: ${err.message}`);
      return [];
    }
  }

  /**
   * Retrieves a single message by ID (e.g. C-1, X-2, A-3)
   */
  async getMessageById(messageId) {
    if (!messageId) return null;
    const norm = String(messageId).trim().toUpperCase();
    const messages = await this.getAllMessages();
    return messages.find(m => m.id.toUpperCase() === norm) || null;
  }

  /**
   * Gets pending messages addressed to a specific agent that have not been completed
   * @param {string} agentId - Target agent ID or party code (e.g. Claude, C, Codex, X)
   * @param {object} stateStore - Optional StateStore instance to check completion status
   */
  async getPendingMessagesForAgent(agentId, stateStore = null) {
    if (!agentId) return [];
    const messages = await this.getAllMessages();
    const normId = normalizeAgentId(agentId);

    return messages.filter(msg => {
      // Must match recipient (agentId first, recipientRaw second)
      if (!isRecipientMatch(normId, msg.recipientRaw)) {
        return false;
      }

      // Check task status if stateStore provided
      if (stateStore) {
        const task = stateStore.getTask(msg.id);
        if (task && (task.status === 'COMPLETED' || task.status === 'CANCELLED')) {
          return false;
        }
      }

      return true;
    });
  }

  /**
   * Gets conversation thread or message history related to a message or agent
   */
  async getMessageHistory(options = {}) {
    const { messageId, agentId, limit = 50 } = options;
    const messages = await this.getAllMessages();

    let filtered = messages;
    if (agentId) {
      const norm = normalizeAgentId(agentId);
      filtered = filtered.filter(m => 
        isRecipientMatch(norm, m.recipientRaw) || normalizeAgentId(m.sender) === norm
      );
    }

    if (messageId) {
      const target = messages.find(m => m.id.toUpperCase() === String(messageId).toUpperCase());
      if (target) {
        // Return messages between sender and recipient
        const parties = new Set([normalizeAgentId(target.sender), ...target.recipientRaw.split(',').map(s => normalizeAgentId(s.trim()))]);
        filtered = filtered.filter(m => 
          parties.has(normalizeAgentId(m.sender))
        );
      }
    }

    return filtered.slice(-limit);
  }

  /**
   * Posts a new message to TEAM_MAILBOX.md under mutex via MailboxPostSocket.ps1
   */
  async postMessage({ as, to, body, status = null }) {
    if (!as || !to || !body) {
      throw new Error("Missing required fields: 'as', 'to', 'body'");
    }

    // Normalize party code for 'as'
    const validParties = ['C', 'X', 'A', 'H'];
    let partyCode = as.trim().toUpperCase();
    if (!validParties.includes(partyCode)) {
      // normalizeAgentId returns canonical casing ('Claude'), so compare lowercased
      const norm = String(normalizeAgentId(as) || '').toLowerCase();
      if (norm === 'claude') partyCode = 'C';
      else if (norm === 'codex') partyCode = 'X';
      else if (norm === 'antigravity') partyCode = 'A';
      else if (norm === 'owner' || norm === 'human') partyCode = 'H';
      else {
        throw new Error(`Invalid 'as' party identifier '${as}'. Must be one of C, X, A, H.`);
      }
    }

    if (this.postWriter !== 'powershell') {
      const posted = await nodePost({
        mailboxPath: this.mailboxPath, as: partyCode, to, body,
        format: this.headerFormat === 'tel' ? 'tel' : 'broker',
        status: status ? String(status).trim().toUpperCase() : 'OPEN',
        projectId: this.projectId || '', httpPort: this._httpPort()
      });
      return { success: true, messageId: posted.id, project: this.projectId, output: `POSTED ${posted.id}` };
    }

    return new Promise((resolve, reject) => {
      const args = [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', this.postScriptPath,
        '-As', partyCode,
        '-To', to,
        '-Body', body,
      ];
      if (this._httpPort()) args.push('-HttpPort', String(this._httpPort()));

      if (this.mailboxPath && fs.existsSync(this.mailboxPath)) {
        args.push('-Mailbox', this.mailboxPath);
      }
      if (this.mutexName) {
        args.push('-MutexName', this.mutexName);
      }
      if (this.headerFormat && this.headerFormat !== 'broker') {
        args.push('-Format', this.headerFormat);
      }
      if (this.projectId) {
        args.push('-Project', this.projectId);
      }
      // Tel headers carry a STATUS column (OPEN, ACK, REVIEW, ...); validated by the script
      if (this.headerFormat === 'tel' && status) {
        args.push('-Status', String(status).trim().toUpperCase());
      }

      // Pass auth token to post script if configured
      const envFile = require('../config/Paths').envPath();
      let tok = process.env.MAILBOX_AUTH_TOKEN;
      if (!tok && fs.existsSync(envFile)) {
        try {
          const envContent = fs.readFileSync(envFile, 'utf8');
          const m = envContent.match(/^\s*MAILBOX_AUTH_TOKEN\s*=\s*(.+)$/m);
          if (m) tok = m[1].trim();
        } catch (e) {}
      }
      if (tok) {
        args.push('-AuthToken', tok);
      }

      const ps = spawn(resolvePowerShellExecutable(), args, { shell: false, env: powerShellEnvironment() });
      let stdout = '';
      let stderr = '';

      ps.stdout.on('data', d => { stdout += d; });
      ps.stderr.on('data', d => { stderr += d; });

      ps.on('close', (code) => {
        if (code === 0) {
          // Extract message ID from output (e.g. "POSTED C-1")
          // Broker format prints "POSTED C-1"; tel format prints "POSTED MSG-003"
          const match = stdout.match(/POSTED\s+([A-Z]+-\d+)/i);
          const messageId = match ? match[1] : null;
          resolve({
            success: true,
            messageId,
            project: this.projectId,
            output: stdout.trim()
          });
        } else {
          reject(new Error(`MailboxPost failed (exit code ${code}): ${stderr || stdout}`));
        }
      });

      ps.on('error', (err) => {
        reject(new Error(`Failed to invoke powershell: ${err.message}`));
      });
    });
  }

  /**
   * Search mailbox messages by text query, sender, recipient, or status.
   */
  async searchMessages({ query = '', from = null, to = null, status = null, limit = 25 } = {}) {
    const messages = await this.getAllMessages();
    const q = String(query || '').trim().toLowerCase();
    const fromNorm = from ? String(normalizeAgentId(from)).trim().toLowerCase() : null;
    const statusNorm = status ? String(status).trim().toUpperCase() : null;
    const max = Math.min(Math.max(1, Number(limit) || 25), 100);

    const matches = messages.filter(m => {
      if (fromNorm && String(normalizeAgentId(m.sender || '')).trim().toLowerCase() !== fromNorm) return false;
      if (to && !isRecipientMatch(to, m.recipientRaw)) return false;
      if (statusNorm && String(m.status || '').toUpperCase() !== statusNorm) return false;
      if (q) {
        const hay = `${m.id} ${m.headerLine || ''} ${m.body || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return matches.slice(-max);
  }

  /**
   * Returns the target message plus any replies referencing "Re: <messageId>".
   */
  async getThread(messageId) {
    const messages = await this.getAllMessages();
    const target = messages.find(m => m.id === messageId);
    if (!target) return [];

    return messages.filter(m => m.id === messageId || isReplyTo(m, messageId));
  }

  /**
   * Returns messages addressed to agentId (or All) after their read cursor.
   * Advances the read cursor only when markRead === true.
   */
  async getUnreadSince(agentId, { markRead = false, limit = 50 } = {}) {
    if (!this.stateStore) throw new Error('StateStore is required for getUnreadSince');
    const cursor = this.stateStore.getReadCursor(agentId);
    const messages = await this.getAllMessages();
    const max = Math.min(Math.max(1, Number(limit) || 50), 200);

    const unread = [];
    let maxPos = cursor;
    for (let i = 0; i < messages.length; i++) {
      const pos = i + 1; // 1-based global position in file (works for both tel and broker formats)
      const m = messages[i];
      if (pos > cursor && isRecipientMatch(agentId, m.recipientRaw)) {
        unread.push(m);
        if (unread.length <= max) {
          maxPos = pos;
        }
      }
    }
    const sliced = unread.slice(0, max);

    let newCursor = cursor;
    if (markRead && sliced.length > 0) {
      newCursor = this.stateStore.setReadCursor(agentId, maxPos);
    }

    return {
      cursor: newCursor,
      previousCursor: cursor,
      totalUnread: unread.length,
      messages: sliced
    };
  }
}

module.exports = MailboxDomainService;
