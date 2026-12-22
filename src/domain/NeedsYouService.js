const { isRecipientMatch, normalizeAgentId, isReplyTo, extractReferences } = require('../protocol/MessageProtocol');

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

function getNeedsYouItems({ messages = [], boardTasks = [], stalledMessages = [] } = {}) {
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

  for (const card of boardTasks) {
    const labels = Array.isArray(card.labels) ? card.labels.map(l => String(l).toLowerCase()) : [];
    if (card.column === 'done' || labels.includes('archive')) continue; // finished or put away: nothing for the owner to do
    if (card.column === 'blocked' || labels.includes('blocked')) {
      items.push({
        kind: 'blocked_card',
        id: card.id,
        sender: card.assignee || card.createdBy || 'Board',
        timestamp: card.updatedAt || card.createdAt || null,
        preview: stripMarkdown(card.title || card.description || '').slice(0, 140),
        replyTo: card.assignee || 'All'
      });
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
