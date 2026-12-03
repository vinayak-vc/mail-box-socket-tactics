const crypto = require('crypto');

function computeMessageChecksum(msg) {
  const norm = (s) => String(s || '').replace(/\r\n/g, '\n');
  const payload = `${norm(msg.id)}\n${norm(msg.headerLine)}\n${norm(msg.body)}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function detectIntegrityViolations(baselineMap, currentMessages) {
  const currentById = new Map();
  for (const m of currentMessages) {
    if (!currentById.has(m.id)) {
      currentById.set(m.id, computeMessageChecksum(m));
    }
  }

  const edited = [];
  const removed = [];
  const appended = [];

  for (const [id, oldHash] of baselineMap.entries()) {
    if (!currentById.has(id)) {
      removed.push({ messageId: id, oldHash });
    } else if (currentById.get(id) !== oldHash) {
      edited.push({ messageId: id, oldHash, newHash: currentById.get(id) });
    }
  }

  for (const [id, hash] of currentById.entries()) {
    if (!baselineMap.has(id)) {
      appended.push({ messageId: id, hash });
    }
  }

  return { edited, removed, appended };
}

module.exports = { computeMessageChecksum, detectIntegrityViolations };
