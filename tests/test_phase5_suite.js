/**
 * Phase 5: join a team from the dashboard (no hand-copied files).
 * Two brokers in one process: the HOST (makes computer keys) and the JOINING computer (Settings > Team).
 *  - the team routes are owner-only and only for this computer's own dashboard
 *  - a join is tested first and only saved when the host answers; keys never come back in answers or the snapshot
 *  - another host needs a confirmation; Leave team removes the file
 *  - the host saves "Address other computers use" and puts it in the join text; the zrok share token is never sent out
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const { getFreePorts } = require('./free_port');

const HOST_OWNER = 'host-owner-token-for-phase5-tests-0123456789';
const JOIN_OWNER = 'join-owner-token-for-phase5-tests-0123456789';
const JOIN_CLAUDE = 'join-claude-token-for-phase5-tests-0123456789';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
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
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch (_) {} resolve({ status: res.statusCode, json, raw: out }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function makeBroker(root, name, ports, extra = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  fs.writeFileSync(mailboxPath, `# ${name} mailbox\n`);
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-p5-${name}`,
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  return {
    dir,
    configDir: path.join(dir, 'config'),
    broker: new EventBroker({
      port: ports[0], httpPort: ports[1], projectList: [def], defaultProject: 'alpha',
      registryPath: path.join(dir, 'reg.json'), logFilePath: path.join(dir, 'log.jsonl'),
      appsPath: path.join(dir, 'apps.json'), appRequestsPath: path.join(dir, 'req.json'), usageStoragePath: path.join(dir, 'usage.json'),
      localConfigPath: path.join(dir, 'config', 'local.json'), agentKeysPath: path.join(dir, 'agent_keys.json'), backup: { enabled: false },
      ...extra
    })
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-p5-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const [hw, hh, jw, jh] = await getFreePorts(4);
  // a stand-in for the remote-access tunnel: it must never hand its share token to the dashboard
  const fakeZrok = { status: 'DISCONNECTED', getStatus() { return { enabled: true, status: this.status, publicUrl: this.status === 'CONNECTED' ? 'https://abc.share.zrok.io' : null, shareToken: 'secret-share-token-xyz' }; } };
  const host = makeBroker(tmp, 'host', [hw, hh], { authToken: HOST_OWNER, zrokManager: fakeZrok });
  const joiner = makeBroker(tmp, 'joiner', [jw, jh], { authToken: JOIN_OWNER, agentTokens: { Claude: JOIN_CLAUDE } });
  let restore = silence();
  try { await host.broker.start(); await joiner.broker.start(); } finally { restore(); }

  const origin = { Origin: `http://127.0.0.1:${jh}` };
  const hostUrl = `http://127.0.0.1:${hh}`;
  let joinText;

  try {
    await test('Host: "Address other computers use" is checked, saved, and used in the join text', async () => {
      const bad = await request(hh, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label: 'Laptop', agents: ['Claude'], hostAddress: 'http://192.168.1.5:8766' } });
      assert.strictEqual(bad.status, 400);
      assert.ok(/plain http/.test(bad.json.error), bad.json.error);
      const made = await request(hh, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label: 'Laptop', agents: ['Claude'], hostAddress: hostUrl } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      assert.strictEqual(JSON.parse(made.json.joinFile).url, hostUrl);
      assert.strictEqual(made.json.hostAddressKnown, true);
      joinText = made.json.joinFile;
      const list = await request(hh, 'GET', '/api/agent-keys', { token: HOST_OWNER });
      assert.strictEqual(list.json.hostAddress, hostUrl);
    });

    await test('Host: an address sent from another computer is ignored; a saved address wins over the tunnel\'s', async () => {
      await request(hh, 'POST', '/api/agent-keys/Claude-Laptop/rotate', { token: HOST_OWNER, body: { hostAddress: 'https://elsewhere.ts.net' }, headers: { 'X-Forwarded-For': '1.2.3.4' } });
      assert.strictEqual((await request(hh, 'GET', '/api/agent-keys', { token: HOST_OWNER })).json.hostAddress, hostUrl);
      fakeZrok.status = 'CONNECTED';
      // the owner's saved address is their explicit choice (e.g. a corrected address): it stays
      assert.strictEqual((await request(hh, 'GET', '/api/agent-keys', { token: HOST_OWNER })).json.hostAddress, hostUrl);
      // with nothing saved, the connected tunnel's address is used
      await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: '' }, headers: { Origin: hostUrl } });
      assert.strictEqual((await request(hh, 'GET', '/api/agent-keys', { token: HOST_OWNER })).json.hostAddress, 'https://abc.share.zrok.io');
      await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: hostUrl }, headers: { Origin: hostUrl } });
      fakeZrok.status = 'DISCONNECTED';
      // the rotate above replaced the laptop's key: make a fresh join text for the next tests
      const r = await request(hh, 'POST', '/api/agent-keys/Claude-Laptop/rotate', { token: HOST_OWNER });
      joinText = r.json.joinFile;
    });

    await test('The zrok share token is never in the snapshot or /health', async () => {
      const snap = await request(hh, 'GET', '/api/snapshot', { token: HOST_OWNER });
      const health = await request(hh, 'GET', '/health', { token: HOST_OWNER });
      assert.ok(!snap.raw.includes('secret-share-token-xyz') && !health.raw.includes('secret-share-token-xyz'));
      assert.strictEqual(snap.json.zrok.status, 'DISCONNECTED');
    });

    await test('Team routes: owner only, this computer\'s own dashboard only', async () => {
      assert.strictEqual((await request(jh, 'GET', '/api/team')).status, 401);
      assert.strictEqual((await request(jh, 'GET', '/api/team', { token: JOIN_CLAUDE })).status, 403);
      const fwd = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: joinText }, headers: { ...origin, 'X-Forwarded-For': '1.2.3.4' } });
      assert.strictEqual(fwd.status, 403);
      const noOrigin = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: joinText } });
      assert.strictEqual(noOrigin.status, 403);
      assert.ok(/only be done in MailSocket on this computer/.test(noOrigin.json.error));
      const status = await request(jh, 'GET', '/api/team', { token: JOIN_OWNER });
      assert.deepStrictEqual(status.json, { joined: false, host: null, agents: [], fileProblem: null });
    });

    await test('A join that cannot reach the host saves nothing; a text that is not a join text is refused in plain words', async () => {
      const dead = JSON.parse(joinText);
      dead.url = 'http://127.0.0.1:1';
      const r = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: JSON.stringify(dead) }, headers: origin });
      assert.strictEqual(r.status, 400, JSON.stringify(r.json));
      assert.strictEqual(r.json.state, 'unreachable');
      assert.ok(!fs.existsSync(path.join(joiner.configDir, 'remote.json')), 'nothing written');
      const junk = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: 'hello' }, headers: origin });
      assert.strictEqual(junk.status, 400);
      assert.ok(/not a MailSocket join text/.test(junk.json.error), junk.json.error);
    });

    await test('Join: tested first, then saved; the answer says who this computer is and never contains a key', async () => {
      const r = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: joinText }, headers: origin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.state, 'connected');
      assert.strictEqual(r.json.agents[0].connectedAs, 'Claude-Laptop');
      assert.ok(!r.raw.includes('msk_'), 'no key in the answer');
      const file = JSON.parse(fs.readFileSync(path.join(joiner.configDir, 'remote.json'), 'utf8'));
      assert.ok(/^msk_/.test(file.tokens.Claude));
      const snap = await request(jh, 'GET', '/api/snapshot', { token: JOIN_OWNER });
      assert.strictEqual(snap.json.team.joined, true);
      assert.deepStrictEqual(snap.json.team.agents, ['Claude']);
      assert.ok(!snap.raw.includes('msk_'), 'no key in the snapshot');
      const test2 = await request(jh, 'POST', '/api/team/test', { token: JOIN_OWNER, headers: origin });
      assert.strictEqual(test2.json.state, 'connected');
    });

    await test('A second join text for the same host adds its key; another host needs a confirmation', async () => {
      const add = await request(hh, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label: 'Laptop', agents: ['Codex'] } });
      const r = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: add.json.joinFile }, headers: origin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const file = JSON.parse(fs.readFileSync(path.join(joiner.configDir, 'remote.json'), 'utf8'));
      assert.deepStrictEqual(Object.keys(file.tokens).sort(), ['Claude', 'Codex'], 'the Claude key was kept');
      const other = JSON.parse(add.json.joinFile);
      other.url = `http://localhost:${hh}`; // the same broker under another name counts as another host
      const c = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: JSON.stringify(other) }, headers: origin });
      assert.strictEqual(c.status, 409);
      assert.strictEqual(c.json.needsConfirm, true);
      assert.ok(/will leave that team/.test(c.json.error), c.json.error);
    });

    await test('Review fix: a key the host removed is dropped on the next join; the other helper stays joined', async () => {
      await request(hh, 'DELETE', '/api/agent-keys/Codex-Laptop', { token: HOST_OWNER });
      const again = await request(hh, 'POST', '/api/agent-keys/Claude-Laptop/rotate', { token: HOST_OWNER });
      const r = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: again.json.joinFile }, headers: origin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.ok(r.json.agents.some(a => a.agent === 'Claude' && a.ok));
      const file = JSON.parse(fs.readFileSync(path.join(joiner.configDir, 'remote.json'), 'utf8'));
      assert.deepStrictEqual(Object.keys(file.tokens), ['Claude'], 'the refused Codex key is gone');
    });

    await test('Review fix: the host can change or clear "Address other computers use" (this computer only)', async () => {
      const bad = await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: 'http://10.0.0.5' }, headers: { Origin: hostUrl } });
      assert.strictEqual(bad.status, 400);
      const ok = await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: 'https://host-pc.tail1.ts.net/' }, headers: { Origin: hostUrl } });
      assert.strictEqual(ok.json.hostAddress, 'https://host-pc.tail1.ts.net');
      assert.strictEqual((await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: 'https://x.ts.net' } })).status, 403, 'needs Origin');
      const cleared = await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: '' }, headers: { Origin: hostUrl } });
      assert.strictEqual(cleared.json.hostAddress, null);
    });

    await test('Review fix: a damaged team file is not "joined" in the snapshot; an older one-key file still works', async () => {
      const file = path.join(joiner.configDir, 'remote.json');
      const saved = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, '{ not json');
      const snap = await request(jh, 'GET', '/api/snapshot', { token: JOIN_OWNER });
      assert.strictEqual(snap.json.team.joined, false);
      assert.strictEqual(snap.json.team.damaged, true);
      const legacy = JSON.parse(saved);
      fs.writeFileSync(file, JSON.stringify({ url: legacy.url, token: legacy.tokens.Claude, agent: 'Claude' }));
      const t = await request(jh, 'POST', '/api/team/test', { token: JOIN_OWNER, headers: origin });
      assert.strictEqual(t.json.state, 'connected', JSON.stringify(t.json));
    });

    await test('Leave team removes the settings; the snapshot says not joined', async () => {
      const r = await request(jh, 'DELETE', '/api/team', { token: JOIN_OWNER, headers: origin });
      assert.strictEqual(r.status, 200);
      assert.ok(!fs.existsSync(path.join(joiner.configDir, 'remote.json')));
      assert.strictEqual((await request(jh, 'GET', '/api/snapshot', { token: JOIN_OWNER })).json.team.joined, false);
      assert.strictEqual((await request(jh, 'POST', '/api/team/test', { token: JOIN_OWNER, headers: origin })).status, 404);
    });
  } finally {
    restore = silence();
    try { await host.broker.stop(); await joiner.broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nPHASE 5 SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
