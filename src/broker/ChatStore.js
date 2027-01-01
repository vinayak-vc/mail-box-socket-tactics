/**
 * ChatStore.js
 * The Room chat and one-to-one chats. Only the host keeps a copy: <data>/chat.json.
 *
 *   message = { id, at, from, fromName, fromHouse, to, text }   to: null = the whole Room, else a member id
 *   - ids always increase (never reused, also after old messages are dropped)
 *   - at most MAX_MESSAGES are kept (the oldest go first)
 *   - text is 1..MAX_TEXT characters after trimming
 *   - each member may send RATE_LIMIT messages per minute (kept in memory)
 *   - Room messages are seen by every member; a one-to-one message only by the two people in it
 *
 * The file also remembers the house and character each joined computer last told the host (shown in the members list).
 * Writes are atomic (a reader sees the old or the new file, never half of one).
 */

const fs = require('fs');
const { writeJsonAtomicSync } = require('../domain/FileLock');

const MAX_MESSAGES = 2000;
const MAX_TEXT = 2000;
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_PAGE = 200;

/** An Error the HTTP layer turns into a plain answer with this status */
function httpError(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}

class ChatStore {
  constructor({ filePath, now, logger } = {}) {
    if (!filePath) throw new Error('ChatStore needs a file path');
    this.filePath = filePath;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.logger = logger || null;
    this.problem = null;
    this.sent = new Map(); // member -> send times (ms) in the last minute, for the rate limit
    this._load();
  }

  _load() {
    this.data = { version: 1, nextId: 1, messages: [], profiles: {} };
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.problem = `The chat history could not be read (${err.code || err.message}).`;
      return;
    }
    try {
      const json = JSON.parse(raw.replace(/^\uFEFF/, '') || '{}');
      const messages = Array.isArray(json.messages) ? json.messages.filter(m => m && Number.isInteger(m.id) && typeof m.text === 'string') : [];
      const maxId = messages.reduce((n, m) => Math.max(n, m.id), 0);
      this.data = {
        version: 1,
        nextId: Math.max(Number.isInteger(json.nextId) ? json.nextId : 1, maxId + 1),
        messages: messages.slice(-MAX_MESSAGES),
        profiles: json.profiles && typeof json.profiles === 'object' && !Array.isArray(json.profiles) ? json.profiles : {}
      };
    } catch (_) {
      // a damaged file is not fatal: start an empty history; the damaged file is replaced on the next message
      this.problem = 'The chat history file was damaged, so the chat started empty.';
      console.warn(`[ChatStore] ${this.problem} (${this.filePath})`);
    }
  }

  _save() {
    writeJsonAtomicSync(this.filePath, this.data);
  }

  /** Throws 429 when this member sent RATE_LIMIT messages in the last minute; otherwise counts this one */
  _checkRate(member) {
    const t = this.now();
    const recent = (this.sent.get(member) || []).filter(x => t - x < RATE_WINDOW_MS);
    if (recent.length >= RATE_LIMIT) {
      this.sent.set(member, recent);
      throw httpError(429, 'You are sending messages too fast. Wait a minute and try again.');
    }
    recent.push(t);
    this.sent.set(member, recent);
  }

  /**
   * Adds a message. `from` and `to` are member ids the caller has already checked (to: null = the Room).
   * Returns the saved message.
   */
  add({ from, fromName, fromHouse = null, to = null, text }) {
    if (typeof text !== 'string') throw httpError(400, 'Write a message first.');
    const clean = text.trim();
    if (!clean) throw httpError(400, 'Write a message first.');
    if (clean.length > MAX_TEXT) throw httpError(400, `A message can be at most ${MAX_TEXT} characters (this one has ${clean.length}).`);
    this._checkRate(from);
    const message = {
      id: this.data.nextId,
      at: new Date(this.now()).toISOString(),
      from,
      fromName: String(fromName || from),
      fromHouse: fromHouse || null,
      to: to || null,
      text: clean
    };
    this.data.nextId += 1;
    this.data.messages.push(message);
    if (this.data.messages.length > MAX_MESSAGES) this.data.messages = this.data.messages.slice(-MAX_MESSAGES);
    try {
      this._save();
    } catch (err) {
      // not saved: take it back so what people see matches the file
      this.data.messages.pop();
      this.data.nextId -= 1;
      throw httpError(500, `The message could not be saved on the host (${err.code || err.message}).`);
    }
    this.problem = null;
    return message;
  }

  /** Whether `member` may see this message */
  static visibleTo(message, member) {
    return message.to === null || message.to === undefined || message.from === member || message.to === member;
  }

  /** Messages `member` may see with id > since, the newest MAX_PAGE at most, oldest first */
  listFor(member, since = 0) {
    const after = Number.isFinite(Number(since)) ? Number(since) : 0;
    const out = this.data.messages.filter(m => m.id > after && ChatStore.visibleTo(m, member));
    return out.slice(-MAX_PAGE);
  }

  /** The house and character a joined computer last sent ({ house, character } or null) */
  getProfile(member) {
    const p = this.data.profiles[String(member || '').toLowerCase()];
    return p && p.house && p.character ? { house: p.house, character: p.character } : null;
  }

  /** Remembers a joined computer's house and character (already checked); saved only when it changed */
  setProfile(member, profile) {
    const key = String(member || '').toLowerCase();
    if (!key || !profile) return;
    const old = this.data.profiles[key];
    if (old && old.house === profile.house && old.character === profile.character) return;
    this.data.profiles[key] = { house: profile.house, character: profile.character };
    try {
      this._save();
    } catch (err) {
      // the name still shows until the host restarts
      console.warn(`[ChatStore] Could not save a computer's house and character: ${err.message}`);
    }
  }
}

ChatStore.MAX_MESSAGES = MAX_MESSAGES;
ChatStore.MAX_TEXT = MAX_TEXT;
ChatStore.RATE_LIMIT = RATE_LIMIT;
ChatStore.MAX_PAGE = MAX_PAGE;

module.exports = ChatStore;
