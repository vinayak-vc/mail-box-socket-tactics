/**
 * AgentKeyStore: one secret key per agent on each joining computer ("computer keys").
 *  - The plaintext key ('msk_...') is returned once by create/rotate and never stored or logged.
 *  - Only the sha256 of each key is saved, in agent_keys.json (written atomically).
 *  - A corrupt file is moved aside and the store starts empty (fails closed).
 *  - A failed save throws and leaves memory unchanged, so a key never lives in memory only.
 */
const fs = require('fs');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../domain/FileLock');

const AGENTS = ['Claude', 'Codex', 'Antigravity'];
const SLUG_RE = /^[A-Za-z][A-Za-z0-9]{0,19}$/;
const KEY_PREFIX = 'msk_';
const MAX_KEY_LENGTH = 100;
const CORRUPT_PROBLEM = 'Computer keys could not be read. Add the computers again.';
const READ_ONLY_ERROR = "MailSocket can't save computer keys on this install (the data folder is read-only).";

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

/** 'Claude', 'claude' -> 'Claude'; anything else -> null. */
function canonicalAgent(agent) {
  const a = String(agent || '').trim().toLowerCase();
  return AGENTS.find(x => x.toLowerCase() === a) || null;
}

/** 'Office laptop' -> 'Officelaptop'; null when it is not letters/numbers starting with a letter. */
function slugFor(label) {
  let raw = String(label || '').replace(/[^A-Za-z0-9]/g, '');
  // names must start with a letter (so they never look like worker ids): "28" becomes "Pc28"
  if (/^[0-9]/.test(raw)) raw = `Pc${raw}`;
  if (!SLUG_RE.test(raw)) return null;
  return raw[0].toUpperCase() + raw.slice(1).toLowerCase();
}

/** ('claude', 'Office laptop') -> 'Claude-Officelaptop'; null when either part is invalid. */
function instanceIdFor(agent, label) {
  const a = canonicalAgent(agent);
  const s = slugFor(label);
  return a && s ? `${a}-${s}` : null;
}

/** Entry as shown to callers: never includes the hash. */
function publicEntry(e) {
  return { id: e.id, agent: e.agent, label: e.label, createdAt: e.createdAt, rotatedAt: e.rotatedAt, lastSeenAt: e.lastSeenAt || null };
}

function newKey() {
  return KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
}

class AgentKeyStore {
  constructor({ filePath, logger } = {}) {
    if (!filePath) throw new Error('AgentKeyStore needs a filePath');
    this.filePath = filePath;
    this.logger = logger || null;
    this.problem = null;
    this.entries = new Map();   // id lower -> entry (with tokenHash)
    this.byHash = new Map();    // tokenHash -> entry
    this._load();
  }

  // ---- loading and saving ----

  _load() {
    let text;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;          // no file yet = empty store
      return this._corrupt(`could not read the file (${err.code || 'error'})`);
    }
    try {
      const data = JSON.parse(text);
      if (!data || data.version !== 1 || !data.keys || typeof data.keys !== 'object') throw new Error('unexpected format');
      for (const e of Object.values(data.keys)) {
        if (!e || typeof e.id !== 'string' || typeof e.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(e.tokenHash) || !canonicalAgent(e.agent)) {
          throw new Error('bad entry');
        }
        this._put({ id: e.id, agent: canonicalAgent(e.agent), label: String(e.label || ''), tokenHash: e.tokenHash, createdAt: e.createdAt || null, rotatedAt: e.rotatedAt || null });
      }
    } catch (err) {
      this.entries.clear();
      this.byHash.clear();
      this._corrupt(err.message);
    }
  }

  /** Move the unreadable file aside, start empty and remember the problem for the dashboard. */
  _corrupt(reason) {
    const aside = `${this.filePath}.bad-${Date.now()}`;
    try { fs.renameSync(this.filePath, aside); } catch (_) {}
    this.problem = CORRUPT_PROBLEM;
    if (this.logger && typeof this.logger.log === 'function') {
      try {
        this.logger.log({ level: 'ERROR', type: 'AGENT_KEYS_CORRUPT', summary: `Computer keys file could not be read (${reason}); moved aside and starting empty.` });
      } catch (_) {}
    }
  }

  _put(entry) {
    this.entries.set(entry.id.toLowerCase(), entry);
    this.byHash.set(entry.tokenHash, entry);
  }

  /**
   * Save a proposed set of entries (Map id lower -> entry). Memory is only replaced after the
   * file is written, so a failed save changes nothing.
   */
  _commit(next) {
    const keys = {};
    for (const [k, e] of next) {
      keys[k] = { id: e.id, agent: e.agent, label: e.label, tokenHash: e.tokenHash, createdAt: e.createdAt, rotatedAt: e.rotatedAt };
    }
    try {
      writeJsonAtomicSync(this.filePath, { version: 1, keys });
    } catch (_) {
      throw new Error(READ_ONLY_ERROR);
    }
    // Keep in-memory lastSeenAt across the swap.
    const seen = new Map(Array.from(this.entries, ([k, e]) => [k, e.lastSeenAt]));
    this.entries.clear();
    this.byHash.clear();
    for (const [k, e] of next) {
      if (seen.get(k)) e.lastSeenAt = seen.get(k);
      this._put(e);
    }
  }

  /** Check one agent + label and build its entry (not saved). Throws a plain-language error. */
  _prepare(agent, label, pending) {
    const name = String(label || '').trim();
    if (!name || name.length > 40) throw new Error('Give the computer a name of 1 to 40 characters.');
    const a = canonicalAgent(agent);
    if (!a) throw new Error('Pick Claude, Codex or Antigravity.');
    const slug = slugFor(name);
    if (!slug) throw new Error('Use letters and numbers only, starting with a letter.');
    if (slug.toLowerCase() === 'host') throw new Error('That name is reserved.');
    const id = `${a}-${slug}`;
    const existing = this.entries.get(id.toLowerCase()) || (pending && pending.get(id.toLowerCase()));
    if (existing) throw new Error(`You already have ${a} on ${existing.label}.`);
    const key = newKey();
    const entry = { id, agent: a, label: name, tokenHash: sha256Hex(key), createdAt: new Date().toISOString(), rotatedAt: null };
    return { entry, key };
  }

  // ---- public API ----

  /** Add one key. Returns { entry, key }; the key is shown only this once. */
  create({ agent, label } = {}) {
    const made = this._prepare(agent, label);
    const next = new Map(this.entries);
    next.set(made.entry.id.toLowerCase(), made.entry);
    this._commit(next);
    return { entry: publicEntry(made.entry), key: made.key };
  }

  /** Add one key per ticked agent for the same computer. All or nothing. */
  createMany({ label, agents } = {}) {
    if (!Array.isArray(agents) || agents.length === 0) throw new Error('Tick at least one agent.');
    const pending = new Map();
    const made = [];
    for (const agent of agents) {
      const m = this._prepare(agent, label, pending);   // throws before anything is saved
      pending.set(m.entry.id.toLowerCase(), m.entry);
      made.push(m);
    }
    const next = new Map(this.entries);
    for (const [k, e] of pending) next.set(k, e);
    this._commit(next);
    return { computer: String(label).trim(), keys: made.map(m => ({ id: m.entry.id, agent: m.entry.agent, key: m.key })) };
  }

  /** Replace a key; the old one stops working at once. Returns { entry, key }. */
  rotate(id) {
    const old = this.entries.get(String(id || '').toLowerCase());
    if (!old) throw new Error(`There is no computer key called ${id}.`);
    const key = newKey();
    const entry = { ...old, tokenHash: sha256Hex(key), rotatedAt: new Date().toISOString() };
    const next = new Map(this.entries);
    next.set(old.id.toLowerCase(), entry);
    this._commit(next);
    return { entry: publicEntry(entry), key };
  }

  /** Revoke a key. Returns true when something was removed. */
  remove(id) {
    const k = String(id || '').toLowerCase();
    if (!this.entries.has(k)) return false;
    const next = new Map(this.entries);
    next.delete(k);
    this._commit(next);
    return true;
  }

  /** Token -> entry (without hash) or null. */
  verify(token) {
    if (typeof token !== 'string' || !token.startsWith(KEY_PREFIX) || token.length > MAX_KEY_LENGTH) return null;
    const hash = sha256Hex(token);
    const entry = this.byHash.get(hash);
    return entry && safeEqualHex(entry.tokenHash, hash) ? publicEntry(entry) : null;
  }

  list() {
    return Array.from(this.entries.values(), publicEntry);
  }

  get(id) {
    const e = this.entries.get(String(id || '').toLowerCase());
    return e ? publicEntry(e) : null;
  }

  isActive(id) {
    return this.entries.has(String(id || '').toLowerCase());
  }

  /** Remember when this computer was last seen (memory only). */
  touch(id) {
    const e = this.entries.get(String(id || '').toLowerCase());
    if (e) e.lastSeenAt = new Date().toISOString();
  }
}

AgentKeyStore.slugFor = slugFor;
AgentKeyStore.instanceIdFor = instanceIdFor;
AgentKeyStore.AGENTS = AGENTS;

module.exports = AgentKeyStore;
