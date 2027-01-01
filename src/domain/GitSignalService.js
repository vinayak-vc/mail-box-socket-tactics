/**
 * GitSignalService.js
 * Read-only view of a project's code folder: which branch and pull request belongs
 * to which board card, whether the branch exists and whether it is merged.
 *
 * Rules (Phase 4):
 * - Runs only from the broker's background timer, one instance per project.
 * - Results live only in memory (getCached); nothing is written to board.json.
 * - git/gh run through execFile with an args array (no shell), hidden window,
 *   timeouts and a 1 MB output cap. Never `status`, never `fetch`.
 * - Never logs stdout or tokens. stderr is trimmed to one line and credentials masked.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { parseCardId } = require('./GitLinks');
const ProjectCreator = require('../config/ProjectCreator');

const GIT_TIMEOUT_MS = 10000;
const GH_TIMEOUT_MS = 20000;
const MAX_BUFFER = 1024 * 1024;
const MAX_BRANCHES = 200;
const BASE_CANDIDATES = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];

// Environment for every call: no prompts, no lock files, plain English output, no colors.
const SAFE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  NO_COLOR: '1'
};

// Plain sentences shown to the owner (exact wording from the spec).
const REASONS = {
  noFolder: "Set this project's code folder to see branches and pull requests.",
  notFound: (dir) => `The code folder ${dir} was not found.`,
  noGit: 'Git is not installed on this computer, so branches cannot be shown.',
  dubious: 'Git does not trust this folder because it belongs to another Windows user.',
  notRepo: 'The code folder is not a Git project.',
  noBase: 'No main branch found in the code folder.',
  // Not in the spec: a hung git would otherwise be reported as "not a Git project".
  timeout: 'Git took too long to answer, so branches cannot be shown.',
  tooMany: 'The code folder has too many branches to show here.'
};

/** Default runner: execFile without a shell. Resolves {stdout, stderr}; rejects with err.code / err.stderr. */
function defaultRun(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, opts, (err, stdout, stderr) => {
      if (err) { err.stderr = err.stderr || stderr; return reject(err); }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** One line, at most 200 chars, with "https://user:token@" masked. Safe to log. */
function cleanStderr(stderr) {
  const line = String(stderr || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  return line.replace(/https?:\/\/[^@\s]+@/gi, 'https://***@').slice(0, 200);
}

function isTimeout(err) {
  return !!(err && (err.killed || err.code === 'ETIMEDOUT'));
}

/** Maps a failed git call to one of the plain sentences. */
function gitFailureReason(err) {
  if (err && err.code === 'ENOENT') return REASONS.noGit;
  if (isTimeout(err)) return REASONS.timeout;
  if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return REASONS.tooMany;
  if (/dubious ownership/i.test(String((err && err.stderr) || ''))) return REASONS.dubious;
  return REASONS.notRepo;
}

/** True when the code folder exists (ProjectCreator.assertExistingDirectory when exported, else a plain fs check). */
function folderExists(dir) {
  try {
    if (typeof ProjectCreator.assertExistingDirectory === 'function') {
      ProjectCreator.assertExistingDirectory(dir, 'Code folder');
      return true;
    }
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
  } catch (_) {
    return false;
  }
}

/** "refs/heads/x" -> "x", "refs/remotes/origin/x" -> "x" (the branch name without the remote). */
function shortName(ref) {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
  const m = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
  return m ? m[1] : ref;
}

class GitSignalService {
  /**
   * @param {object} o
   * @param {string} o.projectId
   * @param {string|null} o.workingDir  the project's code folder
   * @param {Function} o.getBoard       () => board ({tasks}) or a task array
   * @param {object} [o.config]         { gh: boolean, prIntervalMinutes: number }
   * @param {object} [o.logger]         ActivityLogger-like: log({level,type,project,summary,details})
   * @param {Function} [o.broadcast]    (event, data) => void
   * @param {Function} [o.run]          injectable (file, args, opts) => Promise<{stdout, stderr}>
   */
  constructor({ projectId, workingDir, getBoard, config = {}, logger = null, broadcast = null, run = null } = {}) {
    this.projectId = projectId;
    this.workingDir = workingDir || null;
    this.getBoard = typeof getBoard === 'function' ? getBoard : () => ({ tasks: [] });
    this.ghEnabled = config.gh !== false;
    this.prIntervalMs = Math.max(1, Number(config.prIntervalMinutes) || 10) * 60000;
    this.logger = logger;
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {};
    this.run = typeof run === 'function' ? run : defaultRun;

    this._cache = { at: null, ok: false, reason: null, base: null, gh: this.ghEnabled ? 'unavailable' : 'off', cards: {} };
    this._inFlight = null;
    this._stopped = false;
    this._abort = new AbortController();   // stop() aborts any running child process
    // 'unknown' until gh has run once, so nobody is told "gh is needed" before it was even tried
    this._gh = { state: this.ghEnabled ? 'unknown' : 'off', prs: [], lastRunAt: 0 };
    this._lastState = null;                // 'ok' | reason text, for "log once per state change"
  }

  /** Last result. Synchronous, never touches git. */
  getCached() {
    return this._cache;
  }

  /** Kills any running git/gh call and prevents further refreshes. */
  stop() {
    this._stopped = true;
    try { this._abort.abort(); } catch (_) { /* already aborted */ }
  }

  /** Refreshes the cache. Overlapping calls share one run. Never rejects. */
  refresh() {
    if (this._stopped) return Promise.resolve(this._cache);
    if (this._inFlight) return this._inFlight;
    this._inFlight = this._refresh()
      .catch(() => this._finish({ ok: false, reason: REASONS.notRepo }, null))
      .then(() => this._cache)
      .finally(() => { this._inFlight = null; });
    return this._inFlight;
  }

  // Runs one command with the safe options. cwd is the code folder.
  _exec(file, args, timeout, cwd) {
    return this.run(file, args, {
      cwd,
      timeout,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      shell: false,
      signal: this._abort.signal,
      env: { ...process.env, ...SAFE_ENV }
    });
  }

  async _refresh() {
    // 1. The code folder
    const dir = this.workingDir;
    if (!dir) return this._finish({ ok: false, reason: REASONS.noFolder }, null, { silent: true });
    if (!folderExists(dir)) return this._finish({ ok: false, reason: REASONS.notFound(dir) }, null);

    // 2. Is it a git project?
    let top;
    try {
      const r = await this._exec('git', ['--no-pager', 'rev-parse', '--show-toplevel'], GIT_TIMEOUT_MS, dir);
      top = String(r.stdout).trim() || dir;
    } catch (err) {
      return this._finish({ ok: false, reason: gitFailureReason(err) }, err);
    }

    // 3. All branches with their last commit time
    let refs;
    try {
      const r = await this._exec('git', ['--no-pager', 'for-each-ref', '--format=%(refname)%09%(committerdate:unix)%09%(objectname)', 'refs/heads', 'refs/remotes'], GIT_TIMEOUT_MS, top);
      refs = String(r.stdout).split(/\r?\n/).map(line => {
        const [ref, unix, sha] = line.split('\t');
        return { ref: (ref || '').trim(), at: Number(unix) || 0, sha: (sha || '').trim() || null };
      }).filter(x => x.ref && !x.ref.endsWith('/HEAD'));
    } catch (err) {
      return this._finish({ ok: false, reason: gitFailureReason(err) }, err);
    }
    const refSet = new Set(refs.map(r => r.ref));
    const baseRef = BASE_CANDIDATES.find(r => refSet.has(r));
    if (!baseRef) return this._finish({ ok: false, reason: REASONS.noBase }, null);
    const base = baseRef.replace(/^refs\/(heads|remotes)\//, ''); // 'origin/main' or 'main'

    // 5. Which refs are merged into the base (run before matching; matching needs it)
    let merged;
    try {
      const r = await this._exec('git', ['--no-pager', 'for-each-ref', '--merged', baseRef, '--format=%(refname)', 'refs/heads', 'refs/remotes'], GIT_TIMEOUT_MS, top);
      merged = new Set(String(r.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    } catch (err) {
      return this._finish({ ok: false, reason: gitFailureReason(err) }, err);
    }

    // Commits on the base's own line (first parents). A merged branch whose tip is one of them adds no work of its own:
    // typically a branch just cut from main with no commits yet. Not knowing this is not an error (the set stays empty).
    let baseLine = new Set();
    try {
      const r = await this._exec('git', ['--no-pager', 'rev-list', '--first-parent', '--max-count=5000', baseRef], GIT_TIMEOUT_MS, top);
      baseLine = new Set(String(r.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    } catch (_) { /* keep the plain merged flag */ }

    // Group local and remote copies of one branch by name (de-duplication).
    const groups = new Map();
    for (const r of refs) {
      const name = shortName(r.ref);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(r);
    }
    const describe = (name) => {
      const copies = groups.get(name);
      if (!copies) return { exists: false, merged: false, mergedWork: false, lastCommitAt: null };
      const newest = Math.max(...copies.map(c => c.at));
      const isMerged = copies.every(c => merged.has(c.ref));   // merged only if no copy has unmerged work
      return {
        exists: true,
        merged: isMerged,
        // merged AND it had commits of its own: only this means "the work for this card is merged"
        mergedWork: isMerged && copies.some(c => !(c.sha && baseLine.has(c.sha))),
        lastCommitAt: newest ? new Date(newest * 1000).toISOString() : null
      };
    };

    // Card id -> newest branch whose name carries it (built once: cards x branches would block the broker on big repos)
    const foundById = new Map();
    for (const [name, copies] of groups) {
      const id = parseCardId(name);
      if (!id) continue;
      const at = Math.max(...copies.map(c => c.at));
      const best = foundById.get(id);
      if (!best || at > best.at) foundById.set(id, { name, at });
    }

    // 6. Pull requests from gh (at most every prIntervalMinutes; last good list is kept)
    await this._refreshPrs(top);

    // 4. Match branches and pull requests to cards
    const board = await this.getBoard();
    const tasks = Array.isArray(board) ? board : (board && Array.isArray(board.tasks) ? board.tasks : []);
    const cards = {};
    let branchCount = 0;
    for (const card of tasks) {
      if (!card || typeof card.id !== 'string') continue;
      const labels = Array.isArray(card.labels) ? card.labels.map(l => String(l).toLowerCase()) : [];
      if (labels.includes('archive')) continue;

      let entry = null;
      if (branchCount < MAX_BRANCHES) {
        if (typeof card.branch === 'string' && card.branch) {
          // Linked by an agent or the owner: looked up in the ref list only, never passed to git.
          entry = { branch: card.branch, source: 'linked', ...describe(card.branch) };
        } else {
          // Found by name: the newest branch whose name carries this card id.
          const best = foundById.get(card.id);
          if (best) entry = { branch: best.name, source: 'found', ...describe(best.name) };
        }
        if (entry) branchCount++;
      }

      const pr = this._matchPr(card);
      if (!entry && !pr) continue;
      cards[card.id] = { ...(entry || { branch: null, source: null, exists: false, merged: false, mergedWork: false, lastCommitAt: null }), pr };
    }

    return this._finish({ ok: true, reason: null, base, cards }, null);
  }

  // Runs `gh pr list` when due. ENOENT -> 'missing'; any other failure -> 'unavailable'.
  async _refreshPrs(cwd) {
    if (!this.ghEnabled) { this._gh.state = 'off'; return; }
    const now = Date.now();
    if (this._gh.lastRunAt && now - this._gh.lastRunAt < this.prIntervalMs) return;
    this._gh.lastRunAt = now;
    try {
      const r = await this._exec('gh', ['pr', 'list', '--state', 'all', '--limit', '100', '--json', 'number,url,state,headRefName,isDraft,reviewDecision,title'], GH_TIMEOUT_MS, cwd);
      const list = JSON.parse(String(r.stdout || '[]'));
      this._gh.prs = Array.isArray(list) ? list : [];
      this._gh.state = 'ok';
    } catch (err) {
      this._gh.state = err && err.code === 'ENOENT' ? 'missing' : 'unavailable';
      // keep this._gh.prs: the last good result stays until the next successful run
    }
  }

  // PR for a card: linked url first, then branch name, then a title starting "[BT-n]".
  _matchPr(card) {
    const prs = this._gh.prs;
    if (!prs.length) return null;
    const linked = typeof card.prUrl === 'string' && card.prUrl ? card.prUrl.toLowerCase() : null;
    const byTitle = (p) => {
      const m = /^\s*\[BT-0*(\d+)\]/i.exec(String(p.title || ''));
      return m ? `BT-${m[1]}` === card.id : false;
    };
    const p = (linked && prs.find(x => String(x.url || '').toLowerCase() === linked))
      || prs.find(x => parseCardId(String(x.headRefName || '')) === card.id)
      || prs.find(byTitle);
    if (!p) return null;
    const state = String(p.state || '').toLowerCase();
    return {
      url: String(p.url || ''),
      number: Number(p.number) || null,
      state: state === 'merged' || state === 'closed' ? state : 'open',
      isDraft: !!p.isDraft,
      reviewDecision: p.reviewDecision || null
    };
  }

  // 7. Store the result, broadcast when it changed, log once per state change.
  _finish({ ok, reason, base = null, cards = {} }, err, { silent = false } = {}) {
    const next = { at: new Date().toISOString(), ok, reason, base, gh: this._gh.state, cards };
    const changed = JSON.stringify({ ...next, at: null }) !== JSON.stringify({ ...this._cache, at: null });
    this._cache = next;
    if (this._stopped) return;

    const state = ok ? 'ok' : reason;
    if (state !== this._lastState) {
      const wasFailing = this._lastState !== null && this._lastState !== 'ok';
      this._lastState = state;
      if (!ok && !silent) {
        const stderr = err ? cleanStderr(err.stderr) : '';
        this._log('WARN', 'GIT_SIGNALS_UNAVAILABLE', `Branches for '${this.projectId}' unavailable: ${reason}`, stderr ? { stderr } : undefined);
      } else if (ok && wasFailing) {
        this._log('INFO', 'GIT_SIGNALS_OK', `Branches for '${this.projectId}' are available again.`);
      }
    }
    if (changed) {
      try { this.broadcast('GIT_SIGNALS_UPDATED', { project: this.projectId }); } catch (_) { /* a dashboard problem must not break refresh */ }
    }
  }

  _log(level, type, summary, details) {
    try {
      if (this.logger && typeof this.logger.log === 'function') {
        this.logger.log({ level, type, project: this.projectId, summary, ...(details ? { details } : {}) });
      }
    } catch (_) { /* logging must never break refresh */ }
  }
}

module.exports = { GitSignalService, cleanStderr, REASONS };
