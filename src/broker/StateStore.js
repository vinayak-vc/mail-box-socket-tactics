/**
 * StateStore.js
 * Durable, atomic state store for tracking message processing states,
 * worker claims, lease expirations, retries, and dead letters.
 *
 * Concurrency: the broker and every MCP server process share one state file per project.
 * Every change is an atomic read-modify-write under a cross-process file lock
 * (`<state>.json.lock`): re-read the file inside the lock, apply the change, write it with
 * temp-file + rename. Two processes can therefore never both claim the same message, and
 * one process can never overwrite another's changes with a stale in-memory copy.
 * Reads (`tasks`, `deadLetters`, `getTask`) pick up other processes' changes automatically.
 */

const fs = require('fs');
const path = require('path');
const { PROCESSING_STATUS, normalizeAgentId, isInstanceId, agentTypeOf } = require('../protocol/MessageProtocol');
const { withFileLockSync, writeJsonAtomicSync } = require('../domain/FileLock');

class StateStore {
  constructor(options = {}) {
    this.statePath = options.statePath || require('../config/Paths').dataPath('mailbox_state.json');
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : 3;
    this.projectId = options.projectId || null; // Project these tasks belong to; tagged onto every record
    this.lockTimeoutMs = options.lockTimeoutMs || 10000;
    // Finished tasks are history: keep only the newest N so the file (rewritten under the lock on every change) stays small
    this.maxCompletedTasks = Number.isFinite(options.maxCompletedTasks) && options.maxCompletedTasks >= 0 ? options.maxCompletedTasks : 2000;
    this._tasks = new Map(); // messageId -> TaskState (copy of the file; use the `tasks` getter)
    this._deadLetters = new Map(); // messageId -> DeadLetterRecord
    this._readCursors = new Map(); // normalizedAgentId -> lastReadNumber
    this._mailboxChecksums = null; // Map<messageId, sha256> or null if uninitialized
    this._integrityAlerts = new Map(); // alertKey -> IntegrityAlert
    this._fileSig = null; // size:mtime of the file when last read, to detect other processes' writes

    const dir = path.dirname(this.statePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.load();
  }

  // ─── Persistence (cross-process safe) ──────────────────────────

  /** Current tasks. Re-reads the file first if another process changed it. */
  get tasks() {
    this._refreshIfChanged();
    return this._tasks;
  }

  /** Current dead letters. Re-reads the file first if another process changed it. */
  get deadLetters() {
    this._refreshIfChanged();
    return this._deadLetters;
  }

  _signature() {
    try {
      const st = fs.statSync(this.statePath);
      return `${st.size}:${st.mtimeMs}`;
    } catch (_) {
      return null;
    }
  }

  /**
   * Replaces the in-memory copy with the file's content. A file that cannot be parsed is moved
   * aside (never silently overwritten) and the store starts empty.
   */
  _readDisk() {
    let raw = null;
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        raw = fs.existsSync(this.statePath) ? fs.readFileSync(this.statePath, 'utf8') : '';
        break;
      } catch (err) {
        if (attempt === 10) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    const tasks = new Map();
    const deadLetters = new Map();
    const readCursors = new Map();
    let mailboxChecksums = null;
    const integrityAlerts = new Map();
    if (raw && raw.trim()) {
      try {
        const data = JSON.parse(raw);
        for (const [id, t] of Object.entries(data.tasks || {})) {
          if (this.projectId && !t.project) t.project = this.projectId;
          tasks.set(id, t);
        }
        for (const [id, dl] of Object.entries(data.deadLetters || {})) {
          if (this.projectId && !dl.project) dl.project = this.projectId;
          deadLetters.set(id, dl);
        }
        for (const [agent, num] of Object.entries(data.readCursors || {})) {
          if (typeof num === 'number' && Number.isFinite(num)) {
            readCursors.set(String(agent).toLowerCase(), num);
          }
        }
        if (data.mailboxChecksums && typeof data.mailboxChecksums === 'object') {
          mailboxChecksums = new Map(Object.entries(data.mailboxChecksums));
        }
        for (const [k, v] of Object.entries(data.integrityAlerts || {})) {
          integrityAlerts.set(k, v);
        }
      } catch (err) {
        const aside = `${this.statePath}.corrupt-${Date.now()}`;
        try { fs.renameSync(this.statePath, aside); } catch (_) {}
        console.warn(`[StateStore] State file unreadable (${err.message}); moved to ${aside}, starting fresh.`);
      }
    }
    this._tasks = tasks;
    this._deadLetters = deadLetters;
    this._readCursors = readCursors;
    this._mailboxChecksums = mailboxChecksums;
    this._integrityAlerts = integrityAlerts;
    this._fileSig = this._signature();
  }

  _refreshIfChanged() {
    if (this._signature() === this._fileSig) return;
    try {
      this._readDisk();
    } catch (err) {
      console.warn(`[StateStore] Could not refresh state (keeping last copy): ${err.message}`);
    }
  }

  /** Drops the oldest COMPLETED tasks beyond maxCompletedTasks. Pending/running/claimed/failed/dead-letter are never touched. */
  _pruneCompleted() {
    const completed = [];
    for (const [id, t] of this._tasks) {
      if (t && t.status === PROCESSING_STATUS.COMPLETED && !this._deadLetters.has(id)) completed.push([id, t]);
    }
    const excess = completed.length - this.maxCompletedTasks;
    if (excess <= 0) return 0;
    const stamp = (t) => Date.parse(t.completedAt || t.firstSeenAt || '') || 0;
    completed.sort((a, b) => stamp(a[1]) - stamp(b[1]));
    for (let i = 0; i < excess; i++) this._tasks.delete(completed[i][0]);
    return excess;
  }

  _writeDisk() {
    this._pruneCompleted();
    writeJsonAtomicSync(this.statePath, {
      version: 1,
      lastUpdated: new Date().toISOString(),
      tasks: Object.fromEntries(this._tasks),
      deadLetters: Object.fromEntries(this._deadLetters),
      readCursors: Object.fromEntries(this._readCursors),
      mailboxChecksums: this._mailboxChecksums ? Object.fromEntries(this._mailboxChecksums) : null,
      integrityAlerts: Object.fromEntries(this._integrityAlerts)
    });
    this._fileSig = this._signature();
  }

  /**
   * Atomic read-modify-write: lock, re-read the file, run fn(), write, unlock.
   * fn may return { write: false } (or set this._skipWrite) to leave the file untouched.
   */
  _mutate(fn) {
    return withFileLockSync(this.statePath, () => {
      this._readDisk();
      const result = fn();
      if (!(result && result.__noWrite)) this._writeDisk();
      return result && result.__noWrite ? result.value : result;
    }, { timeoutMs: this.lockTimeoutMs });
  }

  /** Loads state from disk (used at start-up). */
  load() {
    try {
      this._readDisk();
    } catch (err) {
      console.warn(`[StateStore] Warning reading state file: ${err.message}. Starting fresh in memory.`);
    }
  }

  /**
   * Kept for old callers. Every change already persists itself under the lock, and writing the
   * in-memory copy here could overwrite other processes' changes, so this does nothing.
   */
  save() {}

  /**
   * Changes one task under the lock: fn(task) edits it in place. Returns the task, or null if missing.
   * Use this instead of editing a task object and calling save().
   */
  updateTask(messageId, fn) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: null };
      fn(t);
      return t;
    });
  }

  /**
   * Gets or initializes task state
   */
  getOrCreateTask(msg) {
    const id = msg.messageId || msg.id;
    if (this.tasks.has(id)) return this._tasks.get(id);
    return this._mutate(() => {
      if (this._tasks.has(id)) return { __noWrite: true, value: this._tasks.get(id) };
      const task = {
        messageId: id,
        project: this.projectId || msg.project || null,
        sender: msg.sender || '',
        recipient: msg.recipientRaw || msg.recipient || '',
        status: PROCESSING_STATUS.PENDING,
        attemptCount: 0,
        maxAttempts: this.maxRetries,
        claimOwner: null,
        leaseExpiresAt: 0,
        firstSeenAt: new Date().toISOString(),
        lastAttemptAt: null,
        completedAt: null,
        lastError: null,
        resultEvidence: null
      };
      this._tasks.set(id, task);
      return task;
    });
  }

  getTask(messageId) {
    return this.tasks.get(messageId) || null;
  }

  isCompleted(messageId) {
    const t = this.tasks.get(messageId);
    return t && t.status === PROCESSING_STATUS.COMPLETED;
  }

  /**
   * Attempts to claim a task for a specific worker. Decided on the freshly read file inside the
   * lock, so of two processes racing for one message exactly one wins.
   */
  claimTask(messageId, workerId, leaseMs = 120000, agent = null) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: false };

      if (t.status === PROCESSING_STATUS.COMPLETED) {
        return { __noWrite: true, value: false }; // Already done
      }

      const now = Date.now();
      // Allow claim if: PENDING, RETRYABLE_FAILED, or lease genuinely expired
      const isLeaseExpired = t.claimOwner && t.leaseExpiresAt > 0 && now > t.leaseExpiresAt;
      const agentNorm = agent ? String(normalizeAgentId(agent) || agent).toLowerCase() : null;
      // Re-claiming with the same worker id is only for the agent that holds it: another Claude naming the
      // laptop's worker id must not take the laptop's task over
      const sameHolder = t.claimOwner === workerId && (!t.claimAgent || !agentNorm || t.claimAgent === agentNorm);
      const canClaim = t.status === PROCESSING_STATUS.PENDING ||
                       t.status === PROCESSING_STATUS.RETRYABLE_FAILED ||
                       isLeaseExpired ||
                       sameHolder;
      if (!canClaim) return { __noWrite: true, value: false };

      t.status = PROCESSING_STATUS.CLAIMED;
      t.claimOwner = workerId;
      // Which agent holds the claim ("claude", "claude-laptop"): worker ids alone cannot tell Claude from Claude-Laptop
      t.claimAgent = agent ? String(normalizeAgentId(agent) || agent).toLowerCase() : null;
      t.leaseExpiresAt = now + leaseMs;
      t.lastAttemptAt = new Date().toISOString();
      t.attemptCount++;
      if (t.recipientStates && typeof t.recipientStates === 'object') {
        const wLower = String(workerId || '').toLowerCase();
        for (const [agentKey, rs] of Object.entries(t.recipientStates)) {
          if (!wLower || wLower === agentKey.toLowerCase() || wLower.startsWith(agentKey.toLowerCase() + '-')) {
            if (!rs.claimedAt) rs.claimedAt = now;
            rs.stalledAt = null;
          }
        }
      }
      return true;
    });
  }

  /**
   * Extends the lease of an actively running task if requested by the active owner
   */
  renewLease(messageId, workerId, extendMs = 60000) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: false };

      if (t.claimOwner !== workerId) {
        console.warn(`[StateStore] Lease renewal rejected for ${messageId}: owner mismatch (expected ${t.claimOwner}, got ${workerId})`);
        return { __noWrite: true, value: false };
      }
      if (t.status !== PROCESSING_STATUS.CLAIMED && t.status !== PROCESSING_STATUS.RUNNING) {
        return { __noWrite: true, value: false };
      }

      t.leaseExpiresAt = Date.now() + extendMs;
      return true;
    });
  }

  /**
   * Marks a task as actively running by the claim owner
   */
  markRunning(messageId, workerId) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t || t.claimOwner !== workerId) return { __noWrite: true, value: false };
      t.status = PROCESSING_STATUS.RUNNING;
      return true;
    });
  }

  /**
   * Marks task completed with evidence reference
   */
  markCompleted(messageId, workerId, evidence = null) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: false };

      t.status = PROCESSING_STATUS.COMPLETED;
      t.completedAt = new Date().toISOString();
      t.resultEvidence = evidence;
      t.claimOwner = null;
      t.claimAgent = null;
      t.leaseExpiresAt = 0;
      return true;
    });
  }

  /**
   * Marks task failed. If attempts remain, sets RETRYABLE_FAILED; otherwise DEAD_LETTER.
   */
  markFailed(messageId, workerId, error = null, isPermanentFailure = false) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: { retry: false, deadLetter: true } };

      t.lastError = error ? String(error) : 'Unknown failure';
      t.claimOwner = null;
      t.claimAgent = null;
      t.leaseExpiresAt = 0;

      const canRetry = !isPermanentFailure && (t.attemptCount < t.maxAttempts);
      if (canRetry) {
        t.status = PROCESSING_STATUS.RETRYABLE_FAILED;
        return { retry: true, attempt: t.attemptCount, maxAttempts: t.maxAttempts };
      }

      t.status = PROCESSING_STATUS.DEAD_LETTER;
      this._deadLetters.set(messageId, {
        messageId,
        project: t.project || this.projectId || null,
        sender: t.sender,
        recipient: t.recipient,
        attempts: t.attemptCount,
        lastError: t.lastError,
        quarantinedAt: new Date().toISOString(),
        isPermanentFailure
      });
      return { retry: false, deadLetter: true, error: t.lastError };
    });
  }

  /**
   * Requeues a dead-letter message
   */
  requeue(messageId) {
    return this._mutate(() => {
      const t = this._tasks.get(messageId);
      if (!t) return { __noWrite: true, value: false };

      t.status = PROCESSING_STATUS.PENDING;
      t.attemptCount = 0;
      t.lastError = null;
      this._deadLetters.delete(messageId);
      return true;
    });
  }

  /**
   * Reconciles crashed tasks on startup/reconnection
   */
  reconcileCrashedTasks() {
    return this._mutate(() => {
      const now = Date.now();
      let reconciledCount = 0;

      for (const [id, t] of this._tasks.entries()) {
        if ((t.status === PROCESSING_STATUS.CLAIMED || t.status === PROCESSING_STATUS.RUNNING) && now > t.leaseExpiresAt) {
          console.log(`[StateStore] Reconciling abandoned/crashed task ${id} (expired by ${now - t.leaseExpiresAt}ms)`);
          if (t.attemptCount < t.maxAttempts) {
            t.status = PROCESSING_STATUS.RETRYABLE_FAILED;
          } else {
            t.status = PROCESSING_STATUS.DEAD_LETTER;
            this._deadLetters.set(id, {
              messageId: id,
              project: t.project || this.projectId || null,
              attempts: t.attemptCount,
              lastError: 'Crashed/abandoned lease expired on restart',
              quarantinedAt: new Date().toISOString()
            });
          }
          t.claimOwner = null;
          t.claimAgent = null;
          t.leaseExpiresAt = 0;
          reconciledCount++;
        }
      }
      return reconciledCount > 0 ? reconciledCount : { __noWrite: true, value: 0 };
    });
  }

  _ensureRecipientState(t, agentId, { exact = false } = {}) {
    if (!t.recipientStates || typeof t.recipientStates !== 'object') {
      t.recipientStates = {};
    }
    let key = String(agentId);
    // A message to "Claude" is handled by whichever Claude claims it: a reply or claim from another computer's Claude
    // ("Claude-Laptop") counts for the "Claude" entry, so the message never looks stalled (Phase 3)
    if (!exact && !t.recipientStates[key] && isInstanceId(key) && t.recipientStates[agentTypeOf(key)]) {
      key = agentTypeOf(key);
    }
    if (!t.recipientStates[key]) {
      t.recipientStates[key] = {
        deliveredAt: null,
        readAt: null,
        claimedAt: null,
        repliedAt: null,
        stalledAt: null,
        renotifiedAt: null,
        emailedOwnerAt: null
      };
    }
    return t.recipientStates[key];
  }

  recordDelivery(messageId, agentId, nowMs = Date.now()) {
    return this.updateTask(messageId, (t) => {
      const rs = this._ensureRecipientState(t, agentId, { exact: true });
      if (!rs.deliveredAt) rs.deliveredAt = nowMs;
    });
  }

  recordRead(messageId, agentId, nowMs = Date.now()) {
    return this.updateTask(messageId, (t) => {
      const rs = this._ensureRecipientState(t, agentId);
      if (!rs.readAt) rs.readAt = nowMs;
    });
  }

  recordClaim(messageId, agentId, nowMs = Date.now()) {
    return this.updateTask(messageId, (t) => {
      const rs = this._ensureRecipientState(t, agentId);
      if (!rs.claimedAt) rs.claimedAt = nowMs;
      rs.stalledAt = null;
    });
  }

  recordReply(messageId, agentId, nowMs = Date.now()) {
    return this.updateTask(messageId, (t) => {
      const rs = this._ensureRecipientState(t, agentId);
      if (!rs.repliedAt) rs.repliedAt = nowMs;
      rs.stalledAt = null;
    });
  }

  markStalled(messageId, agentId, nowMs = Date.now()) {
    return this.updateTask(messageId, (t) => {
      const rs = this._ensureRecipientState(t, agentId);
      if (!rs.stalledAt) rs.stalledAt = nowMs;
    });
  }

  getReadCursor(agentId) {
    this._refreshIfChanged();
    const key = String(agentId || '').toLowerCase();
    return this._readCursors.get(key) || 0;
  }

  /** True when a read position is stored under this key (Phase 3: "pos:<agent>" keys are created on first use) */
  hasReadCursor(agentId) {
    this._refreshIfChanged();
    return this._readCursors.has(String(agentId || '').toLowerCase());
  }

  /** Stores a starting read position only if none exists yet (atomic under the state lock). Returns the stored value. */
  seedReadCursor(agentId, number) {
    const key = String(agentId || '').toLowerCase();
    const num = Math.max(0, Number(number) || 0);
    return this._mutate(() => {
      if (this._readCursors.has(key)) return { __noWrite: true, value: this._readCursors.get(key) || 0 };
      this._readCursors.set(key, num);
      return num;
    });
  }

  setReadCursor(agentId, number) {
    const key = String(agentId || '').toLowerCase();
    const num = Number(number) || 0;
    return this._mutate(() => {
      const prev = this._readCursors.get(key) || 0;
      if (num <= prev) return { __noWrite: true, value: prev };
      this._readCursors.set(key, num);
      return num;
    });
  }

  /**
   * Atomically hands out unread message numbers: under the file lock it re-reads this agent's
   * cursor, keeps only the candidate numbers above it, advances the cursor to the highest one
   * handed out and returns those numbers. Two processes calling at the same moment therefore
   * never receive the same number (a separate get + set would let both read the old cursor).
   * Pass at most the number of messages you will actually return: everything up to the highest
   * number handed out counts as read.
   */
  claimUnreadNumbers(agentId, candidateNumbers) {
    const key = String(agentId || '').toLowerCase();
    const sorted = [...new Set((candidateNumbers || []).map(n => Number(n) || 0).filter(n => n > 0))].sort((a, b) => a - b);
    return this._mutate(() => {
      const cursor = this._readCursors.get(key) || 0;
      const fresh = sorted.filter(n => n > cursor);
      if (fresh.length === 0) return { __noWrite: true, value: [] };
      this._readCursors.set(key, fresh[fresh.length - 1]);
      return fresh;
    });
  }

  appendTaskHistory(messageId, entry, maxEntries = 50) {
    return this.updateTask(messageId, (t) => {
      if (!Array.isArray(t.history)) t.history = [];
      t.history.push(entry);
      if (t.history.length > maxEntries) {
        t.history = t.history.slice(-maxEntries);
      }
    });
  }

  getTaskHistory(messageId) {
    const t = this.getTask(messageId);
    return t && Array.isArray(t.history) ? t.history : [];
  }

  getStalledTasks() {
    const stalled = [];
    for (const [id, t] of this.tasks.entries()) {
      if (!t.recipientStates) continue;
      for (const [agentId, rs] of Object.entries(t.recipientStates)) {
        if (rs.stalledAt && !rs.claimedAt && !rs.repliedAt) {
          stalled.push({
            messageId: id,
            project: t.project || this.projectId || null,
            agentId,
            sender: t.sender || '',
            recipient: t.recipient || '',
            deliveredAt: rs.deliveredAt,
            stalledAt: rs.stalledAt
          });
        }
      }
    }
    return stalled;
  }

  getMailboxChecksums() {
    this._refreshIfChanged();
    return this._mailboxChecksums ? new Map(this._mailboxChecksums) : null;
  }

  setMailboxChecksums(checksumMap) {
    return this._mutate(() => {
      this._mailboxChecksums = new Map(checksumMap);
    });
  }

  getIntegrityAlerts() {
    this._refreshIfChanged();
    return Array.from(this._integrityAlerts.values());
  }

  addIntegrityAlert(key, alert) {
    let added = false;
    this._mutate(() => {
      if (this._integrityAlerts.has(key)) return { write: false };
      this._integrityAlerts.set(key, alert);
      added = true;
      return true;
    });
    return added;
  }

  clearIntegrityAlerts() {
    return this._mutate(() => {
      if (this._integrityAlerts.size === 0) return { write: false };
      this._integrityAlerts.clear();
      return true;
    });
  }
}

module.exports = StateStore;
