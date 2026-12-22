/**
 * Phase 1: the broker runs MailSocket tools for agents on other computers (POST /api/v1/mcp/call, GET /api/v1/hello).
 *  - identity always comes from the token (a name in the request cannot change it)
 *  - the owner token may act for a named, registered agent; an unknown name gets a plain message
 *  - remote calls change the broker's own state (same board, same mailbox): one source of truth
 *  - a retried request id runs the tool once and returns the first answer
 *  - tool errors come back as { ok:false } with a readable message; auth errors as 401
 *  - every remote call is written to the activity log without its arguments
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-remote-v1-tests-0123456789';
const CLAUDE = 'claude-token-for-remote-v1-tests-0123456789';
const CODEX = 'codex-token-for-remote-v1-tests-0123456789';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}

function request(port, method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-remote-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const defs = ['alpha', 'beta'].map((id) => {
    const dir = path.join(tmp, id);
    fs.mkdirSync(dir, { recursive: true });
    const mailboxPath = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(mailboxPath, `# ${id} mailbox\n`);
    return { id, name: id.toUpperCase(), mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-${id}`,
      statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  });
  const [wsPort, httpPort] = await getFreePorts(2);
  const restore = silence();
  let broker;
  try {
    broker = new EventBroker({
      port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE, Codex: CODEX },
      projectList: defs, defaultProject: 'alpha', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
      appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
      localConfigPath: path.join(tmp, 'local.json'), backup: { enabled: false }
    });
    await broker.start();
  } finally { restore(); }

  const call = (token, tool, args = {}, extra = {}) => request(httpPort, 'POST', '/api/v1/mcp/call', { token, body: { tool, args, ...extra } });

  try {
    await test('hello: an agent token tells who you are and which projects exist', async () => {
      const r = await request(httpPort, 'GET', '/api/v1/hello', { token: CLAUDE });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.agent, 'Claude');
      assert.strictEqual(r.json.protocol, 1);
      assert.deepStrictEqual(r.json.projects.map(p => p.id), ['alpha', 'beta']);
      assert.strictEqual(r.json.defaultProject, 'alpha');
    });

    await test('hello / call without a valid token: 401 with a plain message', async () => {
      const a = await request(httpPort, 'GET', '/api/v1/hello', { token: 'wrong' });
      assert.strictEqual(a.status, 401);
      assert.ok(/not allowed to talk to MailSocket/.test(a.json.error.message));
      const b = await call(null, 'get_my_identity');
      assert.strictEqual(b.status, 401);
    });

    await test('The token decides the identity: a Claude token stays Claude even when the request says Codex', async () => {
      const r = await call(CLAUDE, 'get_my_identity', {}, { agent: 'Codex' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.ok, true);
      assert.strictEqual(r.json.result.agentId, 'Claude');
    });

    await test('The owner token can act for a named agent; an unknown name gets a plain message', async () => {
      const ok = await call(OWNER, 'get_my_identity', {}, { agent: 'Codex' });
      assert.strictEqual(ok.json.result.agentId, 'Codex');
      const none = await call(OWNER, 'get_my_identity');
      assert.strictEqual(none.status, 400);
      assert.ok(/Say which agent this is/.test(none.json.error.message));
      const unknown = await call(OWNER, 'get_my_identity', {}, { agent: 'Nobody' });
      assert.strictEqual(unknown.status, 400);
      assert.ok(/no agent called "Nobody"/.test(unknown.json.error.message));
    });

    await test('A remote board card lands in the broker\'s own board (one source of truth)', async () => {
      const r = await call(CLAUDE, 'create_board_task', { project: 'beta', title: 'Remote card' });
      assert.strictEqual(r.json.ok, true, JSON.stringify(r.json));
      const board = broker.getProject('beta').services.boardService.getBoard();
      const card = board.tasks.find(t => t.title === 'Remote card');
      assert.ok(card, 'card visible to the broker immediately');
      assert.strictEqual(card.createdBy, 'Claude');
      assert.strictEqual(broker.getProject('alpha').services.boardService.getBoard().tasks.length, 0, 'other project untouched');
    });

    await test('With several projects a write must name its project (no silent default)', async () => {
      const r = await call(CLAUDE, 'create_board_task', { title: 'No project' });
      assert.strictEqual(r.json.ok, false);
      assert.ok(/explicit "project"/.test(r.json.error.message), r.json.error.message);
    });

    await test('A retried request id runs the tool once and returns the first answer', async () => {
      const before = fs.readFileSync(defs[0].mailboxPath, 'utf8');
      const first = await call(CLAUDE, 'send_message', { project: 'alpha', to: 'Codex', body: 'hello once' }, { requestId: 'req-1' });
      const again = await call(CLAUDE, 'send_message', { project: 'alpha', to: 'Codex', body: 'hello once' }, { requestId: 'req-1' });
      assert.strictEqual(first.json.ok, true, JSON.stringify(first.json));
      assert.strictEqual(again.json.replayed, true);
      assert.deepStrictEqual(again.json.result, first.json.result);
      const after = fs.readFileSync(defs[0].mailboxPath, 'utf8');
      assert.strictEqual(after.split('hello once').length - 1, 1, 'message appended exactly once');
      assert.ok(after.length > before.length);
      // the same request id from ANOTHER agent is a different request
      const codex = await call(CODEX, 'send_message', { project: 'alpha', to: 'Claude', body: 'codex reply' }, { requestId: 'req-1' });
      assert.strictEqual(codex.json.replayed, undefined);
    });

    await test('Tool problems come back as ok:false with a readable message (not a crash)', async () => {
      const a = await call(CLAUDE, 'no_such_tool', { project: 'alpha' });
      assert.strictEqual(a.status, 200);
      assert.strictEqual(a.json.ok, false);
      const b = await call(CLAUDE, 'get_board', { project: 'nope' });
      assert.strictEqual(b.json.ok, false);
      assert.ok(/Unknown project/.test(b.json.error.message));
      const c = await request(httpPort, 'POST', '/api/v1/mcp/call', { token: CLAUDE, body: { args: {} } });
      assert.strictEqual(c.status, 400);
    });

    await test('Long waits are cut to 25 s for remote calls', async () => {
      const srv = broker._toolServerFor('Claude');
      const orig = srv.executeTool.bind(srv);
      let seen = null;
      srv.executeTool = async (tool, args) => { seen = args.timeoutSeconds; return { timeout: true }; };
      try {
        await call(CLAUDE, 'wait_for_message', { project: 'alpha', timeoutSeconds: 600 });
        assert.strictEqual(seen, 25);
      } finally { srv.executeTool = orig; }
    });

    await test('A remote agent shows as online (it has no socket), and its task acks reach the broker', async () => {
      assert.strictEqual(broker.isAgentConnected('Claude'), true, 'seen through /api/v1 in the last minutes');
      assert.strictEqual(broker.isAgentConnected('Antigravity'), false);
      let acked = null;
      const orig = broker.handleMessageAck.bind(broker);
      broker.handleMessageAck = (agent, payload) => { acked = { agent, payload }; };
      try {
        broker._toolServerFor('Claude')._sendToBroker({ type: 'MESSAGE_ACK', project: 'alpha', messageId: 'X-1', status: 'COMPLETED' });
      } finally { broker.handleMessageAck = orig; }
      assert.ok(acked && acked.agent === 'Claude' && acked.payload.messageId === 'X-1', 'ack delivered to the broker');
    });

    await test('A removed project is no longer reachable remotely, and the new default is followed', async () => {
      // the tool server for Claude is cached by now; remove the default project in the "dashboard"
      const restoreLog = silence();
      try { broker.removeProject('alpha'); } finally { restoreLog(); }
      const write = await call(CLAUDE, 'create_board_task', { project: 'alpha', title: 'Into a removed project' });
      assert.strictEqual(write.json.ok, false);
      assert.ok(/Unknown project 'alpha'/.test(write.json.error.message), write.json.error.message);
      const board = await call(CLAUDE, 'get_board', {});
      assert.strictEqual(board.json.ok, true, JSON.stringify(board.json));
      assert.ok(board.json.result.tasks.some(t => t.title === 'Remote card'), 'no project = the broker\'s current default (beta)');
    });

    await test('Every remote call is in the activity log, without its arguments', async () => {
      const events = broker.logger.query ? broker.logger.query({ type: 'REMOTE_TOOL_CALL' }) : broker.logger.events.filter(e => e.type === 'REMOTE_TOOL_CALL');
      assert.ok(events.length >= 3, `logged ${events.length}`);
      assert.ok(events.every(e => !JSON.stringify(e).includes('hello once')), 'message bodies are not logged');
      assert.ok(events.some(e => /Claude ran send_message remotely: ok/.test(e.summary)));
    });
  } finally {
    const r = silence();
    try { await broker.stop(); } finally { r(); }
  }

  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* best effort */ }
  console.log(`\nREMOTE V1 SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
