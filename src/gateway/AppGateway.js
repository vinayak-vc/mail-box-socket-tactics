/**
 * AppGateway.js
 * Lets an APPLICATION (a game, a web app, a tool) ask an AI a question over the broker socket and get
 * the answer back on the same socket. Two stores live here:
 *
 *  - the apps: name + token hash (the token itself is shown once when the app is created, never stored);
 *  - the requests: a registry with states queued -> picked -> answered | failed | expired.
 *
 * App traffic is deliberately NOT part of the agent mailbox: no MSG ids, no loop detector, no Needs You.
 * Only the broker process changes this registry (responders reach it over HTTP), so claiming a request is
 * atomic without extra locking. The registry is persisted with an atomic write so a restart keeps queued
 * requests. Nothing here talks to a socket: the broker listens to the 'queued' and 'settled' events.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { writeJsonAtomicSync } = require('../domain/FileLock');

const APP_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const TERMINAL = new Set(['answered', 'failed', 'expired']);

const DEFAULT_LIMITS = {
  maxPayloadBytes: 64 * 1024,
  requestsPerMinute: 10,
  maxInFlight: 5,
  pickupTimeoutMs: 30 * 1000,
  replyTimeoutMs: 120 * 1000,
  ttlMs: 24 * 60 * 60 * 1000,
  maxRecords: 500
};

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

function normalizeAppName(name) {
  const n = String(name || '').trim().toLowerCase();
  return APP_NAME_RE.test(n) ? n : null;
}

class AppGateway extends EventEmitter {
  /**
   * options: now(), appsPath, requestsPath, limits{}, apps{ name: { token } } (in-memory apps, e.g. from config),
   * env (defaults to process.env; MAILBOX_APP_TOKEN_<NAME> defines an in-memory app)
   */
  constructor(options = {}) {
    super();
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.appsPath = options.appsPath || null;
    this.requestsPath = options.requestsPath || null;
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    this.apps = new Map();      // name -> { name, salt, tokenHash, createdAt, rotatedAt, revokedAt, source, headless }
    this.requests = new Map();  // requestId (scoped as app + ':' + id) -> record
    this.recent = new Map();    // app -> [timestamps] for the per-minute limit
    this._loadApps();
    this._loadMemoryApps(options.apps || {}, options.env || process.env);
    this._loadRequests();
  }

  // ── apps ────────────────────────────────────────────────

  _loadApps() {
    if (!this.appsPath || !fs.existsSync(this.appsPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.appsPath, 'utf8'));
      for (const [name, a] of Object.entries(data.apps || {})) {
        if (normalizeAppName(name) && a && a.tokenHash) this.apps.set(name, { ...a, name, source: 'file' });
      }
    } catch (_) { /* unreadable file: start with no stored apps */ }
  }

  _loadMemoryApps(apps, env) {
    const add = (name, token) => {
      const n = normalizeAppName(name);
      if (!n || !token || this.apps.has(n)) return;
      const salt = crypto.randomBytes(8).toString('hex');
      this.apps.set(n, { name: n, salt, tokenHash: sha256Hex(salt + token), createdAt: new Date(this.now()).toISOString(), revokedAt: null, source: 'config' });
    };
    for (const [name, def] of Object.entries(apps)) add(name, def && def.token);
    for (const [key, value] of Object.entries(env || {})) {
      const m = /^MAILBOX_APP_TOKEN_(.+)$/.exec(key);
      if (m && value) add(m[1].toLowerCase().replace(/_/g, '-'), String(value).trim());
    }
  }

  _saveApps() {
    if (!this.appsPath) return;
    const out = { apps: {} };
    for (const [name, a] of this.apps.entries()) {
      if (a.source !== 'file') continue; // config/env apps live in config, not here
      const { source, ...rest } = a; // eslint-disable-line no-unused-vars
      out.apps[name] = rest;
    }
    writeJsonAtomicSync(this.appsPath, out);
  }

  /** Creates an app and returns its token. The token is shown to the caller once and never stored. */
  createApp(name) {
    const n = normalizeAppName(name);
    if (!n) throw new Error('App name must be 2-32 characters: lowercase letters, digits, - and _');
    if (this.apps.has(n)) throw new Error(`App '${n}' already exists`);
    const token = crypto.randomBytes(32).toString('base64url');
    const salt = crypto.randomBytes(8).toString('hex');
    this.apps.set(n, { name: n, salt, tokenHash: sha256Hex(salt + token), createdAt: new Date(this.now()).toISOString(), rotatedAt: null, revokedAt: null, source: 'file', headless: { enabled: false } });
    this._saveApps();
    return { name: n, token };
  }

  /** New token for an existing app (the old one stops working at once). */
  rotateApp(name) {
    const a = this.apps.get(normalizeAppName(name));
    if (!a) throw new Error(`Unknown app '${name}'`);
    if (a.source !== 'file') throw new Error(`App '${a.name}' is defined in config/env: change its token there`);
    const token = crypto.randomBytes(32).toString('base64url');
    a.salt = crypto.randomBytes(8).toString('hex');
    a.tokenHash = sha256Hex(a.salt + token);
    a.rotatedAt = new Date(this.now()).toISOString();
    a.revokedAt = null;
    this._saveApps();
    return { name: a.name, token };
  }

  revokeApp(name) {
    const a = this.apps.get(normalizeAppName(name));
    if (!a) return false;
    a.revokedAt = new Date(this.now()).toISOString();
    if (a.source === 'file') this._saveApps();
    this.emit('revoked', a.name);
    return true;
  }

  deleteApp(name) {
    const n = normalizeAppName(name);
    const a = this.apps.get(n);
    if (!a) return false;
    this.apps.delete(n);
    if (a.source === 'file') this._saveApps();
    this.emit('revoked', n);
    return true;
  }

  getApp(name) {
    return this.apps.get(normalizeAppName(name)) || null;
  }

  /** Checks an app token. Never throws, never reveals which part was wrong. */
  verifyApp(name, token) {
    const a = this.apps.get(normalizeAppName(name));
    if (!a || a.revokedAt || !token) return false;
    return safeEqualHex(sha256Hex(a.salt + String(token)), a.tokenHash);
  }

  setHeadless(name, patch) {
    const a = this.apps.get(normalizeAppName(name));
    if (!a) throw new Error(`Unknown app '${name}'`);
    a.headless = { ...(a.headless || {}), ...patch };
    if (a.source === 'file') this._saveApps();
    return a.headless;
  }

  /** Apps without any secret field, for lists and the dashboard. */
  listApps() {
    return [...this.apps.values()].map(a => ({
      name: a.name,
      createdAt: a.createdAt,
      rotatedAt: a.rotatedAt || null,
      revokedAt: a.revokedAt || null,
      source: a.source,
      headless: a.headless || { enabled: false }
    }));
  }

  // ── requests ────────────────────────────────────────────

  _loadRequests() {
    if (!this.requestsPath || !fs.existsSync(this.requestsPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.requestsPath, 'utf8'));
      for (const r of data.requests || []) {
        if (r && r.app && r.requestId) this.requests.set(`${r.app}:${r.requestId}`, r);
      }
    } catch (_) { /* unreadable file: start empty */ }
  }

  _saveRequests() {
    if (!this.requestsPath) return;
    try {
      writeJsonAtomicSync(this.requestsPath, { requests: [...this.requests.values()] });
    } catch (_) { /* disk problem must not break live requests */ }
  }

  _inFlight(app) {
    let n = 0;
    for (const r of this.requests.values()) if (r.app === app && !TERMINAL.has(r.state)) n++;
    return n;
  }

  /**
   * Accepts a request from an app. Returns { record, duplicate } or { error: { code, message } }.
   * The same requestId from the same app returns the existing record instead of queueing twice.
   */
  submit(app, req = {}) {
    const key = `${app}:${req.requestId}`;
    const rid = typeof req.requestId === 'string' ? req.requestId : '';
    if (!rid || rid.length > 128) return { error: { code: 'BAD_REQUEST', message: 'requestId must be a string of 1-128 characters' } };
    if (this.requests.has(key)) return { record: this.requests.get(key), duplicate: true };
    if (req.payload === undefined) return { error: { code: 'BAD_REQUEST', message: 'payload is required' } };
    const type = req.type === undefined ? 'chat' : String(req.type);
    if (!type || type.length > 64) return { error: { code: 'BAD_REQUEST', message: 'type must be 1-64 characters' } };

    let size;
    try { size = Buffer.byteLength(JSON.stringify(req.payload), 'utf8'); } catch (_) { return { error: { code: 'BAD_REQUEST', message: 'payload is not valid JSON' } }; }
    if (size > this.limits.maxPayloadBytes) return { error: { code: 'TOO_LARGE', message: `payload is ${size} bytes, the limit is ${this.limits.maxPayloadBytes}` } };

    const nowMs = this.now();
    const stamps = (this.recent.get(app) || []).filter(t => nowMs - t < 60000);
    if (stamps.length >= this.limits.requestsPerMinute) {
      this.recent.set(app, stamps);
      return { error: { code: 'RATE_LIMITED', message: `more than ${this.limits.requestsPerMinute} requests in a minute` } };
    }
    if (this._inFlight(app) >= this.limits.maxInFlight) {
      return { error: { code: 'RATE_LIMITED', message: `${this.limits.maxInFlight} requests are already waiting for an answer` } };
    }
    stamps.push(nowMs);
    this.recent.set(app, stamps);

    const pick = Number(req.pickupTimeoutMs);
    const reply = Number(req.replyTimeoutMs);
    const record = {
      requestId: rid,
      app,
      type,
      payload: req.payload,
      payloadBytes: size,
      state: 'queued',
      createdAt: nowMs,
      pickupTimeoutMs: Number.isFinite(pick) && pick > 0 ? Math.min(pick, 10 * 60 * 1000) : this.limits.pickupTimeoutMs,
      replyTimeoutMs: Number.isFinite(reply) && reply > 0 ? Math.min(reply, 10 * 60 * 1000) : this.limits.replyTimeoutMs,
      pickedBy: null,
      pickedAt: null,
      answeredAt: null,
      answer: null,
      error: null
    };
    this.requests.set(key, record);
    this._trim();
    this._saveRequests();
    this.emit('queued', record);
    return { record, duplicate: false };
  }

  get(app, requestId) {
    return this.requests.get(`${app}:${requestId}`) || null;
  }

  /** Finds a request by id when the caller does not know the app. Returns { record } or { error }. */
  findByRequestId(requestId, app = null) {
    const matches = [...this.requests.values()].filter(r => r.requestId === requestId && (!app || r.app === app));
    if (matches.length === 0) return { error: { code: 'NOT_FOUND', message: 'unknown request' } };
    if (matches.length > 1) return { error: { code: 'AMBIGUOUS', message: 'several apps used this requestId: pass app' } };
    return { record: matches[0] };
  }

  /** Requests for responders / the dashboard, oldest first. filter: { state, app, limit } */
  list(filter = {}) {
    let out = [...this.requests.values()];
    if (filter.state) out = out.filter(r => r.state === filter.state);
    if (filter.app) out = out.filter(r => r.app === filter.app);
    out.sort((a, b) => a.createdAt - b.createdAt);
    return filter.limit ? out.slice(-Number(filter.limit)) : out;
  }

  /** Atomic: only a queued request can be claimed, and only once. */
  claim(app, requestId, agent) {
    const r = this.get(app, requestId);
    if (!r) return { error: { code: 'NOT_FOUND', message: 'unknown request' } };
    if (r.state !== 'queued') return { error: { code: 'NOT_AVAILABLE', message: `request is already ${r.state}${r.pickedBy ? ` (picked by ${r.pickedBy})` : ''}` } };
    r.state = 'picked';
    r.pickedBy = String(agent || 'unknown');
    r.pickedAt = this.now();
    this._saveRequests();
    this.emit('picked', r);
    return { record: r };
  }

  answer(app, requestId, agent, payload) {
    const r = this.get(app, requestId);
    if (!r) return { error: { code: 'NOT_FOUND', message: 'unknown request' } };
    if (r.state !== 'picked') return { error: { code: 'NOT_AVAILABLE', message: `request is ${r.state}, only a picked request can be answered` } };
    if (r.pickedBy !== String(agent || 'unknown')) return { error: { code: 'NOT_YOURS', message: `request was picked by ${r.pickedBy}` } };
    let size;
    try { size = Buffer.byteLength(JSON.stringify(payload === undefined ? null : payload), 'utf8'); } catch (_) { return { error: { code: 'BAD_REQUEST', message: 'answer is not valid JSON' } }; }
    if (size > this.limits.maxPayloadBytes) return { error: { code: 'TOO_LARGE', message: `answer is ${size} bytes, the limit is ${this.limits.maxPayloadBytes}` } };
    r.state = 'answered';
    r.answer = payload === undefined ? null : payload;
    r.answeredAt = this.now();
    this._saveRequests();
    this.emit('settled', r);
    return { record: r };
  }

  fail(app, requestId, agent, code, message) {
    const r = this.get(app, requestId);
    if (!r) return { error: { code: 'NOT_FOUND', message: 'unknown request' } };
    if (TERMINAL.has(r.state)) return { error: { code: 'NOT_AVAILABLE', message: `request is already ${r.state}` } };
    if (r.state === 'picked' && r.pickedBy !== String(agent || 'unknown')) return { error: { code: 'NOT_YOURS', message: `request was picked by ${r.pickedBy}` } };
    r.state = 'failed';
    r.error = { code: String(code || 'RESPONDER_ERROR').slice(0, 40), message: String(message || 'The responder could not answer').slice(0, 300) };
    r.answeredAt = this.now();
    this._saveRequests();
    this.emit('settled', r);
    return { record: r };
  }

  /** Expires requests nobody picked up or nobody answered, and drops old ones. Returns the settled records. */
  sweep(nowMs = this.now()) {
    const settled = [];
    for (const [key, r] of [...this.requests.entries()]) {
      if (r.state === 'queued' && nowMs - r.createdAt >= r.pickupTimeoutMs) {
        r.state = 'expired';
        r.error = { code: 'NO_AGENT_AVAILABLE', message: 'No AI picked up the request in time. Try again later.' };
        r.answeredAt = nowMs;
        settled.push(r);
      } else if (r.state === 'picked' && nowMs - r.pickedAt >= r.replyTimeoutMs) {
        r.state = 'expired';
        r.error = { code: 'TIMEOUT', message: 'The AI picked up the request but did not answer in time.' };
        r.answeredAt = nowMs;
        settled.push(r);
      } else if (TERMINAL.has(r.state) && nowMs - (r.answeredAt || r.createdAt) > this.limits.ttlMs) {
        this.requests.delete(key);
      }
    }
    if (settled.length) {
      this._saveRequests();
      for (const r of settled) this.emit('settled', r);
    }
    return settled;
  }

  _trim() {
    if (this.requests.size <= this.limits.maxRecords) return;
    const done = [...this.requests.entries()].filter(([, r]) => TERMINAL.has(r.state)).sort((a, b) => (a[1].answeredAt || 0) - (b[1].answeredAt || 0));
    while (this.requests.size > this.limits.maxRecords && done.length) this.requests.delete(done.shift()[0]);
  }

  /** Counts per app for the dashboard. */
  stats() {
    const out = {};
    for (const r of this.requests.values()) {
      const s = out[r.app] || (out[r.app] = { queued: 0, picked: 0, answered: 0, failed: 0, expired: 0, lastAnsweredAt: null });
      s[r.state] = (s[r.state] || 0) + 1;
      if (r.state === 'answered' && (!s.lastAnsweredAt || r.answeredAt > s.lastAnsweredAt)) s.lastAnsweredAt = r.answeredAt;
    }
    return out;
  }

  /** Request as shown on the wire / in lists: no internal fields. */
  static view(r, { withPayload = true, previewChars = 0 } = {}) {
    const preview = (v) => {
      let t;
      try { t = typeof v === 'string' ? v : JSON.stringify(v); } catch (_) { t = ''; }
      return t.length > previewChars ? `${t.slice(0, previewChars)}...` : t;
    };
    const base = {
      requestId: r.requestId, app: r.app, type: r.type, state: r.state,
      createdAt: r.createdAt, pickedBy: r.pickedBy, pickedAt: r.pickedAt, answeredAt: r.answeredAt,
      error: r.error, payloadBytes: r.payloadBytes
    };
    if (previewChars > 0) {
      base.payloadPreview = preview(r.payload);
      if (r.answer !== null && r.answer !== undefined) base.answerPreview = preview(r.answer);
    } else if (withPayload) {
      base.payload = r.payload;
      base.answer = r.answer;
    }
    return base;
  }
}

AppGateway.normalizeAppName = normalizeAppName;
AppGateway.DEFAULT_LIMITS = DEFAULT_LIMITS;
module.exports = AppGateway;
