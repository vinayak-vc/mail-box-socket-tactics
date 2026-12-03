const { normalizeAgentId } = require('../protocol/MessageProtocol');

const PROGRESS_STATUSES = new Set(['REVIEW', 'DONE', 'ACCEPTED']);

class LoopDetector {
  constructor(options = {}) {
    this.threshold = options.threshold !== undefined ? options.threshold : 8;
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

  recordAndCheck({ project, sender, recipient, status, timestampMs = Date.now(), threshold, windowMs } = {}) {
    const s = String(sender || '').trim().toLowerCase();
    const r = String(recipient || '').trim().toLowerCase();
    if (!s || !r || r === 'all' || r === 'owner' || r === 'h' || s === 'h' || s === 'owner') {
      return { loopDetected: false, paused: false };
    }

    const effectiveThreshold = threshold !== undefined ? threshold : this.threshold;
    const effectiveWindowMs = windowMs !== undefined ? windowMs : this.windowMs;
    const key = this._pairKey(project, s, r);
    if (PROGRESS_STATUSES.has(String(status || '').toUpperCase())) {
      this.pairs.delete(key);
      return { loopDetected: false, paused: false };
    }

    let entry = this.pairs.get(key);
    if (!entry) {
      entry = { timestamps: [], paused: false, pausedAt: null, held: [], agentA: this._normalizeParty(s), agentB: this._normalizeParty(r) };
      this.pairs.set(key, entry);
    }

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

  holdMessage(project, a, b, msg) {
    const entry = this.pairs.get(this._pairKey(project, a, b));
    if (!entry || !entry.paused) return false;
    if (!Array.isArray(entry.held)) entry.held = [];
    if (entry.held.length >= 50) entry.held.shift();
    entry.held.push(msg);
    return true;
  }

  isPaused(project, a, b) {
    const entry = this.pairs.get(this._pairKey(project, a, b));
    return Boolean(entry && entry.paused);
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
