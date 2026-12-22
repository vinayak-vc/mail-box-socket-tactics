/**
 * Phase 2: the remote ("join") tool server for agents on another computer.
 *  - settings: --remote / MAILBOX_REMOTE_URL / config/remote.json; the key is never sent over plain http on an open network
 *  - every tool call runs on the host broker (one source of truth); nothing is written on the joining computer
 *  - retries reuse the request id, so the host never runs a call twice
 *  - an unreachable host or a refused key gives a plain-language error, without the key in it
 *  - long waits are split into host-sized pieces; the connection check keeps the agent shown as online
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const EventBroker = require('../src/broker/EventBroker');
const McpServer = require('../src/mcp/McpServer');
const { RemoteMcpServer, RemoteToolClient, resolveRemoteConfig, isPrivateLink } = require('../src/mcp/RemoteMcpServer');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-remote-client-tests-0123456789';
const CLAUDE = 'claude-token-for-remote-client-tests-0123456789';
const CODEX = 'codex-token-for-remote-client-tests-0123456789';
const FAST = { retryDelaysMs: [20, 20], requestTimeoutMs: 3000 };

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

function rpc(server, method, params = {}, id = 1) {
  return server.handleRequest({ jsonrpc: '2.0', id, method, params });
}
function toolResult(res) {
  assert.ok(!res.error, res.error && res.error.message);
  return JSON.parse(res.result.content[0].text);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-remote-client-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const defs = ['alpha', 'beta'].map((id) => {
    const dir = path.join(tmp, id);
    fs.mkdirSync(dir, { recursive: true });
    const mailboxPath = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(mailboxPath, `# ${id} mailbox\n`);
    return { id, name: id.toUpperCase(), mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-rc-${id}`,
      statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  });
  const [wsPort, httpPort, deadPort] = await getFreePorts(3);
  const hostUrl = `http://127.0.0.1:${httpPort}`;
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

  // stderr notes ("Connected to the host…") are for the agent app's log, not for this test output
  const origStderr = process.stderr.write.bind(process.stderr);
  const stderrLines = [];
  process.stderr.write = (chunk, ...rest) => { stderrLines.push(String(chunk)); return true; };
  const remoteFor = (token, agent = 'Claude', extra = {}) => new RemoteMcpServer({ url: hostUrl, token, agent, project: null, ...extra }, FAST);

  try {
    // ── Settings ────────────────────────────────────────────────
    await test('No host address means normal (local) mode', () => {
      assert.strictEqual(resolveRemoteConfig({ argv: ['--agent', 'Claude'], env: {}, home: tmp }), null);
    });

    await test('--remote and MAILBOX_REMOTE_URL select join mode; the agent key comes from MAILBOX_TOKEN_<AGENT>', () => {
      const a = resolveRemoteConfig({ argv: ['--agent', 'Codex', '--remote', 'https://host.example.ts.net/'], env: { MAILBOX_TOKEN_CODEX: 'k1' } });
      assert.strictEqual(a.url, 'https://host.example.ts.net');
      assert.strictEqual(a.agent, 'Codex');
      assert.strictEqual(a.token, 'k1');
      assert.ok(!a.error);
      const b = resolveRemoteConfig({ argv: [], env: { MAILBOX_REMOTE_URL: 'https://h.ts.net', MCP_AGENT_ID: 'Claude', MAILBOX_TOKEN_CLAUDE: 'k2', MAILBOX_PROJECT: 'beta' } });
      assert.strictEqual(b.token, 'k2');
      assert.strictEqual(b.project, 'beta');
    });

    await test('config/remote.json selects join mode (per-agent keys win over the shared one)', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-rc-home-'));
      fs.mkdirSync(path.join(home, 'config'));
      fs.writeFileSync(path.join(home, 'config', 'remote.json'), JSON.stringify({ url: 'https://h.ts.net', token: 'shared', tokens: { Codex: 'codex-own' } }));
      assert.strictEqual(resolveRemoteConfig({ argv: ['--agent', 'Codex'], env: {}, home }).token, 'codex-own');
      assert.strictEqual(resolveRemoteConfig({ argv: ['--agent', 'Claude'], env: {}, home }).token, 'shared');
      fs.rmSync(home, { recursive: true, force: true });
    });

    await test('Plain http is refused on an open network (the key would travel in the clear), allowed on this computer and Tailscale', () => {
      const open = resolveRemoteConfig({ argv: ['--remote', 'http://203.0.113.5:8766'], env: { MAILBOX_TOKEN_CLAUDE: 'k' } });
      assert.ok(/plain http/.test(open.error), open.error);
      assert.ok(!resolveRemoteConfig({ argv: ['--remote', 'http://100.101.1.2:8766'], env: { MAILBOX_TOKEN_CLAUDE: 'k' } }).error);
      assert.ok(isPrivateLink('localhost') && isPrivateLink('127.0.0.1') && isPrivateLink('[::1]') && isPrivateLink('pc.tail1234.ts.net'));
      assert.ok(!isPrivateLink('100.10.0.1') && !isPrivateLink('192.168.1.5') && !isPrivateLink('example.com'));
      const bad = resolveRemoteConfig({ argv: ['--remote', 'not a url'], env: {} });
      assert.ok(/not a web address/.test(bad.error));
    });

    await test('A missing key is explained, and every tool call repeats the explanation', async () => {
      const cfg = resolveRemoteConfig({ argv: ['--remote', 'https://h.ts.net', '--agent', 'Claude'], env: {} });
      assert.ok(/no key for Claude/.test(cfg.error));
      const res = await rpc(new RemoteMcpServer(cfg, FAST), 'tools/call', { name: 'get_my_identity', arguments: {} });
      assert.ok(/no key for Claude/.test(res.error.message));
    });

    // ── Talking to a real host ──────────────────────────────────
    await test('The connection check says who we are and keeps the agent shown as online on the host', async () => {
      assert.strictEqual(broker.isAgentConnected('codex'), false);
      const hello = await remoteFor(OWNER, 'Codex').probe();
      assert.strictEqual(hello.agent, 'Codex');
      assert.deepStrictEqual(hello.projects.map(p => p.id), ['alpha', 'beta']);
      assert.strictEqual(broker.isAgentConnected('codex'), true);
    });

    await test('initialize and tools/list match the local server (same tools, marked remote)', async () => {
      const srv = remoteFor(CLAUDE);
      const init = await rpc(srv, 'initialize');
      assert.strictEqual(init.result.serverInfo.remote, true);
      assert.strictEqual(init.result.serverInfo.agentId, 'Claude');
      const list = await rpc(srv, 'tools/list');
      const local = McpServer.prototype.getTools.call({}).map(t => t.name);
      assert.deepStrictEqual(list.result.tools.map(t => t.name), local);
      assert.ok((await rpc(srv, 'prompts/get', { name: 'team_onboarding' })).result.messages[0].content.text.length > 0);
    });

    await test('Tool calls run on the host: the identity comes from the key, the card lands in the host\'s board', async () => {
      const srv = remoteFor(CLAUDE);
      assert.strictEqual(toolResult(await rpc(srv, 'tools/call', { name: 'get_my_identity', arguments: {} })).agentId, 'Claude');
      toolResult(await rpc(srv, 'tools/call', { name: 'create_board_task', arguments: { project: 'beta', title: 'Card from the other computer' } }));
      const card = broker.getProject('beta').services.boardService.getBoard().tasks.find(t => t.title === 'Card from the other computer');
      assert.ok(card, 'the host sees the card at once');
      assert.strictEqual(card.createdBy, 'Claude');
    });

    await test('A project pinned on the joining computer (MAILBOX_PROJECT) is used when a call names none', async () => {
      const srv = remoteFor(CLAUDE, 'Claude', { project: 'alpha' });
      toolResult(await rpc(srv, 'tools/call', { name: 'create_board_task', arguments: { title: 'Pinned project card' } }));
      assert.ok(broker.getProject('alpha').services.boardService.getBoard().tasks.some(t => t.title === 'Pinned project card'));
    });

    await test('Tool errors from the host come back as readable errors', async () => {
      const res = await rpc(remoteFor(CLAUDE), 'tools/call', { name: 'create_board_task', arguments: { title: 'No project here' } });
      assert.ok(res.error && /explicit "project"/.test(res.error.message), JSON.stringify(res));
    });

    await test('wait_for_message: a message sent while waiting is delivered; a quiet wait ends with timeout', async () => {
      const srv = remoteFor(CLAUDE);
      const quiet = toolResult(await rpc(srv, 'tools/call', { name: 'wait_for_message', arguments: { project: 'beta', timeoutSeconds: 2 } }));
      assert.strictEqual(quiet.timeout, true);
      assert.strictEqual(quiet.waitedSeconds, 2);
      const waiting = rpc(srv, 'tools/call', { name: 'wait_for_message', arguments: { project: 'beta', timeoutSeconds: 20 } });
      await new Promise(r => setTimeout(r, 1200));
      toolResult(await rpc(remoteFor(CODEX, 'Codex'), 'tools/call', { name: 'send_message', arguments: { project: 'beta', to: 'Claude', body: 'ping from codex' } }));
      const got = toolResult(await waiting);
      assert.strictEqual(got.timeout, false, JSON.stringify(got));
      assert.ok(/ping from codex/.test(JSON.stringify(got.message)));
    });

    await test('A message that arrives between two pieces of a long wait is still delivered (resumeFrom)', async () => {
      const claude = new RemoteToolClient({ url: hostUrl, token: CLAUDE, agent: 'Claude', ...FAST });
      const codex = new RemoteToolClient({ url: hostUrl, token: CODEX, agent: 'Codex', ...FAST });
      const first = await claude.call('wait_for_message', { project: 'alpha', timeoutSeconds: 1 });
      assert.strictEqual(first.timeout, true);
      assert.ok(first.resumeFrom && 'alpha' in first.resumeFrom, JSON.stringify(first));
      await codex.call('send_message', { project: 'alpha', to: 'Claude', body: 'sent in the gap' });
      // without resumeFrom the new message counts as "already there" and the wait would time out
      const next = await claude.call('wait_for_message', { project: 'alpha', timeoutSeconds: 3, resumeFrom: first.resumeFrom });
      assert.strictEqual(next.timeout, false, JSON.stringify(next));
      assert.ok(/sent in the gap/.test(JSON.stringify(next.message)));
    });

    await test('A refused key gives a plain message and never shows the key', async () => {
      const secret = 'wrong-key-that-must-not-leak-12345';
      const res = await rpc(remoteFor(secret), 'tools/call', { name: 'get_my_identity', arguments: {} });
      assert.ok(/did not accept this computer's key/.test(res.error.message), res.error.message);
      assert.ok(!res.error.message.includes(secret));
    });

    await test('An unreachable host: plain message after the retries, nothing written, key not shown', async () => {
      const srv = new RemoteMcpServer({ url: `http://127.0.0.1:${deadPort}`, token: CLAUDE, agent: 'Claude' }, FAST);
      const res = await rpc(srv, 'tools/call', { name: 'send_message', arguments: { project: 'alpha', to: 'Codex', body: 'x' } });
      assert.ok(/can't reach the host computer/.test(res.error.message), res.error.message);
      assert.ok(/Nothing was changed/.test(res.error.message));
      assert.ok(!res.error.message.includes(CLAUDE));
      assert.ok(stderrLines.some(l => /not reachable/.test(l)), 'the agent app log says the host is offline');
    });

    await test('Retries reuse the request id; a 502 from a proxy in front of a stopped host is retried', async () => {
      const seen = [];
      let n = 0;
      const fake = http.createServer((req, res) => {
        let s = '';
        req.on('data', c => { s += c; });
        req.on('end', () => {
          n++;
          seen.push(JSON.parse(s).requestId);
          if (n === 1) return req.socket.destroy(); // connection dropped
          if (n === 2) { res.writeHead(502); return res.end('Bad Gateway'); }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { fine: true } }));
        });
      });
      await new Promise(r => fake.listen(0, '127.0.0.1', r));
      try {
        const client = new RemoteToolClient({ url: `http://127.0.0.1:${fake.address().port}`, token: 't', agent: 'Claude', retryDelaysMs: [10, 10, 10] });
        const out = await client.call('get_my_identity', {});
        assert.deepStrictEqual(out, { fine: true });
        assert.strictEqual(seen.length, 3);
        assert.ok(seen[0] && seen.every(id => id === seen[0]), 'one request id for all attempts');
      } finally { fake.close(); }
    });

    await test('End to end over stdio: McpServer.js --remote works on an empty home and writes nothing there', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-rc-join-'));
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'mcp', 'McpServer.js'), '--agent', 'Claude', '--remote', hostUrl], {
        env: { ...process.env, MAILSOCKET_HOME: home, MAILBOX_TOKEN_CLAUDE: CLAUDE, MAILBOX_REMOTE_URL: '', MAILBOX_PROJECT: '' },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      try {
        const answers = new Map();
        let buf = '';
        child.stdout.on('data', (c) => {
          buf += c;
          let i;
          while ((i = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            if (line.trim()) { const m = JSON.parse(line); answers.set(m.id, m); }
          }
        });
        const send = (id, method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        send(1, 'initialize');
        send(2, 'tools/call', { name: 'get_my_identity', arguments: {} });
        const deadline = Date.now() + 15000;
        while (answers.size < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(answers.get(1).result.serverInfo.remote, true);
        assert.strictEqual(JSON.parse(answers.get(2).result.content[0].text).agentId, 'Claude');
        assert.deepStrictEqual(fs.readdirSync(home), [], 'nothing was written on the joining computer');
      } finally {
        child.kill();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    await test('The app\'s launcher starts join mode when config/remote.json is present', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-rc-launch-'));
      const { installLauncher } = require('../electron/McpLauncher');
      const { launcher } = installLauncher({ codeRoot: path.join(__dirname, '..'), home, version: 'test-join' });
      fs.mkdirSync(path.join(home, 'config'), { recursive: true });
      fs.writeFileSync(path.join(home, 'config', 'remote.json'), JSON.stringify({ url: hostUrl, tokens: { Claude: CLAUDE } }));
      const env = { ...process.env, MAILSOCKET_HOME: home };
      for (const k of ['MAILBOX_REMOTE_URL', 'MAILBOX_TOKEN_CLAUDE', 'MAILBOX_AUTH_TOKEN', 'MAILBOX_PROJECT', 'MCP_AGENT_ID']) delete env[k];
      const child = spawn(process.execPath, [launcher, '--agent', 'Claude'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      try {
        let buf = '';
        child.stdout.on('data', (c) => { buf += c; });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_my_identity', arguments: {} } }) + '\n');
        const deadline = Date.now() + 15000;
        while (!buf.includes('\n') && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
        const msg = JSON.parse(buf.split('\n')[0]);
        assert.strictEqual(JSON.parse(msg.result.content[0].text).agentId, 'Claude', buf);
      } finally {
        child.kill();
        await new Promise(r => setTimeout(r, 300));
        try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) {}
      }
    });
  } finally {
    process.stderr.write = origStderr;
    const r = silence();
    try { await broker.stop(); } catch (_) {} finally { r(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nRemote client suite: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
