/**
 * MailboxWatcher.js
 * Durable file watcher for TEAM_MAILBOX.md.
 * Handles path validation, atomic file reads, transient lock retries,
 * deduplication, and emits verified new message notifications.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { parseMailboxMessages } = require('../protocol/MessageProtocol');

class MailboxWatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.mailboxPath = options.mailboxPath || require('../config/Paths').defaultMailboxPath();
    this.projectId = options.projectId || null; // Project this mailbox belongs to (multi-project broker)
    this.headerFormat = options.headerFormat || 'broker'; // Heading format: 'broker' | 'tel'
    this.allowCreate = Boolean(options.allowCreate); // Only true in explicit test setup
    this.failFastOnMissing = options.failFastOnMissing !== undefined ? options.failFastOnMissing : true;
    this.seenMessageIds = new Set(options.seenMessageIds || []);
    this.lastFileMtime = 0;
    this.isWatching = false;
    this.fsWatcher = null;
    this.debounceTimer = null;
    this.debounceIntervalMs = options.debounceIntervalMs || 150;
    this.pollIntervalMs = options.pollIntervalMs || 10000; // Local check fallback, zero AI
    this.pollTimer = null;
    this.reportedDuplicateHeaders = new Set(); // "id\nheaderLine" of duplicate headings already reported

    // Validate path on construction
    this.validatePath();
  }

  /**
   * Validates configured mailbox path; prevents silent creation of split mailboxes
   */
  validatePath() {
    if (!fs.existsSync(this.mailboxPath)) {
      if (!this.allowCreate && this.failFastOnMissing) {
        throw new Error(
          `[MailboxWatcher] Fatal: Configured authoritative mailbox not found at '${this.mailboxPath}'. ` +
          `Refusing to automatically create a new mailbox which would split agent communication.`
        );
      }
    }
  }

  /**
   * Reads the mailbox file safely, retrying on transient locks (e.g. while another party is appending).
   */
  async readMailboxFile(maxRetries = 12, retryDelayMs = 50) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (!fs.existsSync(this.mailboxPath)) {
          if (!this.allowCreate && this.failFastOnMissing) {
            throw new Error(`Authoritative mailbox at ${this.mailboxPath} is missing.`);
          }
          return null;
        }
        const text = await fs.promises.readFile(this.mailboxPath, 'utf8');
        return text;
      } catch (err) {
        if (attempt === maxRetries) {
          throw new Error(`Failed to read mailbox at ${this.mailboxPath} after ${maxRetries} attempts: ${err.message}`);
        }
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
    return null;
  }

  /**
   * Initializes seen IDs from existing file without emitting new events.
   */
  async initBaseline() {
    try {
      const text = await this.readMailboxFile();
      if (text) {
        const messages = parseMailboxMessages(text, { format: this.headerFormat });
        for (const msg of messages) {
          this.seenMessageIds.add(msg.id);
        }
        // Duplicates already in the file at start-up are recorded without warning again on every restart
        this._findNewDuplicates(messages);
        const stats = fs.statSync(this.mailboxPath);
        this.lastFileMtime = stats.mtimeMs;
        console.log(`[MailboxWatcher] Baseline initialized with ${messages.length} existing messages.`);
      }
    } catch (err) {
      if (this.failFastOnMissing && !this.allowCreate) {
        throw err;
      }
      console.warn(`[MailboxWatcher] Warning initializing baseline: ${err.message}`);
    }
  }

  /**
   * Checks file for any new messages and emits events for each new message found.
   */
  async checkNow() {
    try {
      const text = await this.readMailboxFile();
      if (!text) return [];

      const messages = parseMailboxMessages(text, { format: this.headerFormat });
      this.emit('scan', { messages, mailboxPath: this.mailboxPath, project: this.projectId });
      const newMessages = [];

      for (const msg of messages) {
        if (!this.seenMessageIds.has(msg.id)) {
          this.seenMessageIds.add(msg.id);
          newMessages.push(msg);
        }
      }

      // A second heading with an id already in the file is never dispatched (ids are the dedupe key).
      // Tell the broker so it can log a warning instead of silently dropping it.
      for (const dup of this._findNewDuplicates(messages)) {
        this.emit('duplicate_id', { ...dup, mailboxPath: this.mailboxPath, project: this.projectId });
      }

      for (const msg of newMessages) {
        this.emit('new_message', {
          messageId: msg.id,
          party: msg.party,
          number: msg.number,
          sender: msg.sender,
          recipientRaw: msg.recipientRaw,
          timestamp: msg.timestamp || new Date().toISOString(),
          mailboxPath: this.mailboxPath,
          project: this.projectId,
          headerLine: msg.headerLine,
          status: msg.status,
          references: msg.references,
          body: msg.body,
          isMalformed: msg.isMalformed
        });
      }

      return newMessages;
    } catch (err) {
      this.emit('error', err);
      return [];
    }
  }

  /**
   * Returns duplicate headings (2nd, 3rd... heading sharing an id) not reported before,
   * and remembers them so each is reported once.
   */
  _findNewDuplicates(messages) {
    const firstById = new Map();
    const found = [];
    for (const msg of messages) {
      if (!firstById.has(msg.id)) {
        firstById.set(msg.id, msg);
        continue;
      }
      const key = `${msg.id}\n${msg.headerLine || ''}`;
      if (this.reportedDuplicateHeaders.has(key)) continue;
      this.reportedDuplicateHeaders.add(key);
      found.push({
        messageId: msg.id,
        headerLine: msg.headerLine,
        firstHeaderLine: firstById.get(msg.id).headerLine,
        sender: msg.sender
      });
    }
    return found;
  }

  /**
   * Starts file system watcher and background local poll fallback.
   */
  start() {
    if (this.isWatching) return;
    this.isWatching = true;

    // Validate path before watching
    this.validatePath();

    const dir = path.dirname(this.mailboxPath);

    // Set up FS Watcher on file directory
    try {
      this.fsWatcher = fs.watch(dir, (eventType, filename) => {
        if (!filename || filename === path.basename(this.mailboxPath)) {
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            this.checkNow().catch(err => this.emit('error', err));
          }, this.debounceIntervalMs);
        }
      });
      // A removed folder / unplugged drive makes the watcher emit 'error': unhandled, that ends the whole broker.
      // The poll fallback below keeps working (and reports the missing file) on its own.
      this.fsWatcher.on('error', (err) => {
        console.warn(`[MailboxWatcher] fs.watch error (polling continues): ${err.message}`);
        try { this.fsWatcher.close(); } catch (_) { /* already closed */ }
        this.fsWatcher = null;
      });
    } catch (err) {
      console.warn(`[MailboxWatcher] fs.watch setup warning: ${err.message}`);
    }

    // Fallback local periodic check (guarantees recovery even if OS drops FS notification)
    this.pollTimer = setInterval(() => {
      this.checkNow().catch(err => this.emit('error', err));
    }, this.pollIntervalMs);
  }

  /**
   * Stops watching
   */
  stop() {
    this.isWatching = false;
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

module.exports = MailboxWatcher;
