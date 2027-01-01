const { isRecipientMatch, normalizeAgentId, isReplyTo, extractReferences } = require('../protocol/MessageProtocol');
const { hasEvidence } = require('./GitLinks');

// A card moved to done longer ago than this no longer asks for evidence
const DONE_EVIDENCE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isOwnerRecipient(recipientRaw) {
  const parts = String(recipientRaw || '').split(/[,/&]+/);
  return parts.some(part => {
    const r = part.trim().toLowerCase();
    return r === 'owner' || r === 'h' || r === 'human';
  });
}

function hasReply(msg, allMessages) {
  const origSender = normalizeAgentId(msg.sender || '');
  const idx = allMessages.indexOf(msg);
  for (let i = idx + 1; i < allMessages.length; i++) {
    const later = allMessages[i];
    if (isReplyTo(later, msg.id)) {
      return true;
    }
    const laterRefs = extractReferences(`${later.headerLine || ''} ${later.body || ''}`);
    if (
      isOwnerRecipient(msg.recipientRaw) &&
      isOwnerRecipient(later.sender) &&
      laterRefs.replyToIds.length === 0 &&
      origSender &&
      isRecipientMatch(origSender, later.recipientRaw)
    ) {
      return true;
    }
  }
  return false;
}

/** When the card last moved (the last 'moved' history entry), as epoch ms, or null. For a done card this is the move into done. */
function lastMovedAt(card) {
  const history = Array.isArray(card.history) ? card.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].action === 'moved') {
      const t = Date.parse(history[i].at);
      return Number.isFinite(t) ? t : null;
    }
  }
  return null;
}

/** Shared fields of the card-based items (Phase 4 kinds). prUrl is added only when the card has one. */
function cardItem(card, kind, title, preview, timestamp) {
  return {
    kind,
    id: card.id,
    cardId: card.id,
    title,
    sender: card.assignee || card.createdBy || 'Board',
    timestamp: timestamp || card.updatedAt || card.createdAt || null,
    preview,
    replyTo: card.assignee || 'All',
    ...(card.prUrl ? { prUrl: card.prUrl } : {})
  };
}

/**
 * Lists what needs the owner's attention. Synchronous and never runs git.
 * @param {object} input
 * @param {object|null} [input.gitSignals] the project's GitSignalService cache (getCached()); null = no git info
 * @param {number} [input.now] current time in ms (injectable for tests)
 */
function getNeedsYouItems({ messages = [], boardTasks = [], stalledMessages = [], gitSignals = null, now = Date.now() } = {}) {
  const items = [];
  const seenMsgIds = new Set();

  for (const m of messages) {
    const isBlocked = String(m.status || '').toUpperCase() === 'BLOCKED';
    const isDecision = /DECISION NEEDED/i.test(m.body || '') || /DECISION NEEDED/i.test(m.headerLine || '');
    const isToOwner = isOwnerRecipient(m.recipientRaw);

    if ((isBlocked || isToOwner || isDecision) && !hasReply(m, messages)) {
      if (seenMsgIds.has(m.id)) continue;
      seenMsgIds.add(m.id);
      const preview = stripMarkdown(m.body).slice(0, 140);
      items.push({
        kind: isBlocked ? 'blocked_message' : isDecision ? 'decision_needed' : 'owner_message',
        audience: isToOwner ? 'owner' : 'between_agents',
        id: m.id,
        sender: m.sender || '',
        timestamp: m.timestamp || null,
        preview,
        replyTo: m.sender || 'All'
      });
    }
  }

  // Git facts are used only when the checker ran fine; otherwise only done_no_evidence can show
  const gitCards = gitSignals && gitSignals.ok && gitSignals.cards ? gitSignals.cards : null;

  for (const card of boardTasks) {
    if (!card) continue;
    const labels = Array.isArray(card.labels) ? card.labels.map(l => String(l).toLowerCase()) : [];
    if (labels.includes('archive')) continue; // put away: nothing for the owner to do
    const title = String(card.title || '').trim();

    // Done without evidence: checked before the done skip below. Only recent moves into done count.
    if (card.column === 'done') {
      const movedAt = lastMovedAt(card);
      // a merged pull request the checker found for this card counts as evidence too
      const mergedPr = !!(gitCards && gitCards[card.id] && gitCards[card.id].pr && gitCards[card.id].pr.state === 'merged');
      if (movedAt !== null && now - movedAt <= DONE_EVIDENCE_WINDOW_MS && !hasEvidence(card) && !mergedPr) {
        items.push(cardItem(card, 'done_no_evidence', 'Card done without evidence',
          `${card.id} "${title}" is done, but nobody added how it was tested or a pull request link.`,
          new Date(movedAt).toISOString()));
      }
      continue; // finished: nothing else for the owner to do
    }

    if (card.column === 'blocked' || labels.includes('blocked')) {
      items.push({
        kind: 'blocked_card',
        id: card.id,
        cardId: card.id,
        sender: card.assignee || card.createdBy || 'Board',
        timestamp: card.updatedAt || card.createdAt || null,
        preview: stripMarkdown(card.title || card.description || '').slice(0, 140),
        replyTo: card.assignee || 'All'
      });
      continue; // the owner already sees this card; no second item for it
    }

    if (!gitCards) continue;
    const sig = gitCards[card.id] || null;
    const pr = sig && sig.pr ? sig.pr : null;
    // "mergedWork": merged into main AND it had commits of its own. A branch just cut from main is "merged" to git,
    // but nothing was done on it (the checker tells the two apart by looking at main's own commits).
    const branchMerged = !!(sig && sig.exists && sig.mergedWork);

    // Merged but the card is not done: suggest the move (the owner decides)
    if ((pr && pr.state === 'merged') || (card.column === 'review' && branchMerged)) {
      items.push(cardItem(card, 'pr_merged_not_done', 'Pull request merged, card not done yet',
        `${card.id} "${title}": the code is merged. Move the card to Done?`));
      continue;
    }

    // In review with a PR that is ready (or a linked PR whose branch is not merged yet)
    if (card.column === 'review' &&
        ((pr && pr.state === 'open' && !pr.isDraft) || (!pr && card.prUrl && !(sig && sig.merged)))) {
      items.push(cardItem(card, 'pr_waiting_merge', 'Pull request waiting for your merge',
        `${card.id} "${title}": the pull request is ready for you to review and merge.`));
    }
  }

  for (const s of stalledMessages) {
    items.push({
      kind: 'stalled_message',
      id: s.messageId,
      sender: s.agentId,
      timestamp: s.stalledAt ? new Date(s.stalledAt).toISOString() : null,
      preview: `Unclaimed by ${s.agentId} (from ${s.sender || 'unknown'})`,
      replyTo: s.agentId
    });
  }

  return items;
}

module.exports = { getNeedsYouItems, stripMarkdown };
