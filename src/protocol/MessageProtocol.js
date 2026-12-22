/**
 * MessageProtocol.js
 * Core protocol definition, heading parser, recipient matching, and event types
 * for the MailBox Socket Tactics event-driven system.
 */

const EVENT_TYPES = {
  AUTH_REQUEST: 'AUTH_REQUEST',
  AUTH_RESPONSE: 'AUTH_RESPONSE',
  SUBSCRIBE: 'SUBSCRIBE',
  SUBSCRIBE_ACK: 'SUBSCRIBE_ACK',
  MAILBOX_MESSAGE_NOTIFY: 'MAILBOX_MESSAGE_NOTIFY',
  MESSAGE_ACK: 'MESSAGE_ACK',
  LEASE_RENEW: 'LEASE_RENEW',
  LEASE_RENEW_ACK: 'LEASE_RENEW_ACK',
  PING: 'PING',
  PONG: 'PONG',
  PUBLISH_NOTIFY: 'PUBLISH_NOTIFY',
  REPLAY_REQUEST: 'REPLAY_REQUEST',
  REQUEUE_REQUEST: 'REQUEUE_REQUEST',
  STATUS_QUERY: 'STATUS_QUERY',
  STATUS_RESPONSE: 'STATUS_RESPONSE'
};

const PROCESSING_STATUS = {
  PENDING: 'PENDING',
  CLAIMED: 'CLAIMED',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  RETRYABLE_FAILED: 'RETRYABLE_FAILED',
  DEAD_LETTER: 'DEAD_LETTER'
};

// Strict heading regex:
// Matches: ### [C-237] Claude -> Antigravity, 2026-10-28 16:02
// Matches: ### [H-1] Owner -> Claude,Codex, 2026-10-28 10:00:00
// Matches: ### [A-170] Antigravity -> Claude,Codex,Owner, 2026-10-28 16:01
const HEADING_REGEX = /^[ \t]*###[ \t]+\[(?<party>[A-Z]+)-(?<number>\d+)\][ \t]+(?<sender>[^\r\n>]+?)[ \t]*->[ \t]*(?<recipient>.+?)(?:,[ \t]*(?<timestamp>\d{4}-\d{2}-\d{2}[^\r\n]*))?$/gm;

// "tel" heading format (used by the Media Tambola Tel_Mailbox):
// Matches: ## [MSG-001] C -> A | 2026-11-20 | OPEN
// Matches: ## [MSG-012] A -> C, X | 2026-11-21 14:05 | REVIEW
// Message ids are global ("MSG-###"), the party is derived from the sender, and the
// trailing STATUS column is exposed as `status`. Exactly two '#' (### sub-headings are body text).
const TEL_HEADING_REGEX = /^[ \t]*##[ \t]+\[(?<prefix>[A-Z]+)-(?<number>\d+)\][ \t]+(?<sender>[^\r\n>|]+?)[ \t]*->[ \t]*(?<recipient>[^|\r\n]+?)(?:[ \t]*\|[ \t]*(?<timestamp>[^|\r\n]*?))?(?:[ \t]*\|[ \t]*(?<status>[^|\r\n]*?))?[ \t]*$/gm;

/**
 * An agent working from another computer: "<Type>-<Name>", for example "Claude-Officelaptop" (Phase 3).
 * The name starts with a letter and has no "-", so worker ids like "claude-1234-..." or "claude-window-1" never match.
 */
const INSTANCE_RE = /^(claude|codex|antigravity)-([a-z][a-z0-9]{0,19})$/i;
const TYPE_CASE = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };

/** True for a per-computer agent id such as "Claude-Officelaptop" */
function isInstanceId(id) {
  return Boolean(id && INSTANCE_RE.test(String(id).trim()));
}

/** The agent type behind an id: "Claude-Officelaptop" -> "Claude"; any other id -> normalizeAgentId(id) */
function agentTypeOf(id) {
  const n = normalizeAgentId(id);
  const m = n && INSTANCE_RE.exec(String(n));
  return m ? TYPE_CASE[m[1].toLowerCase()] : n;
}

/** Supported per-project mailbox heading formats */
const HEADER_FORMATS = ['broker', 'tel'];

/**
 * Checks if a recipient string includes a specific agent ID.
 * Parses multi-recipient strings split by comma, ampersand, slash, or "and".
 */
function isRecipientMatch(agentId, recipientString) {
  if (!recipientString || !agentId) return false;

  // widen: an instance id ("claude-laptop") also matches messages to its type ("Claude"). Only for the agent side:
  // in the legacy swapped call a bare "Claude" must never match a message to "Claude-Laptop".
  const check = (idStr, targetStr, widen) => {
    const target = String(targetStr).trim().toLowerCase();
    const full = String(idStr).trim().toLowerCase();
    const inst = INSTANCE_RE.exec(full);
    const id = inst ? inst[1].toLowerCase() : full;

    // Split target by delimiters: comma, slash, ampersand, or word "and"
    const rawTokens = target.split(/[,/&]|\band\b/).map(t => t.trim()).filter(Boolean);

    for (const token of rawTokens) {
      if (token === 'all' || token === 'everyone' || token === 'team') {
        return true;
      }

      if (inst) {
        if (token === full) return true;
        if (!widen) continue;
      }

      if (id === 'claude' || id === 'c') {
        if (token === 'claude' || token === 'c' || token.startsWith('claude ') || token.includes('(tech lead)')) {
          return true;
        }
      } else if (id === 'codex' || id === 'x') {
        if (token === 'codex' || token === 'x' || token.startsWith('codex ') || token.includes('independent critic')) {
          return true;
        }
      } else if (id === 'antigravity' || id === 'a' || id === 'ag') {
        if (token === 'antigravity' || token === 'a' || token === 'ag' || token.startsWith('antigravity ') || token.includes('c++ implementer')) {
          return true;
        }
      } else if (id === 'owner' || id === 'h' || id === 'human') {
        if (token === 'owner' || token === 'h' || token === 'human') {
          return true;
        }
      } else {
        if (token === id) {
          return true;
        }
      }
    }
    return false;
  };

  // Support both (agentId, recipientString) and legacy (recipientString, agentId)
  return check(agentId, recipientString, true) || check(recipientString, agentId, false);
}

/**
 * Normalizes an agent name to standard canonical ID: 'Claude', 'Codex', 'Antigravity', 'Owner'
 */
function normalizeAgentId(rawId) {
  if (!rawId) return null;
  const inst = INSTANCE_RE.exec(String(rawId).trim());
  if (inst) return `${TYPE_CASE[inst[1].toLowerCase()]}-${inst[2][0].toUpperCase()}${inst[2].slice(1).toLowerCase()}`;
  const norm = String(rawId).trim().toLowerCase();
  if (norm === 'claude' || norm === 'c' || norm.startsWith('claude')) return 'Claude';
  if (norm === 'codex' || norm === 'x' || norm.startsWith('codex')) return 'Codex';
  if (norm === 'antigravity' || norm === 'a' || norm === 'ag' || norm.startsWith('antigravity')) return 'Antigravity';
  if (norm === 'owner' || norm === 'h' || norm === 'human') return 'Owner';
  return rawId;
}

/**
 * Returns party code ('C', 'X', 'A', 'H') for given agent ID
 */
function getPartyCode(agentId) {
  const norm = agentTypeOf(agentId);
  switch (norm) {
    case 'Claude': return 'C';
    case 'Codex': return 'X';
    case 'Antigravity': return 'A';
    case 'Owner': return 'H';
    default: return null;
  }
}

/**
 * Extracts heading matches for one header format.
 */
function matchHeadings(text, format) {
  const matches = [];
  let match;

  if (format === 'tel') {
    const regex = new RegExp(TEL_HEADING_REGEX.source, 'gm');
    while ((match = regex.exec(text)) !== null) {
      const sender = match.groups.sender.trim();
      matches.push({
        party: getPartyCode(sender) || sender.charAt(0).toUpperCase(),
        number: parseInt(match.groups.number, 10),
        id: `${match.groups.prefix}-${match.groups.number}`,
        sender,
        recipientRaw: match.groups.recipient.trim(),
        timestamp: match.groups.timestamp ? match.groups.timestamp.trim() : '',
        status: match.groups.status ? match.groups.status.trim() : '',
        index: match.index,
        headerLine: match[0].trim()
      });
    }
    return matches;
  }

  const regex = new RegExp(HEADING_REGEX.source, 'gm');
  while ((match = regex.exec(text)) !== null) {
    matches.push({
      party: match.groups.party,
      number: parseInt(match.groups.number, 10),
      id: `${match.groups.party}-${match.groups.number}`,
      sender: match.groups.sender.trim(),
      recipientRaw: match.groups.recipient.trim(),
      timestamp: match.groups.timestamp ? match.groups.timestamp.trim() : '',
      index: match.index,
      headerLine: match[0].trim()
    });
  }
  return matches;
}

/**
 * Parses full mailbox markdown text into structured message records.
 * Identifies both valid and malformed headings.
 * @param {string} text - mailbox markdown
 * @param {object} [options] - { format: 'broker' (default) | 'tel' }
 */
function parseMailboxMessages(text, options = {}) {
  if (!text || typeof text !== 'string') return [];
  const format = HEADER_FORMATS.includes(options.format) ? options.format : 'broker';
  const matches = matchHeadings(text, format);

  const messages = [];
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i];
    const startIndex = current.index;
    const endIndex = (i + 1 < matches.length) ? matches[i + 1].index : text.length;
    const fullText = text.substring(startIndex, endIndex);
    const bodyStartIndex = fullText.indexOf('\n');
    const body = bodyStartIndex !== -1 ? fullText.substring(bodyStartIndex + 1).trim() : '';

    // Validate minimum required fields
    const isMalformed = !current.party || isNaN(current.number) || !current.sender || !current.recipientRaw;

    const trimmedFull = fullText.trim();
    messages.push({
      ...current,
      fullText: trimmedFull,
      body: body,
      isMalformed: Boolean(isMalformed),
      references: extractReferences(`${current.headerLine || ''} ${body}`)
    });
  }

  return messages;
}

function extractReferences(text) {
  const src = String(text || '');
  const replyToIds = [];
  const cardIds = [];
  const seenReply = new Set();
  const seenCard = new Set();

  for (const m of src.matchAll(/\bRe:\s*(MSG-\d+|[CXAH]-\d+)\b/gi)) {
    const id = m[1].toUpperCase();
    if (!seenReply.has(id)) {
      seenReply.add(id);
      replyToIds.push(id);
    }
  }
  for (const m of src.matchAll(/\b(BT-\d+)\b/gi)) {
    const id = m[1].toUpperCase();
    if (!seenCard.has(id)) {
      seenCard.add(id);
      cardIds.push(id);
    }
  }
  return { replyToIds, cardIds };
}

function normalizeMessageIdKey(id) {
  const m = String(id || '').trim().toUpperCase().match(/^(MSG|[CXAH])-0*(\d+)$/);
  return m ? `${m[1]}-${m[2]}` : String(id || '').trim().toUpperCase();
}

function isReplyTo(msg, rootId) {
  const targetKey = normalizeMessageIdKey(rootId);
  const refs = (msg && msg.references && Array.isArray(msg.references.replyToIds))
    ? msg.references.replyToIds
    : extractReferences(`${msg?.headerLine || ''} ${msg?.body || ''}`).replyToIds;
  return refs.some(r => normalizeMessageIdKey(r) === targetKey);
}

module.exports = {
  EVENT_TYPES,
  PROCESSING_STATUS,
  HEADING_REGEX,
  TEL_HEADING_REGEX,
  HEADER_FORMATS,
  isRecipientMatch,
  normalizeAgentId,
  agentTypeOf,
  isInstanceId,
  getPartyCode,
  parseMailboxMessages,
  extractReferences,
  isReplyTo
};
