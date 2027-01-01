/**
 * BoardDomainService.js
 * Kanban-style task board service for MailSocketTactics.
 * Provides CRUD for board tasks, column management, comments, and
 * real-time event broadcasting for the dashboard.
 *
 * Data is persisted to data/board.json (one file per project).
 *
 * Concurrency: the broker and every MCP server process (one per desktop agent) open the same
 * board file. Every change is an atomic read-modify-write under a cross-process file lock
 * (`<board>.json.lock`): re-read the file inside the lock, apply the change, write it with
 * temp-file + rename, release. Reads always come from disk, so no process acts on a stale copy.
 */

const fs = require('fs');
const path = require('path');
const { withFileLockSync, writeJsonAtomicSync } = require('./FileLock');
const { parseCardId, normalizeBranchInput, normalizePrUrl, normalizeEvidenceUrl, EVIDENCE_KINDS } = require('./GitLinks');

// A card holds at most this many pieces of evidence, so board.json stays small
const MAX_EVIDENCE = 20;

const DEFAULT_COLUMNS = ['backlog', 'todo', 'in-progress', 'review', 'done'];

const PRIORITY_LEVELS = ['low', 'medium', 'high', 'critical'];

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

class BoardDomainService {
  constructor(options = {}) {
    this.storagePath = options.storagePath ||
      require('../config/Paths').dataPath('board.json');
    this.onEvent = options.onEvent || (() => {});
    this.logger = options.logger || null;
    // Tags every activity-log event with its project: untagged events count as global and would show in ALL projects' logs
    this.projectId = options.projectId || null;
    // Broker-side: the lock wait is a synchronous spin, so keep it short (a stuck holder must not freeze the broker for long)
    this.lockTimeoutMs = options.lockTimeoutMs || 3000;

    // Last good copy read from disk; only a fallback if the file is briefly unreadable
    this._data = this._emptyBoard();
    this._refresh();
  }

  // ─── Persistence ────────────────────────────────────────────────

  _emptyBoard() {
    return { columns: [...DEFAULT_COLUMNS], tasks: [], nextId: 1 };
  }

  _normalize(parsed) {
    const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    // nextId must never go backwards, or a deleted/lost id could be issued twice
    const maxNum = tasks.reduce((max, t) => {
      const m = /^BT-(\d+)$/.exec(String(t.id || ''));
      return m ? Math.max(max, parseInt(m[1], 10)) : max;
    }, 0);
    return {
      columns: Array.isArray(parsed.columns) && parsed.columns.length ? parsed.columns : [...DEFAULT_COLUMNS],
      tasks,
      nextId: Math.max(parseInt(parsed.nextId, 10) || 1, maxNum + 1)
    };
  }

  /**
   * Reads the board from disk. Throws if the file exists but cannot be read or parsed after
   * a few retries (a rename by another process can briefly make it unavailable on Windows).
   */
  _readFromDisk() {
    let lastErr = null;
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        if (!fs.existsSync(this.storagePath)) return this._emptyBoard();
        return this._normalize(JSON.parse(fs.readFileSync(this.storagePath, 'utf-8')));
      } catch (err) {
        lastErr = err;
        sleepSync(10);
      }
    }
    throw lastErr;
  }

  /** Refreshes the in-memory copy from disk; keeps the last good copy if the read fails. */
  _refresh() {
    try {
      this._data = this._readFromDisk();
    } catch (err) {
      this._log('WARN', 'BOARD_LOAD_ERROR', `Board load error (using last good copy): ${err.message}`);
    }
    return this._data;
  }

  /** Kept for callers/tests that used the old name; same as a fresh read. */
  _load() {
    return this._refresh();
  }

  /**
   * Atomic read-modify-write. mutator(data) changes data in place and returns a result.
   * If the file cannot be parsed, nothing is written: a corrupt or half-read board must never
   * be replaced by an empty one.
   */
  _mutate(mutator) {
    const result = withFileLockSync(this.storagePath, () => {
      const data = this._readFromDisk();
      const out = mutator(data);
      if (out && out.changed === false) {
        this._data = data;
        return out;
      }
      writeJsonAtomicSync(this.storagePath, data);
      this._data = data;
      return out;
    }, { timeoutMs: this.lockTimeoutMs });
    return result;
  }

  // ─── Board Read ─────────────────────────────────────────────────

  /**
   * Returns the full board state: columns and all tasks.
   */
  getBoard() {
    const data = this._refresh();
    return {
      columns: data.columns,
      tasks: data.tasks,
      taskCount: data.tasks.length
    };
  }

  /**
   * Get a single task by its ID.
   */
  getTask(taskId) {
    return this._refresh().tasks.find(t => t.id === taskId) || null;
  }

  /**
   * Get tasks filtered by column and/or assignee.
   */
  getTasks({ column, assignee, priority } = {}) {
    let result = this._refresh().tasks;
    if (column) result = result.filter(t => t.column === column);
    if (assignee) result = result.filter(t => t.assignee && t.assignee.toLowerCase() === assignee.toLowerCase());
    if (priority) result = result.filter(t => t.priority === priority);
    return result;
  }

  // ─── Task CRUD ──────────────────────────────────────────────────

  /**
   * Create a new board task.
   * @param {Object} params
   * @param {string} params.title - Task title (required)
   * @param {string} [params.description] - Detailed description
   * @param {string} [params.column] - Target column (default: 'backlog')
   * @param {string} [params.assignee] - Agent ID or 'unassigned'
   * @param {string} [params.priority] - low | medium | high | critical
   * @param {string[]} [params.labels] - Tags/labels
   * @param {string} [params.createdBy] - Who created the task
   * @returns {Object} The created task
   */
  createTask(params) {
    if (!params.title || !params.title.trim()) {
      throw new Error('Task title is required');
    }

    const priority = params.priority || 'medium';
    if (!PRIORITY_LEVELS.includes(priority)) {
      throw new Error(`Invalid priority '${priority}'. Valid: ${PRIORITY_LEVELS.join(', ')}`);
    }

    const column = params.column || 'backlog';

    const { task } = this._mutate((data) => {
      if (!data.columns.includes(column)) {
        throw new Error(`Invalid column '${column}'. Valid columns: ${data.columns.join(', ')}`);
      }
      const now = new Date().toISOString();
      // The id comes from the freshly read file inside the lock, so it is never issued twice
      const created = {
        id: `BT-${data.nextId++}`,
        title: params.title.trim(),
        description: (params.description || '').trim(),
        column,
        assignee: params.assignee || null,
        priority,
        labels: Array.isArray(params.labels) ? params.labels : [],
        createdBy: params.createdBy || 'System',
        createdAt: now,
        updatedAt: now,
        comments: [],
        history: [
          { action: 'created', by: params.createdBy || 'System', at: now, detail: `Task created in "${column}"` }
        ]
      };
      data.tasks.push(created);
      return { task: created };
    });

    this._broadcast('BOARD_TASK_CREATED', { task });
    this._log('INFO', 'BOARD_TASK_CREATED', `Board task ${task.id} created: "${task.title}" by ${task.createdBy}`);

    return task;
  }

  /**
   * Update a board task's fields (title, description, priority, labels, assignee).
   */
  updateTask(taskId, updates, updatedBy = 'System') {
    const allowed = ['title', 'description', 'priority', 'labels', 'assignee'];

    const { task, changes, changed } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);

      const list = [];
      for (const key of allowed) {
        if (updates[key] !== undefined) {
          const oldVal = target[key];
          target[key] = updates[key];
          list.push(`${key}: "${oldVal}" → "${updates[key]}"`);
        }
      }
      if (list.length === 0) return { task: target, changes: list, changed: false };

      target.updatedAt = new Date().toISOString();
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({ action: 'updated', by: updatedBy, at: target.updatedAt, detail: list.join('; ') });
      return { task: target, changes: list, changed: true };
    });

    if (!changed) return task; // no-op

    this._broadcast('BOARD_TASK_UPDATED', { task });
    this._log('INFO', 'BOARD_TASK_UPDATED', `Board task ${task.id} updated by ${updatedBy}: ${changes.join('; ')}`);

    return task;
  }

  /**
   * Move a task to a different column (Kanban drag-and-drop).
   */
  moveTask(taskId, targetColumn, movedBy = 'System') {
    const { task, fromColumn, changed, blockedOnly } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);
      // "Blocked" is a state, not a place: agents (and people) naturally say "move it to blocked". Instead of failing, the
      // card stays where it is and gets the "blocked" label, which the board shows and Needs You picks up for the owner.
      if (String(targetColumn).toLowerCase() === 'blocked' && !data.columns.includes(targetColumn)) {
        target.labels = Array.isArray(target.labels) ? target.labels : [];
        if (target.labels.some(l => String(l).trim().toLowerCase() === 'blocked')) {
          return { task: target, fromColumn: target.column, changed: false };
        }
        target.labels.push('blocked');
        target.updatedAt = new Date().toISOString();
        target.history = Array.isArray(target.history) ? target.history : [];
        target.history.push({ action: 'blocked', by: movedBy, at: target.updatedAt, detail: 'Marked as blocked' });
        return { task: target, fromColumn: target.column, changed: true, blockedOnly: true };
      }
      if (!data.columns.includes(targetColumn)) {
        throw new Error(`There is no "${targetColumn}" column. Use one of: ${data.columns.join(', ')} (or "blocked" to flag the card).`);
      }

      const from = target.column;
      if (from === targetColumn) return { task: target, fromColumn: from, changed: false };

      target.column = targetColumn;
      target.updatedAt = new Date().toISOString();
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({
        action: 'moved',
        by: movedBy,
        at: target.updatedAt,
        detail: `Moved from "${from}" to "${targetColumn}"`
      });
      // A finished card is no longer stuck: clear the blocked flag so it stops showing in Needs You
      if (targetColumn === 'done' && Array.isArray(target.labels) && target.labels.some(l => String(l).trim().toLowerCase() === 'blocked')) {
        target.labels = target.labels.filter(l => String(l).trim().toLowerCase() !== 'blocked');
        target.history.push({ action: 'unblocked', by: movedBy, at: target.updatedAt, detail: 'Blocked flag cleared (card is done)' });
      }
      return { task: target, fromColumn: from, changed: true };
    });

    if (!changed) return task; // no-op
    if (blockedOnly) {
      this._broadcast('BOARD_TASK_UPDATED', { task });
      this._log('INFO', 'BOARD_TASK_BLOCKED', `Board task ${task.id} marked blocked by ${movedBy}`);
      return task;
    }

    this._broadcast('BOARD_TASK_MOVED', { task, fromColumn, toColumn: targetColumn });
    this._log('INFO', 'BOARD_TASK_MOVED', `Board task ${task.id} moved "${fromColumn}" → "${targetColumn}" by ${movedBy}`);

    return task;
  }

  /**
   * Add a comment to a task.
   */
  addComment(taskId, text, author = 'System') {
    if (!text || !text.trim()) throw new Error('Comment text is required');

    const { comment, task } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);

      const created = {
        id: `C${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
        author,
        text: text.trim(),
        createdAt: new Date().toISOString()
      };
      target.comments = Array.isArray(target.comments) ? target.comments : [];
      target.comments.push(created);
      target.updatedAt = created.createdAt;
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({
        action: 'commented',
        by: author,
        at: created.createdAt,
        detail: text.trim().substring(0, 120)
      });
      return { comment: created, task: target };
    });

    this._broadcast('BOARD_TASK_COMMENT', { taskId: task.id, comment });
    this._log('INFO', 'BOARD_TASK_COMMENT', `Comment on ${task.id} by ${author}`);

    return comment;
  }

  // ─── Code links and evidence (Phase 4) ──────────────────────────
  // These only store what people set. Nothing here runs git; the broker's git checker reads these fields.

  /**
   * Link (or unlink with '') a Git branch to a card.
   * @returns {{task: Object, hint: string|null}} hint is a naming tip when the branch name does not contain the card id
   */
  linkBranch(taskId, branch, linkedBy = 'System') {
    const name = normalizeBranchInput(branch); // throws a plain message for an unsafe name
    const { task, changed } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);
      if ((target.branch || null) === name) return { task: target, changed: false }; // same value: nothing to record
      target.branch = name;
      target.updatedAt = new Date().toISOString();
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({ action: 'linked', by: linkedBy, at: target.updatedAt, detail: name ? `Branch: ${name}` : 'Branch unlinked' });
      return { task: target, changed: true };
    });

    if (changed) {
      this._broadcast('BOARD_TASK_UPDATED', { task });
      this._log('INFO', 'BOARD_TASK_UPDATED', `Board task ${task.id}: branch ${name ? 'linked' : 'unlinked'} by ${linkedBy}`);
    }
    const hint = name && parseCardId(name) !== taskId
      ? 'Tip: name branches like claude/BT-12-short-name so they are found automatically.'
      : null;
    return { task, hint };
  }

  /**
   * Link (or unlink with '') the pull request of a card.
   * @param {string[]} [prHosts] allowed PR hosts (config.git.prHosts); defaults to github.com
   * @returns {Object} the task
   */
  linkPr(taskId, prUrl, linkedBy = 'System', prHosts) {
    const url = normalizePrUrl(prUrl, Array.isArray(prHosts) ? prHosts : undefined); // throws a plain message for a bad link
    const { task, changed } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);
      if ((target.prUrl || null) === url) return { task: target, changed: false };
      target.prUrl = url;
      target.updatedAt = new Date().toISOString();
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({ action: 'linked', by: linkedBy, at: target.updatedAt, detail: url ? `Pull request: ${url}` : 'Pull request unlinked' });
      return { task: target, changed: true };
    });

    if (changed) {
      this._broadcast('BOARD_TASK_UPDATED', { task });
      this._log('INFO', 'BOARD_TASK_UPDATED', `Board task ${task.id}: pull request ${url ? 'linked' : 'unlinked'} by ${linkedBy}`);
    }
    return task;
  }

  /**
   * Add a piece of evidence (how it was tested, a commit, a link...) to a card.
   * @param {{kind: string, text: string, url?: string}} evidence
   * @returns {Object} the task
   */
  addEvidence(taskId, { kind, text, url } = {}, addedBy = 'System') {
    if (!EVIDENCE_KINDS.includes(kind)) throw new Error(`Evidence kind must be one of: ${EVIDENCE_KINDS.join(', ')}.`);
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (cleanText.length < 1 || cleanText.length > 500) throw new Error('Evidence text must be 1 to 500 characters.');
    const cleanUrl = normalizeEvidenceUrl(url); // throws a plain message for a bad link

    const { task } = this._mutate((data) => {
      const target = data.tasks.find(t => t.id === taskId);
      if (!target) throw new Error(`Task '${taskId}' not found`);
      target.evidence = Array.isArray(target.evidence) ? target.evidence : [];
      if (target.evidence.length >= MAX_EVIDENCE) throw new Error('This card already has 20 pieces of evidence.');
      const at = new Date().toISOString();
      target.evidence.push({ kind, text: cleanText, ...(cleanUrl ? { url: cleanUrl } : {}), by: addedBy, at });
      target.updatedAt = at;
      target.history = Array.isArray(target.history) ? target.history : [];
      target.history.push({ action: 'evidence', by: addedBy, at, detail: `${kind}: ${cleanText.slice(0, 120)}` });
      return { task: target };
    });

    this._broadcast('BOARD_TASK_UPDATED', { task });
    // Only the kind is logged: evidence text is free text
    this._log('INFO', 'BOARD_TASK_UPDATED', `Board task ${task.id}: ${kind} evidence added by ${addedBy}`);
    return task;
  }

  /**
   * Delete a board task.
   */
  deleteTask(taskId, deletedBy = 'System') {
    const { removed } = this._mutate((data) => {
      const idx = data.tasks.findIndex(t => t.id === taskId);
      if (idx === -1) throw new Error(`Task '${taskId}' not found`);
      // nextId is left as is, so the deleted id is never reissued
      return { removed: data.tasks.splice(idx, 1)[0] };
    });

    this._broadcast('BOARD_TASK_DELETED', { taskId, task: removed });
    this._log('WARN', 'BOARD_TASK_DELETED', `Board task ${taskId} deleted by ${deletedBy}`);

    return removed;
  }

  // ─── Bulk Operations ────────────────────────────────────────────

  /**
   * Create multiple tasks at once (e.g., Lead submitting a task list).
   */
  createBulk(taskList, createdBy = 'Lead') {
    const created = [];
    for (const item of taskList) {
      const task = this.createTask({ ...item, createdBy });
      created.push(task);
    }
    return created;
  }

  // ─── Column Management ──────────────────────────────────────────

  getColumns() {
    return [...this._refresh().columns];
  }

  // ─── Helpers ────────────────────────────────────────────────────

  _broadcast(eventType, data) {
    try {
      this.onEvent(eventType, data);
    } catch (_) {}
  }

  _log(level, type, summary) {
    if (this.logger) {
      try {
        this.logger.log({ level, type, summary, ...(this.projectId ? { project: this.projectId } : {}) });
      } catch (_) {}
    }
  }
}

module.exports = BoardDomainService;
