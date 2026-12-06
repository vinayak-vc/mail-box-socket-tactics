const { normalizeAgentId } = require('../protocol/MessageProtocol');

// A message with any status other than OPEN (or empty) means the work moved: a review, a verdict, a block, a result.
// Implementers often post their reports as OPEN, so the board is the second signal (see boardChangedAtMs below).
const NEUTRAL_STATUSES = new Set(['', 'OPEN', 'PENDING']);
const DEFAULT_THRESHOLD = 12;
const DEFAULT_PAUSE_IDLE_MS = 15 * 60 * 1000; // a pause with no newly held message for this long expires on its own

class LoopDetector {
  constructor(options = {}) {
    this.threshold = options.threshold !== undefined ? options.threshold : DEFAULT_THRESHOLD;
    this.pauseIdleMs = options.pauseIdleMs !== undefined ? options.pauseIdleMs : DEFAULT_PAUSE_IDLE_MS;
    this.windowMs = options.windowMs !== undefined ? options.windowMs : 10 * 60 * 1000;
    this.pairs = new Map(); // pairKey -> { timestamps: number[], paused: boolean, pausedAt: number|null }
  }

  _normalizeParty(party) {
    const raw = String(party || '').trim();
    if (!raw) return '';
    return String(normalizeAgentId(raw) || raw).trim().toLowerCase();
  }

  _pairKey(project, a, b) {
    const pair = [this._normalizeParty(a), this._normalizeParty(b)].sort();
    return `${project || 'default'}:${pair[0]}<->${pair[1]}`;
  }

  /**
   * Counts one message between a pair. boardChangedAtMs is when any card of the project last changed
   * (moved, edited, commented): if it is newer than the previous message of this pair, the two parties are
   * making progress on the board and the counter starts again.
   */
  recordAndCheck({ project, sender, recipient, status, timestampMs = Date.now(), threshold, windowMs, boardChangedAtMs = 0 } = {}) {
    const s = String(sender || '').trim().toLowerCase();
    const r = String(recipient || '').trim().toLowerCase();
    if (!s || !r || r === 'all' || r === 'owner' || r === 'h' || s === 'h' || s === 'owner') {
      return { loopDetected: false, paused: false };
    }

    const effectiveThreshold = threshold !== undefined ? threshold : this.threshold;
    const effectiveWindowMs = windowMs !== undefined ? windowMs : this.windowMs;
    const key = this._pairKey(project, s, r);
    if (!NEUTRAL_STATUSES.has(String(status || '').trim().toUpperCase())) {
      this.pairs.delete(key);
      return { loopDetected: false, paused: false };
    }

    let entry = this.pairs.get(key);
    if (!entry) {
      entry = { timestamps: [], paused: false, pausedAt: null, lastHeldAt: null, lastMsgAt: 0, held: [], agentA: this._normalizeParty(s), agentB: this._normalizeParty(r) };
      this.pairs.set(key, entry);
    }
    if (!entry.paused && boardChangedAtMs && boardChangedAtMs > entry.lastMsgAt && entry.timestamps.length > 0) {
      entry.timestamps = []; // a card changed since the last message of this pair: that is progress, not a loop
    }
    entry.lastMsgAt = timestampMs;

    const cutoff = timestampMs - effectiveWindowMs;
    entry.timestamps = entry.timestamps.filter(t => t >= cutoff);
    entry.timestamps.push(timestampMs);

    if (!entry.paused && entry.timestamps.length >= effectiveThreshold) {
      entry.paused = true;
      entry.pausedAt = timestampMs;
      return { loopDetected: true, paused: true, pairKey: key, count: entry.timestamps.length };
    }

    return { loopDetected: false, paused: entry.paused, pairKey: key, count: entry.timestamps.length };
  }

  holdMessage(project, a, b, msg, nowMs = Date.now()) {
    const entry = this.pairs.get(this._pairKey(project, a, b));
    if (!entry || !entry.paused) return false;
    entry.lastHeldAt = nowMs;
    if (!Array.isArray(entry.held)) entry.held = [];
    if (entry.held.length >= 50) entry.held.shift();
    entry.held.push(msg);
    return true;
  }

  isPaused(project, a, b) {
    const entry = this.pairs.get(this._pairKey(project, a, b));
    return Boolean(entry && entry.paused);
  }

  /**
   * Ends pauses that nobody resumed and that held nothing new for pauseIdleMs. Returns the pairs that
   * expired with the messages they held, so the caller can deliver them.
   */
  expireStale(nowMs = Date.now(), project = null) {
    const expired = [];
    const prefix = project ? `${project}:` : null;
    for (const [key, entry] of [...this.pairs.entries()]) {
      if (!entry.paused || (prefix && !key.startsWith(prefix))) continue;
      const idleSince = entry.lastHeldAt || entry.pausedAt || 0;
      if (nowMs - idleSince < this.pauseIdleMs) continue;
      expired.push({ pairKey: key, heldMessages: Array.isArray(entry.held) ? [...entry.held] : [], agentA: entry.agentA, agentB: entry.agentB });
      this.pairs.delete(key);
    }
    return expired;
  }

  resume(project, a, b) {
    return this.pairs.delete(this._pairKey(project, a, b));
  }

  resumeWithHeld(project, a, b) {
    const key = this._pairKey(project, a, b);
    const entry = this.pairs.get(key);
    if (!entry || !entry.paused) return { resumed: false, heldMessages: [] };
    const heldMessages = Array.isArray(entry.held) ? [...entry.held] : [];
    this.pairs.delete(key);
    return { resumed: true, heldMessages };
  }

  getPausedPairs(project = null) {
    const out = [];
    const prefix = project ? `${project}:` : null;
    for (const [key, entry] of this.pairs.entries()) {
      if (entry.paused && (!prefix || key.startsWith(prefix))) {
        out.push({
          pairKey: key,
          pausedAt: entry.pausedAt,
          count: entry.timestamps.length,
          heldCount: Array.isArray(entry.held) ? entry.held.length : 0,
          agentA: entry.agentA || '',
          agentB: entry.agentB || ''
        });
      }
    }
    return out;
  }
}

module.exports = LoopDetector;
