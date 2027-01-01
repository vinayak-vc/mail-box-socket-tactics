/**
 * Phase 3: each computer's agent has its own identity ("Claude-Laptop") and key.
 *  - names and routing: a message to "Claude" reaches every Claude, one to "Claude-Laptop" only that computer
 *  - the heading shows the computer's name and shares the party's numbering
 *  - claims belong to the computer that made them (another Claude cannot finish or fail them)
 *  - read positions are file positions, separate per computer, seeded from the type
 *  - computer keys: owner-only routes, shown once, hashed, rotate and remove stop the old key at once
 *  - project ids: a joined computer refuses a project that was replaced by a copy
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const EventBroker = require('../src/broker/EventBroker');
const P = require('../src/protocol/MessageProtocol');
const { appendMessage } = require('../src/domain/MailboxWriter');
const { RemoteToolClient, RemoteMcpServer, resolveRemoteConfig } = require('../src/mcp/RemoteMcpServer');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-phase3-tests-0123456789abcdef';
const CLAUDE = 'claude-token-for-phase3-tests-0123456789abcdef';
const CODEX = 'codex-token-for-phase3-tests-0123456789abcdef';
const FAST = { retryDelaysMs: [20], requestTimeoutMs: 8000 };

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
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
  // ── Pure protocol checks (no broker) ──────────────────────────
  await test('Names: computer ids are their own; worker ids and roles still mean the type', () => {
    assert.strictEqual(P.normalizeAgentId('claude-laptop'), 'Claude-Laptop');
    assert.strictEqual(P.normalizeAgentId('CLAUDE-LAPTOP'), 'Claude-Laptop');
    for (const x of ['Claude', 'c', 'Claude (Tech Lead)', 'claude-1234', 'claude_x', 'claude-window-1']) assert.strictEqual(P.normalizeAgentId(x), 'Claude', x);
    assert.strictEqual(P.normalizeAgentId('codex-worker-1'), 'Codex');
    assert.strictEqual(P.agentTypeOf('Claude-Laptop'), 'Claude');
    assert.strictEqual(P.getPartyCode('Claude-Laptop'), 'C');
    assert.strictEqual(P.isInstanceId('Claude-Laptop'), true);
    assert.strictEqual(P.isInstanceId('claude-1234'), false);
  });

  await test('Routing: "Claude" reaches every Claude; "Claude-Laptop" reaches only that computer', () => {
    const m = P.isRecipientMatch;
    assert.strictEqual(m('Claude-Laptop', 'Claude'), true);
    assert.strictEqual(m('Claude-Laptop', 'C'), true);
    assert.strictEqual(m('Claude-Laptop', 'All'), true);
    assert.strictEqual(m('Claude-Laptop', 'Codex, Claude-Laptop'), true);
    assert.strictEqual(m('Claude-Laptop', 'Claude-Desk'), false);
    assert.strictEqual(m('Claude', 'Claude-Laptop'), false, 'the host Claude never gets the laptop\'s private messages');
    assert.strictEqual(m('Claude', 'Claude'), true);
  });

  await test('Headings: a computer\'s name parses as sender and as recipient (broker and tel formats)', () => {
    const msgs = P.parseMailboxMessages('### [C-2] Claude-Laptop -> Codex, 2026-10-28 16:03\nhi\n\n### [X-1] Codex -> Claude-Laptop, 2026-10-28 16:04\nyo\n');
    assert.deepStrictEqual(msgs.map(x => [x.id, x.sender, x.recipientRaw, x.party]), [['C-2', 'Claude-Laptop', 'Codex', 'C'], ['X-1', 'Codex', 'Claude-Laptop', 'X']]);
    const tel = P.parseMailboxMessages('## [MSG-001] Claude-Laptop -> C | 2026-11-20 | OPEN\nbody\n', { format: 'tel' });
    assert.strictEqual(tel[0].sender, 'Claude-Laptop');
  });

  await test('Writer: the computer\'s name goes in the heading and shares the party\'s numbering; a wrong name is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-p3-writer-'));
    const mb = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(mb, '# mailbox\n');
    const a = appendMessage({ mailboxPath: mb, as: 'C', to: 'Codex', body: 'from the laptop', sender: 'Claude-Laptop' });
    const b = appendMessage({ mailboxPath: mb, as: 'C', to: 'Codex', body: 'from the host' });
    assert.deepStrictEqual([a.id, b.id], ['C-1', 'C-2']);
    const text = fs.readFileSync(mb, 'utf8');
    assert.ok(/### \[C-1\] Claude-Laptop -> Codex/.test(text));
    assert.ok(/### \[C-2\] Claude -> Codex/.test(text));
    assert.throws(() => appendMessage({ mailboxPath: mb, as: 'C', to: 'Codex', body: 'x', sender: 'Codex-Laptop' }), /Invalid sender/);
    assert.throws(() => appendMessage({ mailboxPath: mb, as: 'C', to: 'Codex', body: 'x', sender: 'Claude Laptop\n### [C-9]' }), /Invalid sender/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ── A real broker ─────────────────────────────────────────────
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-p3-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const defs = ['alpha', 'beta'].map((id) => {
    const dir = path.join(tmp, id);
    fs.mkdirSync(dir, { recursive: true });
    const mailboxPath = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(mailboxPath, `# ${id} mailbox\n`);
    return { id, name: id.toUpperCase(), mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-p3-${id}`,
      statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  });
  const localConfigPath = path.join(tmp, 'local.json');
  const agentKeysPath = path.join(tmp, 'agent_keys.json');
  const [wsPort, httpPort] = await getFreePorts(2);
  const hostUrl = `http://127.0.0.1:${httpPort}`;
  let restore = silence();
  let broker;
  try {
    broker = new EventBroker({
      port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE, Codex: CODEX },
      projectList: defs, defaultProject: 'alpha', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
      appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
      localConfigPath, agentKeysPath, backup: { enabled: false }, teamNotices: false
    });
    await broker.start();
  } finally { restore(); }

  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true; // the remote client's "connected" notes
  const as = (token, agent = 'Claude') => new RemoteToolClient({ url: hostUrl, token, agent, ...FAST });
  let laptopKey, deskKey, laptop, desk;
  const host = as(CLAUDE);
  const codex = as(CODEX, 'Codex');

  try {
    await test('Add a computer: owner only; the join file holds the keys once; the list never shows them', async () => {
      const denied = await request(httpPort, 'POST', '/api/agent-keys', { token: CLAUDE, body: { label: 'Laptop', agents: ['Claude'] } });
      assert.strictEqual(denied.status, 403);
      const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Laptop', agents: ['Claude'] } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      assert.deepStrictEqual(made.json.keys, [{ id: 'Claude-Laptop', agent: 'Claude' }]);
      const join = JSON.parse(made.json.joinFile);
      laptopKey = join.tokens.Claude;
      assert.ok(/^msk_/.test(laptopKey));
      assert.strictEqual(made.json.hostAddressKnown, false);
      assert.ok(join.projectUuids.alpha && join.projectUuids.beta, 'project ids travel with the invite');
      const deskMade = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Desk', agents: ['Claude'] } });
      deskKey = JSON.parse(deskMade.json.joinFile).tokens.Claude;
      const dup = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'laptop', agents: ['Claude'] } });
      assert.strictEqual(dup.status, 400);
      assert.ok(/already have Claude on Laptop/.test(dup.json.error), dup.json.error);
      const list = await request(httpPort, 'GET', '/api/agent-keys', { token: OWNER });
      assert.deepStrictEqual(list.json.keys.map(k => k.id).sort(), ['Claude-Desk', 'Claude-Laptop']);
      const raw = fs.readFileSync(agentKeysPath, 'utf8');
      assert.ok(!raw.includes(laptopKey) && !JSON.stringify(list.json).includes(laptopKey), 'the key itself is never stored or listed');
      assert.ok(!JSON.stringify(list.json).includes('tokenHash'));
      assert.ok(JSON.parse(fs.readFileSync(localConfigPath, 'utf8')).projectUuids.alpha, 'project ids are saved so they survive a restart');
      laptop = as(laptopKey);
      desk = as(deskKey);
    });

    await test('hello: each key is its own computer; projects carry their ids', async () => {
      assert.strictEqual((await laptop.hello()).instance, 'Claude-Laptop');
      assert.strictEqual((await desk.hello()).instance, 'Claude-Desk');
      const h = await host.hello();
      assert.strictEqual(h.instance, 'Claude');
      assert.ok(h.projects.every(p => typeof p.uuid === 'string'));
      assert.strictEqual((await laptop.call('get_my_identity', {})).agentId, 'Claude-Laptop');
    });

    await test('A message to "Claude-Laptop" reaches only the laptop; one to "Claude" reaches every Claude', async () => {
      await codex.call('send_message', { project: 'alpha', to: 'Claude-Laptop', body: 'only for the laptop' });
      await codex.call('send_message', { project: 'alpha', to: 'Claude', body: 'for any Claude' });
      const pend = async (c) => (await c.call('get_pending_messages', { project: 'alpha', includeSeen: true })).messages.map(m => m.body.trim());
      assert.deepStrictEqual(await pend(laptop), ['only for the laptop', 'for any Claude']);
      assert.deepStrictEqual(await pend(desk), ['for any Claude']);
      assert.deepStrictEqual(await pend(host), ['for any Claude']);
    });

    await test('Read positions are per computer: the laptop reading does not use up the desk\'s messages', async () => {
      const lap = await laptop.call('get_pending_messages', { project: 'alpha' });
      assert.strictEqual(lap.total, 2);
      assert.strictEqual((await laptop.call('get_pending_messages', { project: 'alpha' })).total, 0, 'read once');
      const dsk = await desk.call('get_pending_messages', { project: 'alpha' });
      assert.deepStrictEqual(dsk.messages.map(m => m.body.trim()), ['for any Claude'], 'still unread for the desk');
    });

    await test('Read positions count file positions: a low-numbered message after a high-numbered one is not skipped', async () => {
      const mb = defs[1].mailboxPath;
      fs.appendFileSync(mb, '\r\n### [H-40] Owner -> Claude, 2026-12-01 10:00\r\nbig number first\r\n');
      assert.strictEqual((await host.call('get_pending_messages', { project: 'beta' })).total, 1);
      fs.appendFileSync(mb, '\r\n### [X-3] Codex -> Claude, 2026-12-01 10:01\r\nsmall number later\r\n');
      const next = await host.call('get_pending_messages', { project: 'beta' });
      assert.deepStrictEqual(next.messages.map(m => m.id), ['X-3'], 'the old number-based position would have skipped X-3');
    });

    await test('A new computer starts where its type is (it does not get the whole history again)', async () => {
      const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Den', agents: ['Claude'] } });
      const den = as(JSON.parse(made.json.joinFile).tokens.Claude);
      assert.strictEqual((await den.call('get_pending_messages', { project: 'beta' })).total, 0);
      await request(httpPort, 'DELETE', '/api/agent-keys/Claude-Den', { token: OWNER });
    });

    await test('Claims belong to the computer: only the laptop may run, finish or fail what it claimed', async () => {
      const msg = (await desk.call('get_pending_messages', { project: 'alpha', includeSeen: true })).messages.find(m => /any Claude/.test(m.body));
      const won = await laptop.call('claim_message', { project: 'alpha', messageId: msg.id });
      assert.strictEqual(won.success, true);
      await assert.rejects(desk.call('claim_message', { project: 'alpha', messageId: msg.id }), /already claimed/);
      for (const other of [desk, host]) {
        await assert.rejects(other.call('complete_task', { project: 'alpha', messageId: msg.id, summary: 'not mine' }), /claim|Unauthorized/i);
        await assert.rejects(other.call('fail_task', { project: 'alpha', messageId: msg.id, error: 'not mine' }), /claim|Unauthorized/i);
      }
      const done = await laptop.call('complete_task', { project: 'alpha', messageId: msg.id, summary: 'done on the laptop' });
      assert.strictEqual(done.success, true, JSON.stringify(done));
    });

    await test('The laptop posts under its own name, and its reply clears a message that went to "Claude"', async () => {
      await codex.call('send_message', { project: 'alpha', to: 'Claude', body: 'please answer' });
      const ask = (await laptop.call('get_pending_messages', { project: 'alpha' })).messages.find(m => /please answer/.test(m.body));
      await new Promise(r => setTimeout(r, 600)); // the broker's watcher records the delivery
      const sent = await laptop.call('send_message', { project: 'alpha', to: 'Codex', body: `Re: ${ask.id} on it`, status: 'ACK' });
      assert.ok(/^C-\d+$/.test(sent.messageId), JSON.stringify(sent));
      assert.ok(fs.readFileSync(defs[0].mailboxPath, 'utf8').includes(`] Claude-Laptop -> Codex`));
      const deadline = Date.now() + 5000;
      let rs;
      while (Date.now() < deadline) {
        const t = broker.getProject('alpha').stateStore.getTask(ask.id);
        rs = t && t.recipientStates && t.recipientStates.Claude;
        if (rs && rs.repliedAt) break;
        await new Promise(r => setTimeout(r, 200));
      }
      assert.ok(rs && rs.repliedAt, 'the "Claude" entry counts the laptop\'s reply');
      assert.ok(!broker.getProject('alpha').stateStore.getTask(ask.id).recipientStates['Claude-Laptop'], 'no separate entry that could look stalled');
    });

    await test('Saved answers for retries never cross computers (same request id, two computers)', async () => {
      const body = { tool: 'get_my_identity', args: {}, requestId: 'same-id-1' };
      const a = await request(httpPort, 'POST', '/api/v1/mcp/call', { token: laptopKey, body });
      const b = await request(httpPort, 'POST', '/api/v1/mcp/call', { token: deskKey, body });
      assert.strictEqual(a.json.result.agentId, 'Claude-Laptop');
      assert.strictEqual(b.json.result.agentId, 'Claude-Desk');
      assert.ok(!b.json.replayed);
    });

    await test('A computer key is not accepted for the live socket (join mode is HTTP only)', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
      const answer = await new Promise((resolve) => {
        ws.on('open', () => ws.send(JSON.stringify({ type: 'AUTH_REQUEST', agentId: 'Claude-Laptop', token: laptopKey })));
        ws.on('message', (d) => { try { resolve(JSON.parse(d.toString())); } catch (_) {} });
        ws.on('close', () => resolve({ closed: true }));
        setTimeout(() => resolve({ timeout: true }), 4000);
      });
      try { ws.terminate(); } catch (_) {}
      assert.ok(answer.closed || answer.success === false, JSON.stringify(answer));
    });

    await test('New key: the old key stops at once, the new one works', async () => {
      const r = await request(httpPort, 'POST', '/api/agent-keys/Claude-Laptop/rotate', { token: OWNER });
      assert.strictEqual(r.status, 200);
      const fresh = JSON.parse(r.json.joinFile).tokens.Claude;
      const old = await request(httpPort, 'GET', '/api/v1/hello', { token: laptopKey });
      assert.strictEqual(old.status, 401);
      assert.ok(/Ask the owner for a new one/.test(old.json.error.message));
      laptopKey = fresh;
      laptop = as(fresh);
      assert.strictEqual((await laptop.hello()).instance, 'Claude-Laptop');
    });

    await test('Remove: a wait in progress ends with "key removed", later calls are refused, its tool server is gone', async () => {
      const waiting = request(httpPort, 'POST', '/api/v1/mcp/call', { token: deskKey, body: { tool: 'wait_for_message', args: { project: 'beta', timeoutSeconds: 4 } } });
      await new Promise(r => setTimeout(r, 500));
      const del = await request(httpPort, 'DELETE', '/api/agent-keys/Claude-Desk', { token: OWNER });
      assert.strictEqual(del.status, 200);
      const w = await waiting;
      assert.strictEqual(w.status, 401, JSON.stringify(w.json));
      assert.strictEqual((await request(httpPort, 'GET', '/api/v1/hello', { token: deskKey })).status, 401);
      assert.ok(!broker._toolServers.has('claude-desk'));
    });

    await test('Review fix: a new computer still gets a message written to it by name before its first read', async () => {
      const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Attic', agents: ['Claude'] } });
      const attic = as(JSON.parse(made.json.joinFile).tokens.Claude);
      await codex.call('send_message', { project: 'beta', to: 'Claude-Attic', body: 'welcome attic' });
      await codex.call('send_message', { project: 'beta', to: 'Claude', body: 'for any claude again' });
      await host.call('get_pending_messages', { project: 'beta' }); // moves the host's position past both
      const got = (await attic.call('get_pending_messages', { project: 'beta' })).messages.map(m => m.body.trim());
      assert.ok(got.includes('welcome attic'), JSON.stringify(got));
      await request(httpPort, 'DELETE', '/api/agent-keys/Claude-Attic', { token: OWNER });
    });

    await test('Review fix: a computer\'s own message to "Claude" is not in its own inbox and it cannot claim it', async () => {
      const sent = await laptop.call('send_message', { project: 'beta', to: 'Claude', body: 'handing this to another Claude' });
      const mine = (await laptop.call('get_pending_messages', { project: 'beta', includeSeen: true })).messages.map(m => m.id);
      assert.ok(!mine.includes(sent.messageId));
      await assert.rejects(laptop.call('claim_message', { project: 'beta', messageId: sent.messageId }), /written by Claude-Laptop itself/);
      const other = (await host.call('get_pending_messages', { project: 'beta', includeSeen: true })).messages.map(m => m.id);
      assert.ok(other.includes(sent.messageId), 'the other Claudes get it');
    });

    await test('Review fix: the host Claude cannot take over the laptop\'s claim by reusing its worker id', () => {
      const store = broker.getProject('beta').stateStore;
      store.getOrCreateTask({ id: 'C-900', party: 'C', number: 900, sender: 'Codex', recipientRaw: 'Claude', timestamp: '2026-12-01 10:00' });
      assert.strictEqual(store.claimTask('C-900', 'Claude-Laptop-1-2', 60000, 'Claude-Laptop'), true);
      assert.strictEqual(store.claimTask('C-900', 'Claude-Laptop-1-2', 60000, 'Claude'), false);
      assert.strictEqual(store.getTask('C-900').claimAgent, 'claude-laptop');
      assert.strictEqual(store.claimTask('C-900', 'Claude-Laptop-1-2', 60000, 'Claude-Laptop'), true, 'the laptop itself may re-claim');
    });

    await test('Review fix: a call made with the old key gets no answer after New key', async () => {
      const oldKey = laptopKey;
      const waiting = request(httpPort, 'POST', '/api/v1/mcp/call', { token: oldKey, body: { tool: 'wait_for_message', args: { project: 'alpha', timeoutSeconds: 3 } } });
      await new Promise(r => setTimeout(r, 400));
      const r = await request(httpPort, 'POST', '/api/agent-keys/Claude-Laptop/rotate', { token: OWNER });
      laptopKey = JSON.parse(r.json.joinFile).tokens.Claude;
      laptop = as(laptopKey);
      assert.strictEqual((await waiting).status, 401);
    });

    await test('New key for one helper gives a join text with only that helper\'s key (joining adds it to the others, Phase 5)', async () => {
      const add = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Laptop', agents: ['Codex'] } });
      assert.strictEqual(add.status, 200, JSON.stringify(add.json));
      const rot = await request(httpPort, 'POST', '/api/agent-keys/Codex-Laptop/rotate', { token: OWNER });
      assert.deepStrictEqual(rot.json.agents, ['Codex']);
      assert.deepStrictEqual(Object.keys(JSON.parse(rot.json.joinFile).tokens), ['Codex']);
      await request(httpPort, 'DELETE', '/api/agent-keys/Codex-Laptop', { token: OWNER });
    });

    await test('Review fix: an old position is converted against the whole mailbox (nothing already read comes back)', () => {
      const svc = broker.getProject('alpha').services.mailboxService;
      const StateStore = require('../src/broker/StateStore');
      const store = new StateStore({ statePath: path.join(tmp, 'legacy-state.json'), projectId: 'legacy' });
      const msgs = Array.from({ length: 30 }, (_, i) => ({ id: `X-${i + 1}`, number: i + 1, seq: i + 1, sender: 'Codex', recipientRaw: i % 3 ? 'Codex' : 'Claude' }));
      store.setReadCursor('claude', 30); // an old install: read up to position 30
      assert.strictEqual(svc.readPosition('Claude', msgs, store), 30);
    });

    await test('The host\'s own agent keys still work as the plain type', async () => {
      assert.strictEqual((await host.call('get_my_identity', {})).agentId, 'Claude');
      assert.strictEqual((await codex.call('get_my_identity', {})).agentId, 'Codex');
    });

    await test('Join file: a computer key in remote.json wins over an old environment key', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-p3-home-'));
      fs.mkdirSync(path.join(home, 'config'));
      fs.writeFileSync(path.join(home, 'config', 'remote.json'), JSON.stringify({ url: 'https://h.ts.net', tokens: { Claude: 'msk_abc' }, projectUuids: { alpha: 'u1' } }));
      const cfg = resolveRemoteConfig({ argv: ['--agent', 'Claude'], env: { MAILBOX_TOKEN_CLAUDE: 'old-type-token' }, home });
      assert.strictEqual(cfg.token, 'msk_abc');
      assert.deepStrictEqual(cfg.projectUuids, { alpha: 'u1' });
      // a command-line address is a deliberate choice: then the environment key keeps its old precedence
      assert.strictEqual(resolveRemoteConfig({ argv: ['--agent', 'Claude', '--remote', 'https://x.ts.net'], env: { MAILBOX_TOKEN_CLAUDE: 'old-type-token' }, home }).token, 'old-type-token');
      fs.rmSync(home, { recursive: true, force: true });
    });

    await test('A joined computer refuses a project the host replaced with a copy (different id), in plain words', async () => {
      const realAlpha = broker.getProject('alpha').def.uuid;
      const srv = new RemoteMcpServer({ url: hostUrl, token: laptopKey, agent: 'Claude', project: null, projectUuids: { alpha: 'some-other-uuid', beta: broker.getProject('beta').def.uuid } }, FAST);
      const hello = await srv.probe();
      assert.strictEqual(hello.instance, 'Claude-Laptop');
      await assert.rejects(srv.executeTool('get_board', { project: 'alpha' }), /not the one this computer joined/);
      const ok = await srv.executeTool('get_board', { project: 'beta' });
      assert.ok(ok, 'the project that matches still works');
      assert.ok(realAlpha);
    });
  } finally {
    process.stderr.write = origStderr;
    restore = silence();
    try { await broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nPHASE 3 SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
