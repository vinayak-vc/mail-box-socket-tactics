/**
 * Phase 0 (security gate before any multi-machine use) regression tests:
 *  - owner-only routes refuse an agent's token with a plain-language 403, and still work for the owner (dashboard) token
 *  - board writes record the agent the token belongs to, whatever name the request claims
 *  - the agent-setup snippets show tokens only to the owner
 *  - "local" means a connection from this machine (headers alone are not enough)
 *  - WebSockets from another website are refused; same-site and non-browser clients are fine
 *  - an ack can only name a worker of the signed-in agent
 *  - task ownership is an exact match; completion evidence cannot rewrite who completed the task
 *  - "move to blocked" flags the card instead of failing
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const BoardDomainService = require('../src/domain/BoardDomainService');
const TaskDomainService = require('../src/domain/TaskDomainService');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-phase0-tests-0123456789';
const CLAUDE = 'claude-token-for-phase0-tests-0123456789';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}

function request(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-phase0-'));
  const quiet = (fn) => { const w = console.warn, l = console.log; console.warn = () => {}; console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
  const mailbox = path.join(tmp, 'MAILBOX.md');
  fs.writeFileSync(mailbox, '# Team mailbox\n');
  const [wsPort, httpPort] = await getFreePorts(2);
  const def = {
    id: 'p0', name: 'Phase0', mailboxPath: mailbox, headerFormat: 'broker', mutexName: 'Global\\MailSocket-p0',
    statePath: path.join(tmp, 'state.json'), boardPath: path.join(tmp, 'board.json')
  };
  const broker = quiet(() => new EventBroker({
    port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE },
    projectList: [def], defaultProject: 'p0', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
    appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
    localConfigPath: path.join(tmp, 'local.json'), backup: { enabled: false }
  }));
  const log = console.log; console.log = () => {};
  try { await broker.start(); } finally { console.log = log; }

  try {
    let cardId = null;

    await test('Board create with an agent token records that agent, not the claimed name', async () => {
      const r = await request(httpPort, 'POST', '/api/board/tasks?project=p0', { token: CLAUDE, body: { title: 'Card', createdBy: 'Codex' } });
      assert.strictEqual(r.status, 201, JSON.stringify(r.json));
      assert.strictEqual(r.json.task.createdBy, 'Claude');
      cardId = r.json.task.id;
    });

    await test('Board comment and move with an agent token are signed by that agent', async () => {
      const c = await request(httpPort, 'POST', `/api/board/tasks/${cardId}/comment?project=p0`, { token: CLAUDE, body: { text: 'hi', author: 'Owner' } });
      assert.strictEqual(c.status, 201);
      assert.strictEqual(c.json.comment.author, 'Claude');
      const m = await request(httpPort, 'POST', `/api/board/tasks/${cardId}/move?project=p0`, { token: CLAUDE, body: { column: 'todo', movedBy: 'Owner' } });
      assert.strictEqual(m.status, 200);
      assert.strictEqual(m.json.task.history.slice(-1)[0].by, 'Claude');
    });

    await test('The owner (dashboard) token keeps the name it sends', async () => {
      const m = await request(httpPort, 'POST', `/api/board/tasks/${cardId}/move?project=p0`, { token: OWNER, body: { column: 'review', movedBy: 'Dashboard' } });
      assert.strictEqual(m.status, 200);
      assert.strictEqual(m.json.task.history.slice(-1)[0].by, 'Dashboard');
    });

    await test('Owner-only routes refuse an agent token with a plain-language 403', async () => {
      for (const [method, url, body] of [
        ['DELETE', `/api/board/tasks/${cardId}?project=p0`],
        ['POST', '/api/service/control', { action: 'status', target: 'broker' }],
        ['POST', '/api/projects', { name: 'Evil' }],
        ['POST', '/api/agents/Claude/test'],
        ['POST', '/api/prompt/generate', { id: 'Claude' }]
      ]) {
        const r = await request(httpPort, method, url, { token: CLAUDE, body });
        assert.strictEqual(r.status, 403, `${method} ${url} -> ${r.status}`);
        assert.ok(/Only the MailSocket owner/.test(r.json && r.json.error), `${method} ${url}: friendly message`);
      }
    });

    await test('Owner-only routes refuse a request without a token (no anonymous agent test / prompt)', async () => {
      for (const url of ['/api/agents/Claude/test', '/api/prompt/generate']) {
        const r = await request(httpPort, 'POST', url, { body: {} });
        assert.strictEqual(r.status, 401, url);
      }
    });

    await test('The owner token can still delete a card', async () => {
      const r = await request(httpPort, 'DELETE', `/api/board/tasks/${cardId}?project=p0`, { token: OWNER });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    });

    await test('Agent-setup snippets show tokens only to the owner', async () => {
      const prev = process.env.MAILBOX_TOKEN_CLAUDE;
      process.env.MAILBOX_TOKEN_CLAUDE = 'secret-claude-token-in-snippet';
      try {
        const asAgent = await request(httpPort, 'GET', '/api/setup/agents', { token: CLAUDE });
        assert.strictEqual(asAgent.status, 200);
        const agentText = JSON.stringify(asAgent.json);
        const asOwner = await request(httpPort, 'GET', '/api/setup/agents', { token: OWNER });
        const ownerText = JSON.stringify(asOwner.json);
        // The snippet reads the token from config/.env of the code root; only assert when the owner view carries one
        if (/MAILBOX_TOKEN_/.test(ownerText) && !/hidden - copy it/.test(ownerText)) {
          assert.ok(/hidden - copy it from the MailSocket dashboard/.test(agentText), 'agent view is redacted');
        }
        assert.ok(!/hidden - copy it/.test(ownerText), 'owner view is not redacted');
      } finally {
        if (prev === undefined) delete process.env.MAILBOX_TOKEN_CLAUDE; else process.env.MAILBOX_TOKEN_CLAUDE = prev;
      }
    });
  } finally {
    const l = console.log; console.log = () => {};
    try { await broker.stop(); } finally { console.log = l; }
  }

  await test('"Local" needs a connection from this machine, not just a localhost Host header', () => {
    const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers: { host: '127.0.0.1:8766', ...headers } });
    assert.strictEqual(broker.isLocalBrowserRequest(req('127.0.0.1')), true);
    assert.strictEqual(broker.isLocalBrowserRequest(req('::ffff:127.0.0.1')), true);
    assert.strictEqual(broker.isLocalBrowserRequest(req('100.64.0.7')), false, 'tailnet / LAN peer');
    assert.strictEqual(broker.isLocalBrowserRequest(req('127.0.0.1', { 'tailscale-user-login': 'a@b.c' })), false, 'via tailscale serve');
    assert.strictEqual(broker.isLocalBrowserRequest(req('127.0.0.1', { 'x-forwarded-proto': 'https' })), false, 'via a proxy');
  });

  await test('WebSocket: other websites are refused; agents, this machine and the same site are allowed', () => {
    const r = (origin, host = 'mailsocket.example.ts.net') => ({ headers: { ...(origin ? { origin } : {}), host } });
    assert.strictEqual(broker._wsOriginAllowed(r(null)), true, 'no Origin (agent/script)');
    assert.strictEqual(broker._wsOriginAllowed(r('http://127.0.0.1:8766', '127.0.0.1:8767')), true);
    assert.strictEqual(broker._wsOriginAllowed(r('https://mailsocket.example.ts.net')), true, 'same site (tunnel)');
    assert.strictEqual(broker._wsOriginAllowed(r('https://evil.example.com')), false);
    assert.strictEqual(broker._wsOriginAllowed(r('not a url')), false);
  });

  await test('An ack can only name a worker of the signed-in agent', () => {
    const calls = [];
    const ctx = {
      id: 'p0',
      stateStore: {
        markCompleted: (id, worker) => calls.push(worker), recordReply: () => {}, getTask: () => null,
        claimTask: (id, worker) => calls.push(worker), recordClaim: () => {}
      }
    };
    const l = console.log; console.log = () => {};
    try {
      broker.handleMessageAck('Codex', { messageId: 'M-1', status: 'COMPLETED', workerId: 'claude-123-456' }, ctx, 'codex-9-9');
      broker.handleMessageAck('Codex', { messageId: 'M-2', status: 'COMPLETED', workerId: 'codex-7-7' }, ctx, 'codex-9-9');
      broker.handleMessageAck('Codex', { messageId: 'M-3', status: 'COMPLETED' }, ctx, null);
    } finally { console.log = l; }
    assert.deepStrictEqual(calls, ['codex-9-9', 'codex-7-7', 'Codex']);
  });

  await test('An ack cannot finish or fail a task another agent holds, and cannot forge who completed it', () => {
    const calls = [];
    const held = { 'T-9': { claimOwner: 'claude-1-1' }, 'T-10': { claimOwner: 'codex-2-2' } };
    const ctx = {
      id: 'p0',
      stateStore: {
        getTask: (id) => held[id] || null, recordReply: () => {},
        markCompleted: (id, worker, ev) => calls.push({ id, worker, ev }),
        markFailed: (id) => { calls.push({ id, failed: true }); return { retry: false }; }
      }
    };
    const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {};
    let r1, r2;
    try {
      r1 = broker.handleMessageAck('Codex', { messageId: 'T-9', status: 'COMPLETED', evidence: { completedBy: 'Claude' } }, ctx, 'codex-2-2');
      r2 = broker.handleMessageAck('Codex', { messageId: 'T-9', status: 'FAILED', error: 'x' }, ctx, 'codex-2-2');
      broker.handleMessageAck('Codex', { messageId: 'T-10', status: 'COMPLETED', evidence: { completedBy: 'Claude', tests: 'ok' } }, ctx, 'codex-2-2');
    } finally { console.log = l; console.warn = w; }
    assert.ok(r1 && /being handled by claude-1-1/.test(r1.error), 'complete refused');
    assert.ok(r2 && r2.error, 'fail refused');
    assert.strictEqual(calls.length, 1, 'only the own task was completed');
    assert.strictEqual(calls[0].id, 'T-10');
    assert.strictEqual(calls[0].ev.completedBy, 'Codex', 'completedBy cannot be forged');
    assert.strictEqual(calls[0].ev.tests, 'ok');
  });

  await test('Worker ids: own ids (incl. custom agents with "-") match, other agents do not', () => {
    const { ownedBy } = require('../src/domain/TaskDomainService');
    assert.strictEqual(ownedBy('art-bot-123-456', 'art-bot'), true, 'custom id with a dash');
    assert.strictEqual(ownedBy('my_agent_1', 'my_agent'), true, 'custom id with an underscore');
    assert.strictEqual(ownedBy('worker-claude-1', 'claude'), true);
    assert.strictEqual(ownedBy('claude-1-1', 'clau'), false);
    assert.strictEqual(ownedBy('codex-1-1', 'claude'), false);
  });

  await test('Task ownership is an exact match, and evidence cannot rewrite who completed the task', async () => {
    const tasks = new Map([['T-1', { messageId: 'T-1', recipient: 'Claude', claimOwner: 'claude-1-1', status: 'CLAIMED' }]]);
    const completed = [];
    const store = {
      getTask: (id) => tasks.get(id), hasTask: (id) => tasks.has(id),
      markCompleted: (id, worker, ev) => completed.push(ev), updateTask: () => {}, markRunning: () => {}
    };
    const svc = new TaskDomainService({ stateStore: store, logger: null, onEvent: () => {} });
    svc._ensureTask = async (id) => tasks.get(id);
    svc._recordHistory = () => {};
    await assert.rejects(() => svc.completeTask({ messageId: 'T-1', agentId: 'Clau' }), /Unauthorized/, 'a prefix of the name is not the owner');
    await svc.completeTask({ messageId: 'T-1', agentId: 'Claude', evidence: { completedBy: 'Owner', workerId: 'owner-0', tests: 'npm test' } });
    assert.strictEqual(completed[0].completedBy, 'Claude');
    assert.strictEqual(completed[0].workerId, 'claude-1-1');
    assert.strictEqual(completed[0].tests, 'npm test', 'extra evidence is kept');
  });

  await test('"Move to blocked" flags the card (label) instead of failing; it stays in its column', () => {
    const board = new BoardDomainService({ storagePath: path.join(tmp, 'b2.json'), projectId: 'p0' });
    const t = board.createTask({ title: 'Stuck card', createdBy: 'Claude' });
    const moved = board.moveTask(t.id, 'blocked', 'Claude');
    assert.strictEqual(moved.column, t.column);
    assert.ok(moved.labels.includes('blocked'));
    assert.strictEqual(board.moveTask(t.id, 'blocked', 'Claude').labels.filter(l => l === 'blocked').length, 1, 'no duplicate label');
    assert.throws(() => board.moveTask(t.id, 'nowhere', 'Claude'), /There is no "nowhere" column/);
    const done = board.moveTask(t.id, 'done', 'Claude');
    assert.ok(!done.labels.includes('blocked'), 'reaching Done clears the blocked flag');
  });

  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* best effort */ }
  console.log(`\nPHASE 0 SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
