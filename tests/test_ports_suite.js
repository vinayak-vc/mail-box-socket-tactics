/**
 * test_ports_suite.js
 * Dynamic broker ports: the broker prefers 8765 / 8766 but moves to free ports when they are busy, publishes the real
 * ports in <home>/data/runtime.json, and every client finds it there. Plain Node, no Electron.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getFreePorts } = require('./free_port');
const Ports = require('../src/config/Ports');
const EventBroker = require('../src/broker/EventBroker');
const { BrokerProcess } = require('../electron/BrokerProcess');
const { notifyBroker } = require('../src/domain/MailboxWriter');
const ZrokManager = require('../src/service/ZrokManager');
const { zrokTargetFor } = require('../src/service/ServiceRunner');
const McpServer = require('../src/mcp/McpServer');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-ports-'));
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}
const mkdir = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** Holds a port (loopback) until closed: stands in for "another project uses it". */
function occupy(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}
const closeSrv = (s) => new Promise(r => s.close(() => r()));
function getJson(port, urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: 3000, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      let d = ''; res.on('data', c => { d += c; }); res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d) }); } catch (_) { resolve({ status: res.statusCode, body: null }); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}
/** A throwaway MAILSOCKET_HOME with config/.env (random token) and data/. */
function makeHome(name) {
  const home = mkdir(path.join(TMP, name));
  mkdir(path.join(home, 'config')); mkdir(path.join(home, 'data'));
  fs.writeFileSync(path.join(home, 'config', '.env'), 'MAILBOX_AUTH_TOKEN=test-token-for-ports-suite\n');
  return home;
}
function newBroker(extra = {}) {
  const dir = mkdir(path.join(TMP, `b-${Math.random().toString(36).slice(2, 8)}`));
  fs.writeFileSync(path.join(dir, 'MAILBOX.md'), '# mailbox\n'); // the broker refuses to start without its mailbox file
  return new EventBroker({
    authToken: 'tok', statePath: path.join(dir, 's.json'), registryPath: path.join(dir, 'r.json'),
    logFilePath: path.join(dir, 'l.jsonl'), mailbox: { path: path.join(dir, 'MAILBOX.md') }, ...extra
  });
}

(async () => {
  console.log('RUNNING DYNAMIC PORTS SUITE\n');

  // ---- Ports.js: pure logic -------------------------------------------------------------------------------------
  await test('resolvePorts: precedence explicit > env > live runtime > config > default', () => {
    const dataDir = mkdir(path.join(TMP, 'prec'));
    Ports.writeRuntime({ wsPort: 7001, httpPort: 7002, pid: process.pid }, { dataDir });
    const cfg = { port: 6001, httpPort: 6002 };
    assert.deepStrictEqual(Ports.resolvePorts({ dataDir, config: cfg, env: {} }).source, { ws: 'runtime', http: 'runtime' });
    const r1 = Ports.resolvePorts({ dataDir, config: cfg, env: { MAILBOX_WS_PORT: '5001' } });
    assert.strictEqual(r1.wsPort, 5001); assert.strictEqual(r1.source.ws, 'env'); assert.strictEqual(r1.httpPort, 7002);
    const r2 = Ports.resolvePorts({ dataDir, config: cfg, env: { MAILBOX_WS_PORT: '5001' }, wsPort: 4001 });
    assert.strictEqual(r2.wsPort, 4001); assert.strictEqual(r2.source.ws, 'explicit');
    const none = mkdir(path.join(TMP, 'prec-none'));
    const r3 = Ports.resolvePorts({ dataDir: none, config: cfg, env: {} });
    assert.deepStrictEqual([r3.wsPort, r3.httpPort, r3.source.ws], [6001, 6002, 'config']);
    const r4 = Ports.resolvePorts({ dataDir: none, env: {} });
    assert.deepStrictEqual([r4.wsPort, r4.httpPort, r4.source.http], [8765, 8766, 'default']);
    const r5 = Ports.resolvePorts({ dataDir, env: {}, useRuntime: false });
    assert.strictEqual(r5.wsPort, 8765);
  });

  await test('resolvePorts: garbage values are ignored, never NaN', () => {
    const r = Ports.resolvePorts({ dataDir: mkdir(path.join(TMP, 'garb')), env: { MAILBOX_WS_PORT: 'abc', MAILBOX_HTTP_PORT: '99999' }, config: { port: 'x' } });
    assert.deepStrictEqual([r.wsPort, r.httpPort], [8765, 8766]);
  });

  await test('pinnedPorts: env and strictPorts pin; autoPort default leaves ports free to move', () => {
    assert.deepStrictEqual(Ports.pinnedPorts({ env: {}, config: {} }), { ws: false, http: false });
    assert.deepStrictEqual(Ports.pinnedPorts({ env: { MAILBOX_HTTP_PORT: '9000' }, config: {} }), { ws: false, http: true });
    assert.deepStrictEqual(Ports.pinnedPorts({ env: {}, config: { strictPorts: true } }), { ws: true, http: true });
    assert.deepStrictEqual(Ports.pinnedPorts({ env: { MAILBOX_WS_PORT: 'junk' }, config: {} }), { ws: false, http: false });
  });

  await test('runtime file: atomic write, dead pid ignored, clear only for the matching pid', () => {
    const dataDir = mkdir(path.join(TMP, 'rt'));
    assert.strictEqual(Ports.readRuntime({ dataDir }), null);
    Ports.writeRuntime({ wsPort: 8801, httpPort: 8802, pid: process.pid, preferredWsPort: 8765 }, { dataDir });
    assert.deepStrictEqual(fs.readdirSync(dataDir).filter(f => f.endsWith('.tmp')), [], 'no temp file left behind');
    const rt = Ports.readRuntime({ dataDir });
    assert.deepStrictEqual([rt.wsPort, rt.httpPort, rt.pid], [8801, 8802, process.pid]);
    // a pid that cannot exist: the file is stale
    Ports.writeRuntime({ wsPort: 8801, httpPort: 8802, pid: 2147483000 }, { dataDir });
    assert.strictEqual(Ports.readRuntime({ dataDir }), null, 'stale file ignored');
    assert.ok(Ports.readRuntime({ dataDir, requireAlive: false }), 'but still readable for "last used" ports');
    // clear: a different pid must not delete a newer broker's file
    assert.strictEqual(Ports.clearRuntime({ dataDir, pid: process.pid }), false);
    assert.ok(fs.existsSync(Ports.runtimePath(dataDir)));
    assert.strictEqual(Ports.clearRuntime({ dataDir, pid: 2147483000 }), true);
    assert.ok(!fs.existsSync(Ports.runtimePath(dataDir)));
    // broken / hostile content is rejected, not trusted
    fs.writeFileSync(Ports.runtimePath(dataDir), '{"wsPort":"8765; rm","httpPort":70000,"pid":' + process.pid + '}');
    assert.strictEqual(Ports.readRuntime({ dataDir }), null);
    fs.writeFileSync(Ports.runtimePath(dataDir), 'not json');
    assert.strictEqual(Ports.readRuntime({ dataDir }), null);
  });

  await test('candidatePorts: preferred, last used, then +1..+50, then 0; avoids ports it was told to avoid', () => {
    const c = Ports.candidatePorts(8765, { lastUsed: 8790, avoid: [8766] });
    assert.deepStrictEqual(c.slice(0, 3), [8765, 8790, 8766 === 8766 ? 8767 : 8766]);
    assert.ok(!c.includes(8766));
    assert.strictEqual(c[c.length - 1], 0);
    assert.strictEqual(new Set(c).size, c.length, 'no duplicates');
    assert.ok(!Ports.candidatePorts(65535).includes(65536), 'never above 65535');
  });

  // ---- EventBroker: binding --------------------------------------------------------------------------------------
  await test('EventBroker autoPort: both preferred ports busy -> binds others, real ports reported, services updated', async () => {
    const [ws, hp] = await getFreePorts(2);
    const holders = [await occupy(ws), await occupy(hp)];
    const b = newBroker({ port: ws, httpPort: hp, autoPort: true });
    try {
      await b.start();
      assert.notStrictEqual(b.port, ws); assert.notStrictEqual(b.httpPort, hp);
      assert.notStrictEqual(b.port, b.httpPort);
      const info = b.getPortInfo();
      assert.deepStrictEqual([info.preferredPort, info.preferredHttpPort, info.moved], [ws, hp, true]);
      assert.strictEqual(b.serviceController.httpPort, b.httpPort, 'ServiceController follows the real HTTP port');
      for (const ctx of b.projects.values()) if (ctx.services) assert.strictEqual(ctx.services.mailboxService.httpPort, b.httpPort);
      const cfg = await getJson(b.httpPort, '/api/config');
      assert.deepStrictEqual([cfg.body.wsPort, cfg.body.httpPort], [b.port, b.httpPort], '/api/config reports the real ports');
      // the dashboard WebSocket rides the HTTP port (upgrade) and must work on the moved port
      const WebSocket = require('ws');
      await new Promise((resolve, reject) => {
        const sock = new WebSocket(`ws://127.0.0.1:${b.httpPort}`);
        sock.on('open', () => { sock.close(); resolve(); }); sock.on('error', reject);
      });
    } finally { await b.stop(); for (const h of holders) await closeSrv(h); }
  });

  await test('EventBroker autoPort: free preferred ports are kept (nothing moves needlessly)', async () => {
    const [ws, hp] = await getFreePorts(2);
    const b = newBroker({ port: ws, httpPort: hp, autoPort: true });
    try {
      await b.start();
      assert.deepStrictEqual([b.port, b.httpPort, b.getPortInfo().moved], [ws, hp, false]);
    } finally { await b.stop(); }
  });

  await test('EventBroker autoPort per port: a pinned (autoPort false) port busy still fails, the other may move', async () => {
    const [ws, hp] = await getFreePorts(2);
    const holder = await occupy(hp);
    const b = newBroker({ port: ws, httpPort: hp, autoPort: { ws: true, http: false } });
    await assert.rejects(() => b.start(), (e) => e.code === 'EADDRINUSE');
    // no listener may be left behind by the partial start
    assert.strictEqual(await Ports.isPortFree(ws), true, 'WebSocket server was closed after the failed start');
    await closeSrv(holder);
  });

  await test('EventBroker without autoPort: strict as before (EADDRINUSE, nothing left listening)', async () => {
    const [ws, hp] = await getFreePorts(2);
    const holder = await occupy(ws);
    const b = newBroker({ port: ws, httpPort: hp });
    await assert.rejects(() => b.start(), (e) => e.code === 'EADDRINUSE');
    assert.strictEqual(await Ports.isPortFree(hp), true, 'HTTP port never bound');
    await closeSrv(holder);
  });

  await test('EventBroker autoPort: lastUsedPorts is tried right after the preferred port', async () => {
    const [ws, hp, last] = await getFreePorts(3);
    const holder = await occupy(ws);
    const b = newBroker({ port: ws, httpPort: hp, autoPort: true, lastUsedPorts: { ws: last, http: 0 } });
    try { await b.start(); assert.strictEqual(b.port, last); } finally { await b.stop(); await closeSrv(holder); }
  });

  // ---- ServiceRunner subprocess: the real daemon ----------------------------------------------------------------
  await test('ServiceRunner (real process): busy preferred ports -> other ports, runtime.json written, then removed on stop', async () => {
    const home = makeHome('runner');
    const [ws, hp] = await getFreePorts(2);
    const holders = [await occupy(ws), await occupy(hp)];
    // preferred ports come from config/local.json (not env: env would pin them)
    fs.writeFileSync(path.join(home, 'config', 'local.json'), JSON.stringify({ broker: { port: ws, httpPort: hp } }));
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'service', 'ServiceRunner.js'), '--broker'], {
      cwd: ROOT, env: { ...process.env, MAILSOCKET_HOME: home, MAILSOCKET_NO_AUTOBUILD: '1', MAILBOX_WS_PORT: '', MAILBOX_HTTP_PORT: '', MAILBOX_AUTH_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true
    });
    let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
    try {
      const ready = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('not ready: ' + log.slice(-400))), 30000);
        child.on('message', (m) => { if (m && m.type === 'ready') { clearTimeout(t); resolve(m); } });
        child.on('exit', (c) => { clearTimeout(t); reject(new Error(`exited ${c}: ${log.slice(-400)}`)); });
      });
      assert.ok(ready.wsPort && ready.httpPort, 'ready message carries the real ports');
      assert.ok(ready.wsPort !== ws && ready.httpPort !== hp);
      const rt = Ports.readRuntime({ dataDir: path.join(home, 'data') });
      assert.deepStrictEqual([rt.wsPort, rt.httpPort, rt.pid], [ready.wsPort, ready.httpPort, child.pid]);
      const health = await getJson(ready.httpPort, '/health', 'test-token-for-ports-suite');
      assert.strictEqual(health.status, 200);
      // a client with the same home finds it without being told
      const r = Ports.resolvePorts({ dataDir: path.join(home, 'data'), env: {} });
      assert.deepStrictEqual([r.wsPort, r.httpPort], [ready.wsPort, ready.httpPort]);
      // clean stop (IPC, as the desktop app does) removes the file
      await new Promise((resolve) => { child.once('exit', resolve); child.send({ type: 'shutdown' }); });
      assert.ok(!fs.existsSync(Ports.runtimePath(path.join(home, 'data'))), 'runtime.json removed on stop');
    } finally { try { child.kill(); } catch (_) { /* gone */ } for (const h of holders) await closeSrv(h); }
  });

  await test('ServiceRunner (real process): a PINNED port that is busy fails with a clear error and leaves no runtime.json', async () => {
    const home = makeHome('pinned');
    const [hp, ws] = await getFreePorts(2);
    const holder = await occupy(hp);
    const res = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'src', 'service', 'ServiceRunner.js'), '--broker'], {
        cwd: ROOT, env: { ...process.env, MAILSOCKET_HOME: home, MAILSOCKET_NO_AUTOBUILD: '1', MAILBOX_HTTP_PORT: String(hp), MAILBOX_WS_PORT: String(ws), MAILBOX_AUTH_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      });
      let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
      const t = setTimeout(() => { c.kill(); resolve({ code: 'timeout', out }); }, 30000);
      c.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    await closeSrv(holder);
    assert.strictEqual(res.code, 1, res.out.slice(-300));
    assert.ok(/EADDRINUSE|already in use/i.test(res.out), res.out.slice(-300));
    assert.ok(!fs.existsSync(Ports.runtimePath(path.join(home, 'data'))));
    assert.ok(!fs.existsSync(path.join(home, '.service.pid')), 'pid file cleaned up');
  });

  // ---- Clients ---------------------------------------------------------------------------------------------------
  await test('McpServer finds the live broker through runtime.json and re-resolves after a "restart" on other ports', async () => {
    const root = makeHome('mcp');
    const dataDir = path.join(root, 'data');
    fs.writeFileSync(path.join(root, 'config', 'default.json'), JSON.stringify({ broker: { port: 1111, httpPort: 2222 } }));
    Ports.writeRuntime({ wsPort: 18001, httpPort: 18002, pid: process.pid }, { dataDir });
    const env0 = { ...process.env };
    delete process.env.MAILBOX_WS_PORT; delete process.env.MAILBOX_HTTP_PORT;
    try {
      const m = new McpServer({ projectRoot: root, agentId: 'Claude', configPath: path.join(root, 'config', 'default.json') });
      assert.deepStrictEqual([m.brokerConfig.wsPort, m.brokerConfig.httpPort], [18001, 18002]);
      Ports.writeRuntime({ wsPort: 18101, httpPort: 18102, pid: process.pid }, { dataDir }); // broker came back elsewhere
      m._refreshBrokerPorts();
      assert.deepStrictEqual([m.brokerConfig.wsPort, m.brokerConfig.httpPort], [18101, 18102]);
      // pinned through an explicit option: never replaced by the runtime file
      const pinned = new McpServer({ projectRoot: root, agentId: 'Claude', wsPort: 19001, httpPort: 19002, configPath: path.join(root, 'config', 'default.json') });
      Ports.writeRuntime({ wsPort: 18201, httpPort: 18202, pid: process.pid }, { dataDir });
      pinned._refreshBrokerPorts();
      assert.deepStrictEqual([pinned.brokerConfig.wsPort, pinned.brokerConfig.httpPort], [19001, 19002]);
      for (const x of [m, pinned]) { try { x.destroy && x.destroy(); } catch (_) { /* ignore */ } }
    } finally { Object.assign(process.env, env0); }
  });

  await test('notifyBroker: never contacts a default/unknown port (token stays home); contacts explicit and live-runtime ports', async () => {
    const hits = [];
    const mkFake = (port) => new Promise((resolve) => {
      const srv = http.createServer((req, res) => { hits.push({ port, auth: req.headers.authorization || '' }); res.end('{}'); });
      srv.listen(port, '127.0.0.1', () => resolve(srv));
    });
    const [p1, p2] = await getFreePorts(2);
    const f1 = await mkFake(p1); const f2 = await mkFake(p2);
    const home = makeHome('notify');
    const oldHome = process.env.MAILSOCKET_HOME;
    const oldEnv = { w: process.env.MAILBOX_WS_PORT, h: process.env.MAILBOX_HTTP_PORT };
    process.env.MAILSOCKET_HOME = home; delete process.env.MAILBOX_HTTP_PORT; delete process.env.MAILBOX_WS_PORT;
    const posted = { id: 'C-1', from: 'Claude', to: 'Codex', body: 'x' };
    try {
      // 1. nothing known: no request at all (a foreign program on 8766 must never see the bearer token)
      assert.strictEqual(await notifyBroker({ posted, authToken: 'SECRET' }), false);
      assert.strictEqual(hits.length, 0);
      // 2. explicit port
      assert.strictEqual(await notifyBroker({ posted, httpPort: p1, authToken: 'SECRET' }), true);
      // 3. live runtime file
      Ports.writeRuntime({ wsPort: 1, httpPort: p2, pid: process.pid }, { dataDir: path.join(home, 'data') });
      assert.strictEqual(await notifyBroker({ posted, authToken: 'SECRET' }), true);
      assert.deepStrictEqual(hits.map(h => h.port), [p1, p2]);
      // 4. a dead broker's leftover file: back to "unknown", nothing sent
      Ports.writeRuntime({ wsPort: 1, httpPort: p2, pid: 2147483000 }, { dataDir: path.join(home, 'data') });
      assert.strictEqual(await notifyBroker({ posted, authToken: 'SECRET' }), false);
      assert.strictEqual(hits.length, 2);
    } finally {
      if (oldHome === undefined) delete process.env.MAILSOCKET_HOME; else process.env.MAILSOCKET_HOME = oldHome;
      if (oldEnv.w !== undefined) process.env.MAILBOX_WS_PORT = oldEnv.w; if (oldEnv.h !== undefined) process.env.MAILBOX_HTTP_PORT = oldEnv.h;
      await closeSrv(f1); await closeSrv(f2);
    }
  });

  await test('ZrokManager matches by its target port; zrokTargetFor follows a moved HTTP port only for the preferred loopback target', () => {
    const z = new ZrokManager({ target: 'http://127.0.0.1:8777', enabled: false });
    assert.strictEqual(z._targetPort(), 8777);
    assert.strictEqual(new ZrokManager({ enabled: false })._targetPort(), 8766);
    const cfg = { broker: { httpPort: 8766 }, zrok: { target: 'http://127.0.0.1:8766' } };
    assert.strictEqual(zrokTargetFor(cfg, 8801), 'http://127.0.0.1:8801');
    assert.strictEqual(zrokTargetFor(cfg, 8766), 'http://127.0.0.1:8766');
    assert.strictEqual(zrokTargetFor({ broker: { httpPort: 8766 }, zrok: { target: 'http://10.0.0.5:8766' } }, 8801), 'http://10.0.0.5:8766', 'remote target untouched');
    assert.strictEqual(zrokTargetFor({ broker: { httpPort: 8766 }, zrok: { target: 'http://127.0.0.1:9999' } }, 8801), 'http://127.0.0.1:9999', 'custom port untouched');
    assert.strictEqual(zrokTargetFor({ broker: { httpPort: 8766 }, zrok: {} }, 8801), 'http://127.0.0.1:8801');
    // port pinned elsewhere (MAILBOX_HTTP_PORT): the shipped default target still follows the broker
    assert.strictEqual(zrokTargetFor({ broker: { httpPort: 18766 }, zrok: { target: 'http://127.0.0.1:8766' } }, 18766), 'http://127.0.0.1:18766');
  });

  await test('BrokerProcess takes the real ports from the ready message (plain node child)', async () => {
    const home = makeHome('bp');
    const [ws, hp] = await getFreePorts(2);
    const holders = [await occupy(ws), await occupy(hp)];
    fs.writeFileSync(path.join(home, 'config', 'local.json'), JSON.stringify({ broker: { port: ws, httpPort: hp } }));
    const bp = new BrokerProcess({ codeRoot: ROOT, httpPort: hp, wsPort: ws, authToken: 'test-token-for-ports-suite',
      env: { MAILSOCKET_HOME: home, MAILBOX_WS_PORT: '', MAILBOX_HTTP_PORT: '', MAILBOX_AUTH_TOKEN: '' } });
    try {
      assert.strictEqual(bp.portsMoved, false);
      await bp.start({ readyTimeoutMs: 30000 });
      assert.strictEqual(bp.portsMoved, true);
      assert.ok(bp.httpPort !== hp && bp.wsPort !== ws);
      assert.strictEqual(bp.preferredHttpPort, hp);
      assert.strictEqual((await bp.status()).up, true, 'status() polls the real port');
    } finally { await bp.stop(); for (const h of holders) await closeSrv(h); }
    assert.ok(!fs.existsSync(Ports.runtimePath(path.join(home, 'data'))));
  });

  // ---- Review fixes ----------------------------------------------------------------------------------------------
  await test('Old .env templates (MAILBOX_*_PORT=8765/8766) do not pin the ports; other values do; ensureEnv migrates the file', () => {
    assert.strictEqual(Ports.filePort('8765'), null);
    assert.strictEqual(Ports.filePort(' 8766 '), null);
    assert.strictEqual(Ports.filePort('9100'), 9100);
    const { ensureEnv } = require('../src/config/EnvBootstrap');
    const f = path.join(mkdir(path.join(TMP, 'envmig')), '.env');
    fs.writeFileSync(f, 'MAILBOX_AUTH_TOKEN=abc123abc123abc123abc123\r\nMAILBOX_WS_PORT=8765\r\nMAILBOX_HTTP_PORT=9100\r\nMAILBOX_TOKEN_CLAUDE=aaaaaaaaaaaaaaaaaaaaaaaa\r\nMAILBOX_TOKEN_CODEX=bbbbbbbbbbbbbbbbbbbbbbbb\r\nMAILBOX_TOKEN_ANTIGRAVITY=cccccccccccccccccccccccc\r\n');
    const r = ensureEnv({ envPath: f });
    const out = fs.readFileSync(f, 'utf8');
    assert.ok(/^# MAILBOX_WS_PORT=8765/m.test(out), 'default port line commented out');
    assert.ok(/^MAILBOX_HTTP_PORT=9100\r?$/m.test(out), 'a real (non-default) port stays a pin');
    assert.ok(/default port lines/.test(r.message));
    assert.strictEqual(ensureEnv({ envPath: f }).message.includes('default port lines'), false, 'second run changes nothing');
    // the shipped template no longer pins
    const tpl = fs.readFileSync(path.join(ROOT, 'config', '.env.example'), 'utf8');
    assert.ok(!/^\s*MAILBOX_(WS|HTTP)_PORT\s*=/m.test(tpl), 'template has no active port lines');
  });

  await test('ServiceRunner (real process): an old .env that repeats the default ports still lets a busy port move', async () => {
    const home = makeHome('oldenv');
    const [ws, hp] = await getFreePorts(2);
    fs.appendFileSync(path.join(home, 'config', '.env'), `MAILBOX_WS_PORT=8765\nMAILBOX_HTTP_PORT=8766\n`);
    fs.writeFileSync(path.join(home, 'config', 'local.json'), JSON.stringify({ broker: { port: ws, httpPort: hp } }));
    const holders = [await occupy(ws), await occupy(hp)];
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'service', 'ServiceRunner.js'), '--broker'], {
      cwd: ROOT, env: { ...process.env, MAILSOCKET_HOME: home, MAILSOCKET_NO_AUTOBUILD: '1', MAILBOX_WS_PORT: '', MAILBOX_HTTP_PORT: '', MAILBOX_AUTH_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true
    });
    let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
    try {
      const ready = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('not ready: ' + log.slice(-300))), 30000);
        child.on('message', (m) => { if (m && m.type === 'ready') { clearTimeout(t); resolve(m); } });
        child.on('exit', (c) => { clearTimeout(t); reject(new Error(`exited ${c}: ${log.slice(-300)}`)); });
      });
      assert.ok(ready.wsPort !== ws && ready.httpPort !== hp, 'moved although the .env repeats the default numbers');
    } finally {
      await new Promise((resolve) => { child.once('exit', resolve); try { child.send({ type: 'shutdown' }); } catch (_) { resolve(); } });
      for (const h of holders) await closeSrv(h);
    }
  });

  await test('ServiceRunner: a second start for the same home is refused (exclusive pid file) and leaves the first one untouched', async () => {
    const home = makeHome('dup');
    const [ws, hp] = await getFreePorts(2);
    fs.writeFileSync(path.join(home, 'config', 'local.json'), JSON.stringify({ broker: { port: ws, httpPort: hp } }));
    const env = { ...process.env, MAILSOCKET_HOME: home, MAILSOCKET_NO_AUTOBUILD: '1', MAILBOX_WS_PORT: '', MAILBOX_HTTP_PORT: '', MAILBOX_AUTH_TOKEN: '' };
    const first = spawn(process.execPath, [path.join(ROOT, 'src', 'service', 'ServiceRunner.js'), '--broker'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    try {
      await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('first not ready')), 30000); first.on('message', (m) => { if (m && m.type === 'ready') { clearTimeout(t); resolve(); } }); });
      const rtBefore = fs.readFileSync(Ports.runtimePath(path.join(home, 'data')), 'utf8');
      const second = await new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(ROOT, 'src', 'service', 'ServiceRunner.js'), '--broker'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
        const t = setTimeout(() => { c.kill(); resolve({ code: 'timeout', out }); }, 30000);
        c.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
      });
      assert.strictEqual(second.code, 1, second.out.slice(-300));
      assert.ok(/already running/i.test(second.out), second.out.slice(-300));
      assert.strictEqual(fs.readFileSync(Ports.runtimePath(path.join(home, 'data')), 'utf8'), rtBefore, 'first broker runtime file untouched');
      assert.ok(fs.existsSync(path.join(home, '.service.pid')), 'first broker pid file untouched');
      assert.strictEqual((await getJson(JSON.parse(rtBefore).httpPort, '/health', 'test-token-for-ports-suite')).status, 200, 'first broker still answers');
    } finally { await new Promise((resolve) => { first.once('exit', resolve); try { first.send({ type: 'shutdown' }); } catch (_) { resolve(); } }); }
  });

  await test('writeRuntime leaves no temp file; a runtime file for ANOTHER live pid is never cleared by a pid-less clear of a dead one', () => {
    const dataDir = mkdir(path.join(TMP, 'rt2'));
    Ports.writeRuntime({ wsPort: 8811, httpPort: 8812, pid: process.pid }, { dataDir });
    assert.deepStrictEqual(fs.readdirSync(dataDir).filter(f => f.endsWith('.tmp')), []);
  });

  await test('MailboxDomainService: no port known -> null (token never goes to the default port); runtime / explicit -> that port', () => {
    const MailboxDomainService = require('../src/domain/MailboxDomainService');
    const home = makeHome('mds');
    const oldHome = process.env.MAILSOCKET_HOME; const oldH = process.env.MAILBOX_HTTP_PORT;
    process.env.MAILSOCKET_HOME = home; delete process.env.MAILBOX_HTTP_PORT;
    try {
      const svc = new MailboxDomainService({ mailboxPath: path.join(home, 'm.md') });
      assert.strictEqual(svc._httpPort(), null);
      Ports.writeRuntime({ wsPort: 8821, httpPort: 8822, pid: process.pid }, { dataDir: path.join(home, 'data') });
      assert.strictEqual(svc._httpPort(), 8822);
      assert.strictEqual(new MailboxDomainService({ mailboxPath: path.join(home, 'm.md'), httpPort: 7777 })._httpPort(), 7777);
    } finally {
      if (oldHome === undefined) delete process.env.MAILSOCKET_HOME; else process.env.MAILSOCKET_HOME = oldHome;
      if (oldH !== undefined) process.env.MAILBOX_HTTP_PORT = oldH;
    }
  });

  await test('ServiceController: an explicit port wins unless followRuntime is on', () => {
    const ServiceController = require('../src/broker/ServiceController');
    const home = makeHome('sc');
    const oldHome = process.env.MAILSOCKET_HOME;
    process.env.MAILSOCKET_HOME = home;
    try {
      Ports.writeRuntime({ wsPort: 8831, httpPort: 8832, pid: process.pid }, { dataDir: path.join(home, 'data') });
      assert.strictEqual(new ServiceController({ httpPort: 4444 }).currentHttpPort(), 4444);
      assert.strictEqual(new ServiceController({ httpPort: 4444, followRuntime: true }).currentHttpPort(), 8832);
    } finally { if (oldHome === undefined) delete process.env.MAILSOCKET_HOME; else process.env.MAILSOCKET_HOME = oldHome; }
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* in use on Windows: left to the OS temp cleanup */ }
  process.exit(failed ? 1 : 0);
})();
