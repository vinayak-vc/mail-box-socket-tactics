/**
 * Joined computers: the right error for a wrong address, the host's address check, the project's code address (git),
 * "Get the code" rules, and the leader agent hearing about computers added to / removed from the team.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const EventBroker = require('../src/broker/EventBroker');
const { RemoteToolClient } = require('../src/mcp/RemoteMcpServer');
const { getFreePorts } = require('./free_port');

const HOST_OWNER = 'host-owner-token-for-code-tests-0123456789';
const JOIN_OWNER = 'join-owner-token-for-code-tests-0123456789';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

function request(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch (_) {} resolve({ status: res.statusCode, json, raw: out }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); return true; } catch (_) { return false; } })();

function makeBroker(root, name, ports, authToken, extraDef = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  fs.writeFileSync(mailboxPath, `# ${name}\n`);
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-code-${name}`,
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json'), ...extraDef };
  return {
    dir, configDir: path.join(dir, 'config'), mailboxPath,
    broker: new EventBroker({ port: ports[0], httpPort: ports[1], authToken, projectList: [def], defaultProject: 'alpha',
      registryPath: path.join(dir, 'reg.json'), logFilePath: path.join(dir, 'log.jsonl'), appsPath: path.join(dir, 'apps.json'),
      appRequestsPath: path.join(dir, 'req.json'), usageStoragePath: path.join(dir, 'usage.json'),
      localConfigPath: path.join(dir, 'config', 'local.json'), agentKeysPath: path.join(dir, 'agent_keys.json'), backup: { enabled: false } })
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-code-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  // the host project's code folder: a git repo whose origin carries a user name and password (they must never travel)
  const code = path.join(tmp, 'code');
  if (hasGit) {
    fs.mkdirSync(code);
    execFileSync('git', ['init'], { cwd: code, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['remote', 'add', 'origin', 'https://someone:secret-pass@github.com/acme/wizard-app.git'], { cwd: code, stdio: 'ignore', windowsHide: true });
  }
  const [hw, hh, jw, jh, fakePort] = await getFreePorts(5);
  const host = makeBroker(tmp, 'host', [hw, hh], HOST_OWNER, hasGit ? { workingDir: code } : {});
  const joiner = makeBroker(tmp, 'joiner', [jw, jh], JOIN_OWNER);
  let restore = silence();
  try { await host.broker.start(); await joiner.broker.start(); } finally { restore(); }
  const hostUrl = `http://127.0.0.1:${hh}`;
  const hostOrigin = { Origin: hostUrl };
  const joinOrigin = { Origin: `http://127.0.0.1:${jh}` };

  // a stand-in for zrok's "not found" page (HTML, 404)
  const fake = http.createServer((req, res) => { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<!DOCTYPE html><html>not found</html>'); });
  await new Promise(r => fake.listen(fakePort, '127.0.0.1', r));

  try {
    await test('A wrong address says "Nothing answers at ...", not "older MailSocket"', async () => {
      const c = new RemoteToolClient({ url: `http://127.0.0.1:${fakePort}`, token: 'msk_x', agent: 'Claude', retryDelaysMs: [] });
      await assert.rejects(c.hello(), (err) => err.code === 'HOST_NOT_FOUND' && /Nothing answers at 127\.0\.0\.1/.test(err.message));
    });

    await test('The host checks its own address: wrong or elsewhere is explained, its real address passes', async () => {
      await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: `http://127.0.0.1:${fakePort}` }, headers: hostOrigin });
      const bad = await request(hh, 'POST', '/api/agent-keys/check-address', { token: HOST_OWNER, body: {}, headers: hostOrigin });
      assert.strictEqual(bad.json.check.ok, false);
      assert.ok(/Nothing answers/.test(bad.json.check.message), bad.json.check.message);
      await request(hh, 'PUT', '/api/agent-keys/host-address', { token: HOST_OWNER, body: { hostAddress: hostUrl }, headers: hostOrigin });
      const good = await request(hh, 'POST', '/api/agent-keys/check-address', { token: HOST_OWNER, body: {}, headers: hostOrigin });
      assert.strictEqual(good.json.check.ok, true, JSON.stringify(good.json));
    });

    let joinText;
    await test('Adding a computer tells the leader agent in the project mailbox, and checks the address', async () => {
      const made = await request(hh, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label: 'Office laptop', agents: ['Claude', 'Antigravity'] } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      assert.strictEqual(made.json.addressCheck.ok, true);
      joinText = made.json.joinFile;
      await new Promise(r => setTimeout(r, 300));
      const mb = fs.readFileSync(host.mailboxPath, 'utf8');
      assert.ok(/Owner -> Claude/.test(mb), 'posted to the leader');
      assert.ok(/"Office laptop" was added to the team with Claude-Officelaptop, Antigravity-Officelaptop/.test(mb), mb.slice(-400));
    });

    await test('Joined computer: the host\'s projects come with a code address, without user name or password', async () => {
      const j = await request(jh, 'POST', '/api/team/join', { token: JOIN_OWNER, body: { text: joinText }, headers: joinOrigin });
      assert.strictEqual(j.status, 200, JSON.stringify(j.json));
      const p = await request(jh, 'GET', '/api/team/projects', { token: JOIN_OWNER });
      assert.strictEqual(p.json.joined, true);
      const alpha = p.json.projects.find(x => x.id === 'alpha');
      assert.ok(alpha, JSON.stringify(p.json));
      if (hasGit) {
        assert.strictEqual(alpha.repo, 'https://github.com/acme/wizard-app.git');
        assert.ok(!p.raw.includes('secret-pass') && !p.raw.includes('someone'));
      }
    });

    await test('Get the code: refuses a folder that is not empty, or one whose parent does not exist', async () => {
      if (!hasGit) { console.log('  (git not installed: skipped)'); return; }
      const full = path.join(tmp, 'full');
      fs.mkdirSync(full);
      fs.writeFileSync(path.join(full, 'x.txt'), 'x');
      const a = await request(jh, 'POST', '/api/team/clone', { token: JOIN_OWNER, body: { projectId: 'alpha', folder: full }, headers: joinOrigin });
      assert.strictEqual(a.status, 400);
      assert.ok(/not empty/.test(a.json.error));
      const b = await request(jh, 'POST', '/api/team/clone', { token: JOIN_OWNER, body: { projectId: 'alpha', folder: path.join(tmp, 'nope', 'deeper') }, headers: joinOrigin });
      assert.strictEqual(b.status, 400);
      assert.ok(/does not exist/.test(b.json.error));
      const c = await request(jh, 'POST', '/api/team/clone', { token: JOIN_OWNER, body: { projectId: 'nope', folder: path.join(tmp, 'new') } , headers: joinOrigin });
      assert.ok(/no project/.test(c.json.error));
      assert.strictEqual((await request(jh, 'POST', '/api/team/clone', { token: JOIN_OWNER, body: { projectId: 'alpha', folder: path.join(tmp, 'new') } })).status, 403, 'needs Origin');
    });

    await test('Removing a computer tells the leader too', async () => {
      await request(hh, 'DELETE', '/api/agent-keys/Antigravity-Officelaptop', { token: HOST_OWNER });
      await new Promise(r => setTimeout(r, 300));
      assert.ok(/"Office laptop" was removed from the team \(Antigravity-Officelaptop\)/.test(fs.readFileSync(host.mailboxPath, 'utf8')));
    });
  } finally {
    fake.close();
    restore = silence();
    try { await host.broker.stop(); await joiner.broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nTEAM CODE SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
