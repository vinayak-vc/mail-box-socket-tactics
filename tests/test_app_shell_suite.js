/**
 * test_app_shell_suite.js  (BT-24)
 * Everything about the desktop shell that can run without the Electron binary:
 * broker child process (start, port conflict, clean stop), the MCP launcher copy (stable entry, version switch,
 * a real MCP session through it while the broker runs), app settings, and static security checks of electron/main.js.
 * NOT covered here (needs the Electron binary and a display): window, tray, single-instance focus, login item.
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getFreePorts } = require('./free_port');
const { BrokerProcess, isPortFree } = require('../electron/BrokerProcess');
const { installLauncher, agentEntry, stopLauncherProcesses } = require('../electron/McpLauncher');
const settings = require('../electron/settings');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-shell-'));
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

/** One MCP stdio session: sends requests, resolves with the responses by id. */
function mcpSession(entry, env) {
  const child = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = ''; const waiters = new Map(); let err = '';
  child.stderr.on('data', d => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch (_) { /* log noise */ }
    }
  });
  const call = (id, method, params = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`MCP ${method} timed out. stderr: ${err.slice(-300)}`)), 15000);
    waiters.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { call, close: () => { try { child.kill(); } catch (_) { /* gone */ } } };
}

(async () => {
  console.log('RUNNING APP SHELL SUITE (BT-24)\n');
  const [httpPort, wsPort] = await getFreePorts(2);
  const env = { MAILSOCKET_HOME: HOME, MAILBOX_HTTP_PORT: String(httpPort), MAILBOX_WS_PORT: String(wsPort) };
  process.env.MAILSOCKET_HOME = HOME; // for ensureHome in this process
  const { ensureHome } = require('../src/config/EnvBootstrap');
  ensureHome();
  const broker = new BrokerProcess({ codeRoot: ROOT, httpPort, wsPort, env });

  await test('Broker child starts, reports status, binds 127.0.0.1 only', async () => {
    assert.deepStrictEqual(await broker.portConflicts(), [], 'ports free before start');
    await broker.start({ readyTimeoutMs: 30000 });
    assert.ok(broker.running);
    const st = await broker.status();
    assert.strictEqual(st.up, true);
    // not reachable through a non-loopback address
    const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
      const reachable = await new Promise((res) => {
        const s = net.connect({ host: lan.address, port: httpPort, timeout: 1500 });
        s.on('connect', () => { s.destroy(); res(true); });
        s.on('error', () => res(false)); s.on('timeout', () => { s.destroy(); res(false); });
      });
      assert.strictEqual(reachable, false, `broker must not answer on ${lan.address}`);
    }
  });

  await test('Port conflict is detected (before a second start)', async () => {
    const other = new BrokerProcess({ codeRoot: ROOT, httpPort, wsPort, env });
    assert.deepStrictEqual((await other.portConflicts()).sort(), [httpPort, wsPort].sort());
    assert.strictEqual(await isPortFree(httpPort), false);
  });

  await test('MCP launcher: stable entry, real MCP session (initialize, tools/list, tools/call) while the broker runs', async () => {
    const r = installLauncher({ codeRoot: ROOT, home: HOME, version: '1.0.0' });
    assert.strictEqual(r.launcher, path.join(HOME, 'mcp', 'launch.js'));
    assert.ok(fs.existsSync(path.join(r.dir, 'src', 'mcp', 'McpServer.js')));
    assert.ok(fs.existsSync(path.join(r.dir, 'node_modules', 'ws', 'package.json')));
    const entry = agentEntry({ home: HOME, agent: 'Claude', command: process.execPath, nodeMode: false });
    const s = mcpSession(entry, env);
    try {
      const init = await s.call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      assert.ok(init.result, JSON.stringify(init));
      const list = await s.call(2, 'tools/list');
      assert.ok(list.result.tools.some(t => t.name === 'list_projects'));
      const call = await s.call(3, 'tools/call', { name: 'list_projects', arguments: {} });
      assert.ok(call.result && !call.error, JSON.stringify(call));
    } finally { s.close(); }
  });

  await test('Launcher keeps working across an app update: new version copy, same launch.js, old version kept', async () => {
    const before = fs.readFileSync(path.join(HOME, 'mcp', 'launch.js'), 'utf8');
    const r2 = installLauncher({ codeRoot: ROOT, home: HOME, version: '1.0.1' });
    assert.strictEqual(r2.copied, true);
    assert.strictEqual(fs.readFileSync(path.join(HOME, 'mcp', 'launch.js'), 'utf8'), before, 'launch.js path and content stable');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(HOME, 'mcp', 'current.json'), 'utf8')).version, '1.0.1');
    assert.ok(fs.existsSync(path.join(HOME, 'mcp', '1.0.0')), 'previous version still there for running agents');
    assert.strictEqual(installLauncher({ codeRoot: ROOT, home: HOME, version: '1.0.1' }).copied, false, 'idempotent');
    const s = mcpSession(agentEntry({ home: HOME, agent: 'Codex', command: process.execPath, nodeMode: false }), env);
    try { assert.ok((await s.call(1, 'tools/list')).result.tools.length > 5); } finally { s.close(); }
    assert.throws(() => installLauncher({ codeRoot: ROOT, home: HOME, version: '../evil' }), /unsafe version/);
  });

  await test('Launcher prunes old versions but never the active one', () => {
    for (const v of ['1.0.2', '1.0.3', '1.0.4']) installLauncher({ codeRoot: ROOT, home: HOME, version: v, keep: 2 });
    const dirs = fs.readdirSync(path.join(HOME, 'mcp'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
    assert.ok(dirs.includes('1.0.4'));
    assert.ok(dirs.length <= 3, `kept ${dirs}`);
  });

  await test('Before an update the app can stop the MCP processes started through the launcher', async () => {
    const entry = agentEntry({ home: HOME, agent: 'Claude', command: process.execPath, nodeMode: false });
    const s = mcpSession(entry, env);
    await s.call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const pids = fs.readdirSync(path.join(HOME, 'mcp', 'pids'));
    assert.ok(pids.length >= 1, 'launcher registered its pid');
    assert.ok(stopLauncherProcesses(HOME) >= 1);
    await new Promise(r => setTimeout(r, 1000));
    const alive = pids.map(f => parseInt(f, 10)).filter(pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } });
    assert.deepStrictEqual(alive, [], 'launcher processes are gone');
    s.close();
    assert.strictEqual(stopLauncherProcesses(HOME), 0, 'nothing left to stop');
  });

  await test('Clean stop: broker shuts down through IPC (not killed), ports freed, pid file removed', async () => {
    const r = await broker.stop();
    assert.strictEqual(r.clean, true, 'exited on its own within the timeout');
    assert.strictEqual(broker.running, false);
    assert.deepStrictEqual(await broker.portConflicts(), []);
    assert.ok(!fs.existsSync(path.join(HOME, '.service.pid')), 'pid file removed');
    assert.strictEqual((await broker.status()).up, false);
  });

  await test('A broker that dies during start rejects with its last log lines', async () => {
    const bad = new BrokerProcess({ codeRoot: ROOT, httpPort, wsPort, env: { ...env, MAILSOCKET_HOME: path.join(HOME, 'no-env-here') } });
    await assert.rejects(() => bad.start({ readyTimeoutMs: 20000 }), /exited during start|did not become ready/);
  });

  await test('App settings: defaults, round trip, invalid values fall back', () => {
    assert.deepStrictEqual(settings.load(path.join(HOME, 'fresh')), { openIn: 'window', startOnLogin: false, skippedVersions: [] });
    settings.save(HOME, { openIn: 'browser', startOnLogin: true });
    assert.deepStrictEqual(settings.load(HOME), { openIn: 'browser', startOnLogin: true, skippedVersions: [] });
    fs.writeFileSync(settings.settingsPath(HOME), '{"openIn":"evil","startOnLogin":"yes"}');
    assert.deepStrictEqual(settings.load(HOME), { openIn: 'window', startOnLogin: false, skippedVersions: [] });
    fs.writeFileSync(settings.settingsPath(HOME), 'not json');
    assert.deepStrictEqual(settings.load(HOME), { openIn: 'window', startOnLogin: false, skippedVersions: [] });
  });

  await test('electron/main.js security settings (static check)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
    for (const must of ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', 'webSecurity: true',
      'Content-Security-Policy', "default-src 'self'", "frame-ancestors 'none'", 'setPermissionRequestHandler', 'will-navigate', 'setWindowOpenHandler', 'requestSingleInstanceLock', "'before-quit'"]) {
      assert.ok(src.includes(must), `missing: ${must}`);
    }
    for (const mustNot of ['nodeIntegration: true', 'contextIsolation: false', 'webviewTag: true', 'enableRemoteModule', 'webSecurity: false', 'allowRunningInsecureContent']) {
      assert.ok(!src.includes(mustNot), `forbidden: ${mustNot}`);
    }
    assert.ok(!/0\.0\.0\.0/.test(src) && !/loadURL\(['"`]https?:\/\/(?!127)/.test(src), 'no non-loopback URL');
  });

  await broker.stop();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
