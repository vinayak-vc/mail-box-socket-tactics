/**
 * Team settings on a joining computer (src/setup/TeamConfig.js):
 *  1. parseJoinText: plain errors, allowed and refused addresses, no key in any message
 *  2. mergeTeam: same host merges, another host is flagged
 *  3. the remote.json file: atomic write, private mode on POSIX, damaged file, removing a missing file
 *  4. testTeam against a real in-process host broker: connected, wrong key, closed port, replaced/missing project
 * Everything runs in temp folders; the real MailSocket home is never touched.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const T = require('../src/setup/TeamConfig');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-team-config-tests-0123456789';
const CLAUDE = 'claude-token-for-team-config-tests-0123456789';
const KEY = 'msk_' + 'a1B2c3D4e5F6g7H8i9J0_-xy';   // a well-formed test key (never a real one)
const KEY2 = 'msk_' + 'Z9y8X7w6V5u4T3s2R1q0_-ab';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

/** Throws unless fn throws; returns the message (and checks it never contains a key) */
function errorOf(fn) {
  try { fn(); } catch (err) {
    assert.ok(!/msk_/.test(err.message), `a key leaked into: ${err.message}`);
    return err.message;
  }
  throw new Error('expected an error');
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

const join = (obj) => JSON.stringify(obj);

(async () => {
  // ── 1. parseJoinText ──────────────────────────────────────────
  await test('parseJoinText: a valid text passes; old agent/token fields are dropped', () => {
    const d = T.parseJoinText(join({ url: 'https://host.example.com/', tokens: { Claude: KEY, Codex: KEY2 }, projectUuids: { alpha: 'u-1' }, agent: 'Claude', token: 'old' }));
    assert.deepStrictEqual(d, { url: 'https://host.example.com', tokens: { Claude: KEY, Codex: KEY2 }, projectUuids: { alpha: 'u-1' } });
    const noUuids = T.parseJoinText(join({ url: 'https://x.ts.net', tokens: { Claude: KEY } }));
    assert.deepStrictEqual(noUuids.projectUuids, {});
  });

  await test('parseJoinText: Tailscale addresses are allowed over http (100.x, *.ts.net)', () => {
    assert.strictEqual(T.parseJoinText(join({ url: 'http://100.100.1.1', tokens: { Claude: KEY } })).url, 'http://100.100.1.1');
    assert.strictEqual(T.parseJoinText(join({ url: 'https://x.ts.net', tokens: { Claude: KEY } })).url, 'https://x.ts.net');
  });

  await test('parseJoinText: refused texts give the plain messages and never show a key', () => {
    const notJoin = 'This is not a MailSocket join text. Copy the whole text from the host again.';
    const noKey = 'This join text has no computer key. Ask the host owner to click Add a computer again.';
    assert.strictEqual(errorOf(() => T.parseJoinText('hello ' + KEY)), notJoin);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: { Claude: KEY }, pad: 'x'.repeat(17000) }))), notJoin);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://PUT-HOST-ADDRESS-HERE', tokens: { Claude: KEY } }))),
      "The join text has no host address yet. Ask the person who runs the host to set 'Address other computers use' and make a new join text.");
    assert.ok(/plain http:\/\/ on an open network/.test(errorOf(() => T.parseJoinText(join({ url: 'http://192.168.1.5', tokens: { Claude: KEY } })))));
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: {} }))), noKey);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net' }))), noKey);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: { Claude: 'msk_short' } }))), noKey);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: { Claude: KEY + '!' } }))), noKey);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: { '1bad': KEY } }))), noKey);
    const six = {}; for (let i = 0; i < 6; i++) six[`A${i}`] = KEY;
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: six }))), noKey);
    assert.strictEqual(errorOf(() => T.parseJoinText(join({ url: 'https://h.ts.net', tokens: { Claude: KEY }, projectUuids: { a: 1 } }))), notJoin);
  });

  await test('hostOf: name and port only', () => {
    assert.strictEqual(T.hostOf('https://user:pw@host.ts.net:8443/path?q=1'), 'host.ts.net:8443');
    assert.strictEqual(T.hostOf('not a url'), '');
  });

  // ── 2. mergeTeam ──────────────────────────────────────────────
  await test('mergeTeam: the same host merges keys and projects (new wins); another host is flagged', () => {
    const a = { url: 'https://host.ts.net', tokens: { Claude: KEY }, projectUuids: { alpha: 'u1', beta: 'b1' } };
    const same = T.mergeTeam(a, { url: 'https://host.ts.net', tokens: { Codex: KEY2 }, projectUuids: { alpha: 'u2' } });
    assert.strictEqual(same.replacesOtherHost, false);
    // keys are merged; project ids come from the new text (the host always sends its full, current list)
    assert.deepStrictEqual(same.data, { url: 'https://host.ts.net', tokens: { Claude: KEY, Codex: KEY2 }, projectUuids: { alpha: 'u2' } });
    const other = T.mergeTeam(a, { url: 'https://other.ts.net', tokens: { Codex: KEY2 }, projectUuids: {} });
    assert.strictEqual(other.replacesOtherHost, true);
    assert.deepStrictEqual(other.data, { url: 'https://other.ts.net', tokens: { Codex: KEY2 }, projectUuids: {} });
    const fresh = T.mergeTeam(null, { url: 'https://host.ts.net', tokens: { Claude: KEY }, projectUuids: {} });
    assert.strictEqual(fresh.replacesOtherHost, false);
  });

  // ── 3. File handling ──────────────────────────────────────────
  await test('Team file: atomic write and read back; private mode on POSIX; remove twice is fine', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-team-file-'));
    try {
      assert.deepStrictEqual(T.readTeamFile(dir), { exists: false, data: null, error: null });
      const data = { url: 'https://host.ts.net', tokens: { Claude: KEY }, projectUuids: {} };
      T.writeTeamFile(path.join(dir, 'config'), data); // creates the folder too
      const back = T.readTeamFile(path.join(dir, 'config'));
      assert.deepStrictEqual(back, { exists: true, data, error: null });
      assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'config')), ['remote.json'], 'no temp file left behind');
      if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'config', 'remote.json')).mode & 0o777, 0o600);
      T.removeTeamFile(path.join(dir, 'config'));
      assert.strictEqual(fs.existsSync(path.join(dir, 'config', 'remote.json')), false);
      T.removeTeamFile(path.join(dir, 'config')); // already gone: still fine
      T.removeTeamFile(path.join(dir, 'no-such-folder'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('Team file: a damaged file gives the plain error, never throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-team-bad-'));
    try {
      const damaged = 'The team settings file on this computer is damaged.';
      fs.writeFileSync(path.join(dir, 'remote.json'), '{ not json ' + KEY);
      assert.deepStrictEqual(T.readTeamFile(dir), { exists: true, data: null, error: damaged });
      fs.writeFileSync(path.join(dir, 'remote.json'), '[1,2]');
      assert.strictEqual(T.readTeamFile(dir).error, damaged);
      fs.writeFileSync(path.join(dir, 'remote.json'), '{"tokens":{}}');
      assert.strictEqual(T.readTeamFile(dir).error, damaged);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // ── 4. testTeam against a real host broker ────────────────────
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-team-host-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const defs = ['alpha', 'beta'].map((id) => {
    const dir = path.join(tmp, id);
    fs.mkdirSync(dir, { recursive: true });
    const mailboxPath = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(mailboxPath, `# ${id} mailbox\n`);
    return { id, name: id.toUpperCase(), mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-team-${id}`,
      statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  });
  const [wsPort, httpPort, closedPort] = await getFreePorts(3); // closedPort is never listened on
  const hostUrl = `http://127.0.0.1:${httpPort}`;
  let restore = silence();
  let broker;
  try {
    broker = new EventBroker({
      port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE },
      projectList: defs, defaultProject: 'alpha', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
      appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
      localConfigPath: path.join(tmp, 'local.json'), agentKeysPath: path.join(tmp, 'agent_keys.json'), backup: { enabled: false }
    });
    await broker.start();
  } finally { restore(); }

  try {
    // A computer key made the way the dashboard makes it; its join text points at this test host
    const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Laptop', agents: ['Claude'] } });
    assert.strictEqual(made.status, 200, 'could not create a computer key');
    const joinData = { ...JSON.parse(made.json.joinFile), url: hostUrl };
    const data = T.parseJoinText(JSON.stringify(joinData));

    await test('testTeam: connected, as the computer\'s own name, with the host version', async () => {
      const r = await T.testTeam(data);
      assert.strictEqual(r.state, 'connected', JSON.stringify(r));
      assert.strictEqual(r.host, `127.0.0.1:${httpPort}`);
      assert.deepStrictEqual(r.agents.map(a => [a.agent, a.connectedAs, a.ok]), [['Claude', 'Claude-Laptop', true]]);
      assert.ok(r.version, 'host version is reported');
      assert.deepStrictEqual(r.replaced, []);
      assert.ok(!JSON.stringify(r).includes('msk_'), 'no key in the result');
    });

    await test('testTeam: a wrong key gives key_refused (no key in the result)', async () => {
      const r = await T.testTeam({ ...data, tokens: { Claude: KEY } });
      assert.strictEqual(r.state, 'key_refused', JSON.stringify(r));
      assert.strictEqual(r.agents[0].ok, false);
      assert.ok(!JSON.stringify(r).includes('msk_'));
    });

    await test('testTeam: a closed port gives unreachable in under 10 seconds', async () => {
      const t0 = Date.now();
      const r = await T.testTeam({ ...data, url: `http://127.0.0.1:${closedPort}` });
      assert.strictEqual(r.state, 'unreachable', JSON.stringify(r));
      assert.ok(Date.now() - t0 < 10000);
    });

    await test('testTeam: a changed project uuid gives project_replaced with the project name', async () => {
      const r = await T.testTeam({ ...data, projectUuids: { ...data.projectUuids, alpha: 'not-the-real-uuid' } });
      assert.strictEqual(r.state, 'project_replaced', JSON.stringify(r));
      assert.deepStrictEqual(r.replaced, ['ALPHA']);
    });

    await test('testTeam: a joined project missing on the host gives project_replaced', async () => {
      const r = await T.testTeam({ ...data, projectUuids: { ...data.projectUuids, gamma: 'gone-uuid' } });
      assert.strictEqual(r.state, 'project_replaced', JSON.stringify(r));
      assert.deepStrictEqual(r.replaced, ['gamma']);
    });

    await test('testTeam: bad settings give error without a network call', async () => {
      assert.strictEqual((await T.testTeam({ url: 'nope', tokens: { Claude: KEY } })).state, 'error');
      assert.strictEqual((await T.testTeam({ url: hostUrl, tokens: {} })).state, 'error');
    });
  } finally {
    restore = silence();
    try { await broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows may still hold a file briefly */ }
  }

  console.log(`\nTEAM CONFIG SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.log(`[FAIL] suite crashed: ${err.stack || err.message}`); console.log(`\nTEAM CONFIG SUMMARY: ${passed} PASSED, ${failed + 1} FAILED`); process.exit(1); });
