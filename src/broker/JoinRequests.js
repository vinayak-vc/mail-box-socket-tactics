/**
 * JoinRequests.js
 * "Ask to join" from another computer, approved by the owner on this (host) computer. Works like pairing a device:
 *  1. the other computer sends its name and the AI helpers it runs (POST /api/v1/join/request, no key yet)
 *  2. both screens show the same 4-digit code; the owner approves or denies on the host
 *  3. the other computer asks for the result with its secret (POST /api/v1/join/status) and gets its join text ONCE
 *
 * Kept in memory only (a restart forgets pending requests), at most MAX_PENDING at a time, each for 15 minutes.
 * The anonymous endpoints are rate limited: they are reachable through the public remote-access address.
 */
const crypto = require('crypto');

const MAX_PENDING = 10;
const TTL_MS = 15 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 20; // anonymous calls per minute, all callers together (behind zrok every caller has the same address)
const AGENTS = ['Claude', 'Codex', 'Antigravity'];

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

class JoinRequests {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.requests = new Map(); // id -> request
    this._hits = [];
  }

  /** False when anonymous callers are asking too often (the caller answers 429) */
  allow() {
    const t = this.now();
    this._hits = this._hits.filter(h => t - h < RATE_WINDOW_MS);
    if (this._hits.length >= RATE_MAX) return false;
    this._hits.push(t);
    return true;
  }

  _sweep() {
    const t = this.now();
    for (const [id, r] of this.requests) if (t - r.createdAt > TTL_MS) this.requests.delete(id);
  }

  /** New request from another computer. Returns { id, secret, code } (secret and code go only to that computer) */
  create({ computer, agents }) {
    this._sweep();
    const label = String(computer || '').trim();
    if (!label || label.length > 40) throw new Error('Give this computer a name of 1 to 40 characters.');
    // the same name rules as Add a computer, checked now (not only when the owner clicks Approve)
    const slug = require('./AgentKeyStore').slugFor(label);
    if (!slug) throw new Error('Use letters and numbers in the computer name, for example Office laptop.');
    if (slug.toLowerCase() === 'host') throw new Error('That name is reserved. Pick another name for this computer.');
    const picked = [...new Set((Array.isArray(agents) ? agents : []).map(a => AGENTS.find(x => x.toLowerCase() === String(a).toLowerCase())).filter(Boolean))];
    if (!picked.length) throw new Error('Pick at least one AI helper (Claude, Codex or Antigravity).');
    // full: the oldest waiting request makes room (strangers who know the address cannot block real computers for long)
    const pending = [...this.requests.values()].filter(r => r.state === 'pending').sort((a, b) => a.createdAt - b.createdAt);
    while (pending.length >= MAX_PENDING) this.requests.delete(pending.shift().id);
    const id = crypto.randomBytes(9).toString('base64url');
    const secret = crypto.randomBytes(24).toString('base64url');
    const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    this.requests.set(id, { id, secret, code, computer: label, agents: picked, state: 'pending', createdAt: this.now(), joinText: null, error: null });
    return { id, secret, code };
  }

  /** True when this id and secret belong to a request still here (its own status checks are not rate limited) */
  owns(id, secret) {
    const r = this.get(id);
    return Boolean(r && safeEqual(r.secret, secret));
  }

  /** What the owner sees: never the secret or keys */
  list() {
    this._sweep();
    return [...this.requests.values()]
      .filter(r => r.state === 'pending')
      .map(r => ({ id: r.id, computer: r.computer, agents: r.agents, code: r.code, createdAt: new Date(r.createdAt).toISOString() }));
  }

  get(id) {
    this._sweep();
    return this.requests.get(String(id || '')) || null;
  }

  /** Owner approved: store the join text for the other computer to collect once */
  approve(id, joinText) {
    const r = this.get(id);
    if (!r || r.state !== 'pending') throw new Error('That request is gone (it was answered already or ran out after 15 minutes).');
    r.state = 'approved';
    r.joinText = joinText;
    return r;
  }

  deny(id) {
    const r = this.get(id);
    if (!r || r.state !== 'pending') throw new Error('That request is gone (it was answered already or ran out after 15 minutes).');
    r.state = 'denied';
    return r;
  }

  /**
   * The other computer asks how its request went. Its secret proves it is the one that asked. An approved join text is
   * handed out once, then forgotten.
   */
  status(id, secret) {
    const r = this.get(id);
    if (!r || !safeEqual(r.secret, secret)) return { state: 'unknown' };
    if (r.state === 'approved') {
      const joinText = r.joinText;
      this.requests.delete(r.id);
      return { state: 'approved', joinText };
    }
    if (r.state === 'denied') {
      this.requests.delete(r.id);
      return { state: 'denied' };
    }
    return { state: 'pending', code: r.code };
  }
}

module.exports = JoinRequests;
module.exports.AGENTS = AGENTS;
