function parseMoveTarget(detail) {
  const m = String(detail || '').match(/Moved from "[^"]+" to "([^"]+)"/i);
  return m ? m[1].toLowerCase() : null;
}

function computeFlowMetrics(tasks = [], { includeArchived = false, stuckDays = 3, nowMs = Date.now() } = {}) {
  const filtered = tasks.filter(t => {
    if (includeArchived) return true;
    const labels = Array.isArray(t.labels) ? t.labels.map(l => String(l).toLowerCase()) : [];
    return !labels.includes('archive');
  });

  const cycleTimes = [];
  const agentCycleMap = new Map();
  const wipByColumn = {};
  const wipByAgent = {};
  const stuckCards = [];
  const stuckMs = stuckDays * 24 * 60 * 60 * 1000;

  for (const t of filtered) {
    const col = String(t.column || 'backlog').toLowerCase();
    const agent = t.assignee || 'Unassigned';

    if (col !== 'done' && col !== 'backlog') {
      wipByColumn[col] = (wipByColumn[col] || 0) + 1;
      wipByAgent[agent] = (wipByAgent[agent] || 0) + 1;
    }

    const history = Array.isArray(t.history) ? t.history : [];
    let firstInProgressMs = null;
    let doneMs = null;
    let lastMoveMs = null;

    for (const h of history) {
      const atMs = h.at ? Date.parse(h.at) : NaN;
      if (!Number.isFinite(atMs)) continue;
      if (h.action === 'moved') {
        lastMoveMs = atMs;
        const target = parseMoveTarget(h.detail);
        if (target === 'in-progress' && firstInProgressMs === null) {
          firstInProgressMs = atMs;
        }
        if (target === 'done') {
          doneMs = atMs;
        }
      }
    }

    if (col === 'done' && firstInProgressMs !== null && doneMs !== null && doneMs >= firstInProgressMs) {
      const ms = doneMs - firstInProgressMs;
      cycleTimes.push({ id: t.id, agent, cycleTimeMs: ms });
      if (!agentCycleMap.has(agent)) agentCycleMap.set(agent, []);
      agentCycleMap.get(agent).push(ms);
    }

    if (col !== 'done') {
      const refMs = lastMoveMs || (t.updatedAt ? Date.parse(t.updatedAt) : NaN) || (t.createdAt ? Date.parse(t.createdAt) : NaN);
      if (Number.isFinite(refMs) && nowMs - refMs >= stuckMs) {
        stuckCards.push({ id: t.id, column: col, agent, ageDays: Math.floor((nowMs - refMs) / 86400000) });
      }
    }
  }

  const avgCycleTimeByAgent = {};
  for (const [agent, arr] of agentCycleMap.entries()) {
    avgCycleTimeByAgent[agent] = Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  }

  return {
    totalCards: filtered.length,
    cycleTimes,
    avgCycleTimeByAgent,
    wipByColumn,
    wipByAgent,
    stuckCards
  };
}

module.exports = { computeFlowMetrics };
