/**
 * "Ask to join" by the host's address, approved by the owner (no join text copied by hand).
 * Two brokers in one process: the HOST and the JOINING computer.
 *  - look up the host by address: its name and AI helpers
 *  - ask to join: both sides see the same 4-digit code; the owner approves or denies on the host
 *  - approved: the joining computer gets its keys once, tests them, and saves its team settings
 *  - the secret and the keys never reach the joining computer's dashboard; a wrong secret learns nothing
 *  - approving needs this computer's address; anonymous calls are rate limited
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const JoinRequests = require('../src/broker/JoinRequests');
const { getFreePorts } = require('./free_port');

const HOST_OWNER = 'host-owner-token-for-join-tests-0123456789';
const JOIN_OWNER = 'join-owner-token-for-join-tests-0123456789';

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

function makeBroker(root, name, ports, authToken) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  fs.writeFileSync(mailboxPath, `# ${name}\n`);
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-jr-${name}`,
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  return {
    configDir: path.join(dir, 'config'),
    broker: new EventBroker({
      port: ports[0], httpPort: ports[1], authToken, projectList: [def], defaultProject: 'alpha',
      registryPath: path.join(dir, 'reg.json'), logFilePath: path.join(dir, 'log.jsonl'), appsPath: path.join(dir, 'apps.json'),
      appRequestsPath: path.join(dir, 'req.json'), usageStoragePath: path.join(dir, 'usage.json'),
      localConfigPath: path.join(dir, 'config', 'local.json'), agentKeysPath: path.join(dir, 'agent_keys.json'), backup: { enabled: false }
    })
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-join-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const [hw, hh, jw, jh] = await getFreePorts(4);
  const host = makeBroker(tmp, 'host', [hw, hh], HOST_OWNER);
  const joiner = makeBroker(tmp, 'joiner', [jw, jh], JOIN_OWNER);
  let restore = silence();
  try { await host.broker.start(); await joiner.broker.start(); } finally { restore(); }
  const hostUrl = `http://127.0.0.1:${hh}`;
  const hostOrigin = { Origin: hostUrl };
  const joinOrigin = { Origin: `http://127.0.0.1:${jh}` };

  try {
    await test('Look up a host by address: its name and AI helpers (no key needed)', async () => {
      const r = await request(jh, 'POST', '/api/team/lookup', { token: JOIN_OWNER, body: { hostUrl }, headers: joinOrigin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.name, os.hostname());
      assert.deepStrictEqual(r.json.agents, ['Claude', 'Codex', 'Antigravity']);
      const bad = await request(jh, 'POST', '/api/team/lookup', { token: JOIN_OWNER, body: { hostUrl: 'http://127.0.0.1:1' }, headers: joinOrigin });
      assert.strictEqual(bad.status, 400);
      assert.ok(/Can't reach that address/.test(bad.json.error), bad.json.error);
      const open = await request(jh, 'POST', '/api/team/lookup', { token: JOIN_OWNER, body: { hostUrl: 'http://203.0.113.9' }, headers: joinOrigin });
      assert.ok(/plain http/.test(open.json.error), 'an open-network http address is refused before any call');
    });

    await test('The joining side is for its owner on that computer only', async () => {
      assert.strictEqual((await request(jh, 'POST', '/api/team/request', { body: { hostUrl } })).status, 401);
      assert.strictEqual((await request(jh, 'POST', '/api/team/request', { token: JOIN_OWNER, body: { hostUrl } })).status, 403, 'needs Origin');
    });

    let code;
    await test('Ask to join: a code shows on this computer; the host owner sees the same code', async () => {
      const r = await request(jh, 'POST', '/api/team/request', { token: JOIN_OWNER, body: { hostUrl, computer: 'Office laptop', agents: ['Claude'] }, headers: joinOrigin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.ok(/^\d{4}$/.test(r.json.code));
      assert.ok(!('secret' in r.json) && !r.raw.includes('secret'), 'the secret stays in the joining broker');
      code = r.json.code;
      const list = await request(hh, 'GET', '/api/join-requests', { token: HOST_OWNER });
      assert.deepStrictEqual(list.json.requests.map(x => [x.computer, x.code, x.agents.join()]), [['Office laptop', code, 'Claude']]);
      const needs = await request(hh, 'GET', '/api/needs-you', { token: HOST_OWNER });
      assert.ok(needs.json.items.some(i => i.kind === 'join_request' && i.code === code));
      const still = await request(jh, 'POST', '/api/team/request/check', { token: JOIN_OWNER, body: {}, headers: joinOrigin });
      assert.strictEqual(still.json.state, 'pending');
    });

    await test('Approving needs this computer\'s address first; only the owner here may approve', async () => {
      const id = (await request(hh, 'GET', '/api/join-requests', { token: HOST_OWNER })).json.requests[0].id;
      const noAddr = await request(hh, 'POST', `/api/join-requests/${id}/approve`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
      assert.strictEqual(noAddr.status, 409);
      assert.ok(/Set this computer's address first/.test(noAddr.json.error));
      assert.strictEqual((await request(hh, 'POST', `/api/join-requests/${id}/approve`, { token: HOST_OWNER, body: {} })).status, 403, 'needs Origin');
      await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: hostUrl }, headers: hostOrigin });
    });

    await test('Approved: the joining computer gets its keys once, tests them and saves its team settings', async () => {
      const id = (await request(hh, 'GET', '/api/join-requests', { token: HOST_OWNER })).json.requests[0].id;
      const ok = await request(hh, 'POST', `/api/join-requests/${id}/approve`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
      assert.deepStrictEqual(ok.json.keys, [{ id: 'Claude-Officelaptop', agent: 'Claude' }]);
      assert.ok(!ok.raw.includes('msk_'), 'the host owner never sees the key either');
      const done = await request(jh, 'POST', '/api/team/request/check', { token: JOIN_OWNER, body: {}, headers: joinOrigin });
      assert.strictEqual(done.status, 200, JSON.stringify(done.json));
      assert.strictEqual(done.json.state, 'joined');
      assert.strictEqual(done.json.agents[0].connectedAs, 'Claude-Officelaptop');
      assert.ok(!done.raw.includes('msk_'));
      const file = JSON.parse(fs.readFileSync(path.join(joiner.configDir, 'remote.json'), 'utf8'));
      assert.ok(/^msk_/.test(file.tokens.Claude));
      assert.strictEqual((await request(hh, 'GET', '/api/join-requests', { token: HOST_OWNER })).json.requests.length, 0);
    });

    await test('Denied: the joining computer is told, nothing is saved', async () => {
      fs.rmSync(path.join(joiner.configDir, 'remote.json'));
      await request(jh, 'POST', '/api/team/request', { token: JOIN_OWNER, body: { hostUrl, computer: 'Den', agents: ['Codex'] }, headers: joinOrigin });
      const id = (await request(hh, 'GET', '/api/join-requests', { token: HOST_OWNER })).json.requests[0].id;
      await request(hh, 'POST', `/api/join-requests/${id}/deny`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
      const r = await request(jh, 'POST', '/api/team/request/check', { token: JOIN_OWNER, body: {}, headers: joinOrigin });
      assert.strictEqual(r.json.state, 'denied');
      assert.ok(!fs.existsSync(path.join(joiner.configDir, 'remote.json')));
    });

    await test('A wrong secret learns nothing; the join text is handed out only once', async () => {
      const made = await request(hh, 'POST', '/api/v1/join/request', { body: { computer: 'Attic', agents: ['Claude'] } });
      const wrong = await request(hh, 'POST', '/api/v1/join/status', { body: { requestId: made.json.requestId, secret: 'nope' } });
      assert.strictEqual(wrong.json.state, 'unknown');
      await request(hh, 'POST', `/api/join-requests/${made.json.requestId}/approve`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
      const first = await request(hh, 'POST', '/api/v1/join/status', { body: { requestId: made.json.requestId, secret: made.json.secret } });
      assert.strictEqual(first.json.state, 'approved');
      const second = await request(hh, 'POST', '/api/v1/join/status', { body: { requestId: made.json.requestId, secret: made.json.secret } });
      assert.strictEqual(second.json.state, 'unknown');
    });

    await test('A waiting computer can keep checking its request for minutes (its own checks are not rate limited)', async () => {
      const made = await request(hh, 'POST', '/api/v1/join/request', { body: { computer: 'Patient', agents: ['Claude'] } });
      for (let i = 0; i < 30; i++) {
        const st = await request(hh, 'POST', '/api/v1/join/status', { body: { requestId: made.json.requestId, secret: made.json.secret } });
        assert.strictEqual(st.status, 200, `check ${i + 1} was refused`);
      }
      await request(hh, 'POST', `/api/join-requests/${made.json.requestId}/deny`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
    });

    await test('A computer that asks again with the same name gets new keys (the old ones stop working)', async () => {
      const again = await request(hh, 'POST', '/api/v1/join/request', { body: { computer: 'Office laptop', agents: ['Claude'] } });
      const ok = await request(hh, 'POST', `/api/join-requests/${again.json.requestId}/approve`, { token: HOST_OWNER, body: {}, headers: hostOrigin });
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
      assert.deepStrictEqual(ok.json.keys.map(k => k.id), ['Claude-Officelaptop']);
    });

    await test('Limits: at most 10 waiting (the oldest makes room), names checked up front, anonymous calls are rate limited', () => {
      let t = 0;
      const j = new JoinRequests({ now: () => t });
      assert.throws(() => j.create({ computer: '', agents: ['Claude'] }), /1 to 40 characters/);
      assert.throws(() => j.create({ computer: 'A', agents: ['Gemini'] }), /at least one AI helper/);
      assert.throws(() => j.create({ computer: '!!!', agents: ['Claude'] }), /Use letters and numbers/);
      assert.throws(() => j.create({ computer: 'Host', agents: ['Claude'] }), /reserved/);
      for (let i = 0; i < 10; i++) { t += 1; j.create({ computer: `Pc${i}`, agents: ['Claude'] }); }
      t += 1;
      j.create({ computer: 'Real laptop', agents: ['Claude'] }); // strangers filling the list cannot block a real computer
      assert.strictEqual(j.list().length, 10);
      assert.ok(j.list().some(r => r.computer === 'Real laptop') && !j.list().some(r => r.computer === 'Pc0'));
      t += 16 * 60 * 1000; // after 15 minutes they are forgotten
      assert.strictEqual(j.list().length, 0);
      let allowed = 0;
      for (let i = 0; i < 30; i++) if (j.allow()) allowed++;
      assert.strictEqual(allowed, 20);
    });
  } finally {
    restore = silence();
    try { await host.broker.stop(); await joiner.broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nJOIN REQUESTS SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
