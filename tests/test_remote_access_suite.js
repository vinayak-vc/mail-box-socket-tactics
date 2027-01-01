/**
 * Remote access (zrok) from the dashboard, and computer names.
 *  - POST /api/zrok: owner + this computer only; asks for a token only when this computer's zrok is not signed in;
 *    saves a pasted token in config/.env (never sent back); remembers on/off in local.json; zrok not installed is explained
 *  - the tunnel address becomes "this computer's address" for Add a computer
 *  - a computer name that starts with a number gets "Pc" in front ("28" -> "Pc28")
 * A stand-in replaces the real zrok: no tunnel is started and no zrok share is touched.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
// everything this suite writes (config/.env, local.json) goes to a temporary home, never the real one
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-zrok-home-'));
process.env.MAILSOCKET_HOME = HOME;
delete process.env.ZROK_TOKEN;

const assert = require('assert');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const AgentKeyStore = require('../src/broker/AgentKeyStore');
const Paths = require('../src/config/Paths');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-remote-access-tests-0123456789';
const CLAUDE = 'claude-token-for-remote-access-tests-0123456789';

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

/** Behaves like ZrokManager without running zrok */
function fakeZrok({ installed = true, signedIn = false } = {}) {
  return {
    enabled: false, status: 'DISABLED', publicUrl: null, token: null, lastError: null, process: null, starts: 0, stops: 0,
    setup: { installed, signedIn },
    async checkSetup() { return { ...this.setup }; },
    async start() { this.starts++; this.status = 'CONNECTED'; this.publicUrl = 'https://mailsocket.shares.zrok.io'; return this.publicUrl; },
    async stop() { this.stops++; this.status = 'DISCONNECTED'; this.publicUrl = null; },
    getStatus() { return { enabled: this.enabled, status: this.status, publicUrl: this.publicUrl, shareToken: this.publicUrl ? 'share-xyz' : null, tokenConfigured: !!this.token, signedIn: this.setup.signedIn, lastError: this.lastError }; }
  };
}

(async () => {
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const dir = path.join(HOME, 'alpha');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(HOME, 'config'), { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  fs.writeFileSync(mailboxPath, '# alpha\n');
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: 'Global\\MailSocket-zrok-alpha',
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  const localConfigPath = path.join(HOME, 'config', 'local.json');
  const zrok = fakeZrok();
  const [wsPort, httpPort] = await getFreePorts(2);
  const origin = { Origin: `http://127.0.0.1:${httpPort}` };
  let restore = silence();
  let broker;
  try {
    broker = new EventBroker({
      port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE }, projectList: [def], defaultProject: 'alpha',
      registryPath: path.join(HOME, 'reg.json'), logFilePath: path.join(HOME, 'log.jsonl'), appsPath: path.join(HOME, 'apps.json'),
      appRequestsPath: path.join(HOME, 'req.json'), usageStoragePath: path.join(HOME, 'usage.json'), localConfigPath,
      agentKeysPath: path.join(HOME, 'agent_keys.json'), backup: { enabled: false }, zrokManager: zrok
    });
    await broker.start();
  } finally { restore(); }

  try {
    await test('Names that start with a number get "Pc" in front ("28" -> Pc28)', () => {
      assert.strictEqual(AgentKeyStore.slugFor('28'), 'Pc28');
      assert.strictEqual(AgentKeyStore.instanceIdFor('Antigravity', '28'), 'Antigravity-Pc28');
      assert.strictEqual(AgentKeyStore.slugFor('Office laptop'), 'Officelaptop');
    });

    await test('Turning remote access on is for the owner on this computer only', async () => {
      assert.strictEqual((await request(httpPort, 'POST', '/api/zrok', { body: { enabled: true } })).status, 401);
      assert.strictEqual((await request(httpPort, 'POST', '/api/zrok', { token: CLAUDE, body: { enabled: true }, headers: origin })).status, 403);
      const noOrigin = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true } });
      assert.strictEqual(noOrigin.status, 403);
      const fwd = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true }, headers: { ...origin, 'X-Forwarded-For': '1.2.3.4' } });
      assert.strictEqual(fwd.status, 403);
      assert.strictEqual(zrok.starts, 0);
    });

    await test('zrok not installed: a plain message, nothing started', async () => {
      zrok.setup.installed = false;
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true }, headers: origin });
      assert.strictEqual(r.status, 400);
      assert.ok(/not installed on this computer/.test(r.json.error), r.json.error);
      assert.strictEqual(zrok.starts, 0);
      zrok.setup.installed = true;
    });

    await test('Not signed in and no token: it asks for the token', async () => {
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true }, headers: origin });
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.json.needsToken, true);
      assert.ok(/zrok\.io/.test(r.json.error));
      const bad = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true, token: 'x y; rm' }, headers: origin });
      assert.strictEqual(bad.status, 400);
    });

    await test('With a token: saved in config/.env (never sent back), remembered as on, the tunnel starts', async () => {
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true, token: 'Abc123TokenXyz' }, headers: origin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.ok(!r.raw.includes('Abc123TokenXyz'), 'the token is not in the answer');
      await new Promise(res => setTimeout(res, 100));
      assert.strictEqual(zrok.starts, 1);
      assert.ok(/^ZROK_TOKEN=Abc123TokenXyz$/m.test(fs.readFileSync(Paths.envPath(), 'utf8')));
      assert.strictEqual(Paths.envPath().startsWith(HOME), true, 'written in the temporary home');
      assert.strictEqual(JSON.parse(fs.readFileSync(localConfigPath, 'utf8')).zrok.enabled, true);
      const snap = await request(httpPort, 'GET', '/api/snapshot', { token: OWNER });
      assert.strictEqual(snap.json.zrok.status, 'CONNECTED');
      assert.ok(!snap.raw.includes('share-xyz') && !snap.raw.includes('Abc123TokenXyz'));
    });

    await test('While the tunnel is on, its address is this computer\'s address for Add a computer', async () => {
      const keys = await request(httpPort, 'GET', '/api/agent-keys', { token: OWNER });
      assert.strictEqual(keys.json.hostAddress, 'https://mailsocket.shares.zrok.io');
      const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: '28', agents: ['Antigravity'] } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      assert.deepStrictEqual(made.json.keys.map(k => k.id), ['Antigravity-Pc28']);
      assert.strictEqual(JSON.parse(made.json.joinFile).url, 'https://mailsocket.shares.zrok.io');
    });

    await test('Turn off: stopped and remembered as off', async () => {
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: false }, headers: origin });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(zrok.stops, 1);
      assert.strictEqual(r.json.zrok.status, 'DISABLED');
      assert.strictEqual(JSON.parse(fs.readFileSync(localConfigPath, 'utf8')).zrok.enabled, false);
    });

    await test('A token zrok rejected is not reused: it asks for a new one', async () => {
      zrok.setup.signedIn = false;
      zrok.token = 'OldWrongToken1';
      zrok.tokenRejected = true;
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true }, headers: origin });
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.json.needsToken, true);
      assert.ok(/did not accept the saved token/.test(r.json.error), r.json.error);
      zrok.tokenRejected = false;
    });

    await test('A failed "zrok enable" never puts the token in the error shown to people', async () => {
      const ZrokManager = require('../src/service/ZrokManager');
      // node itself stands in for the zrok program: "node status" and "node enable <token>" both fail, nothing is run
      const m = new ZrokManager({ binPath: process.execPath, token: 'SecretTok3nXyz', enabled: true, logger: { log() {}, error() {}, warn() {} } });
      const ok = await m.ensureEnvironment();
      assert.strictEqual(ok, false);
      assert.ok(m.lastError && !m.lastError.includes('SecretTok3nXyz'), m.lastError);
      assert.ok(/did not accept the token/.test(m.lastError));
      assert.strictEqual(m.tokenRejected, true);
    });

    await test('zrok: only THIS computer\'s share is used or cleaned up (one zrok account, several computers)', () => {
      const Z = require('../src/service/ZrokManager');
      const shares = [
        { envZId: 'other00001', target: 'http://127.0.0.1:8766', frontendEndpoints: ['mailsocket.shares.zrok.io'], shareToken: 't-other' },
        { envZId: 'mine000001', target: 'http://127.0.0.1:8766', frontendEndpoints: ['mailbox-28.shares.zrok.io'], shareToken: 't-mine' }
      ];
      assert.strictEqual(Z.pickOwnShare(shares, { envZId: 'mine000001', reservedName: 'mailbox-28' }).shareToken, 't-mine');
      assert.strictEqual(Z.pickOwnShare(shares, { envZId: 'mine000001', reservedName: 'mailbox-2' }), null, 'exact name only');
      assert.strictEqual(Z.pickOwnShare(shares, { envZId: 'mine000001', reservedName: 'mailsocket' }), null, 'another computer\'s share is never ours');
      assert.deepStrictEqual(Z.staleShareTokens({ shares }, { envZId: 'mine000001', reservedName: 'mailbox-28', target: 'http://127.0.0.1:8766' }), ['t-mine']);
      assert.deepStrictEqual(Z.staleShareTokens({ shares }, { envZId: null, reservedName: 'mailsocket', target: 'http://127.0.0.1:8766' }), [], 'unknown computer: delete nothing');
      assert.strictEqual(Z.defaultReservedName('VC-AIML'), 'mailsocket-vc-aiml');
    });

    await test('Footer quotes: the owner\'s own quotes.txt is read (comments and blank lines skipped); none without the file', async () => {
      const none = await request(httpPort, 'GET', '/api/theme/quotes', { token: OWNER });
      assert.strictEqual(none.json.quotes, null);
      fs.writeFileSync(path.join(HOME, 'quotes.txt'), '# my favourites\nFirst line\n\n  Second line  \n');
      const some = await request(httpPort, 'GET', '/api/theme/quotes', { token: OWNER });
      assert.deepStrictEqual(some.json.quotes, ['First line', 'Second line']);
    });

    await test('Signed in on this computer already: no token needed', async () => {
      zrok.setup.signedIn = true;
      zrok.token = null;
      const r = await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: true }, headers: origin });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      await new Promise(res => setTimeout(res, 100));
      assert.strictEqual(zrok.starts, 2);
      await request(httpPort, 'POST', '/api/zrok', { token: OWNER, body: { enabled: false }, headers: origin });
    });
  } finally {
    restore = silence();
    try { await broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nREMOTE ACCESS SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
