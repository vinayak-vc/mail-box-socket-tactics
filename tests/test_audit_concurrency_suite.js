/**
 * Audit regression tests: FileLock (dead owner, write failure, takeover), project-scoped adapter locks and processed ids,
 * adapter ack queue + failure cap + backoff, ad-hoc MCP project isolation, per-project wait_for_message cursors,
 * `ServiceRunner --stop` not touching zrok when it is disabled, updater busy guards.
 * Never touches the real zrok binary or the developer's MailSocket home.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-audit-conc-'));
process.env.MAILSOCKET_HOME = path.join(TMP, 'home'); // LockManager default dir resolves under the home
fs.mkdirSync(process.env.MAILSOCKET_HOME, { recursive: true });

const { withFileLockSync } = require('../src/domain/FileLock');
const LockManager = require('../src/adapters/LockManager');
const ClaudeAdapter = require('../src/adapters/ClaudeAdapter');
const McpServer = require('../src/mcp/McpServer');
const ServiceRunner = require('../src/service/ServiceRunner');
const { Updater } = require('../src/update/Updater');
const InstallScripts = require('../src/update/InstallScripts');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const quiet = async (fn) => {
  const l = console.log, w = console.warn, e = console.error;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; }
};

(async () => {
  // ── FileLock ────────────────────────────────────────────────
  await test('FileLock: a lock whose owner pid is dead is taken over immediately (not after staleMs)', () => {
    const target = path.join(TMP, 'dead.json');
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const deadPid = parseInt(dead.stdout, 10);
    fs.writeFileSync(`${target}.lock`, `${deadPid}:${Date.now()}:abc`);
    const t0 = Date.now();
    const out = withFileLockSync(target, () => 'ok', { timeoutMs: 3000, staleMs: 60000 });
    assert.strictEqual(out, 'ok');
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
    assert.ok(!fs.existsSync(`${target}.lock`), 'lock released');
    assert.deepStrictEqual(fs.readdirSync(TMP).filter(f => f.includes('.stale.')), [], 'no graveyard files left');
  });

  await test('FileLock: a live owner is NOT taken over (times out)', () => {
    const target = path.join(TMP, 'live.json');
    fs.writeFileSync(`${target}.lock`, `${process.pid}:${Date.now()}:abc`);
    assert.throws(() => withFileLockSync(target, () => 1, { timeoutMs: 150, staleMs: 60000 }), /Could not acquire lock/);
    assert.ok(fs.existsSync(`${target}.lock`), 'the live holder keeps its lock');
    fs.unlinkSync(`${target}.lock`);
  });

  await test('FileLock: write failure after open leaves no empty lock file behind', () => {
    const target = path.join(TMP, 'leak.json');
    const orig = fs.writeSync;
    fs.writeSync = () => { throw new Error('disk full (simulated)'); };
    try {
      assert.throws(() => withFileLockSync(target, () => 1, { timeoutMs: 200 }), /disk full/);
    } finally { fs.writeSync = orig; }
    assert.ok(!fs.existsSync(`${target}.lock`), 'lock file removed');
    assert.strictEqual(withFileLockSync(target, () => 'again', { timeoutMs: 200 }), 'again');
  });

  // ── LockManager ─────────────────────────────────────────────
  await test('LockManager: default dir is under the home, lock paths are project-scoped, same id in two projects does not collide', () => {
    const a = new LockManager('Claude', null, 'alpha');
    const b = new LockManager('Claude', null, 'beta');
    assert.ok(a.baseDir.startsWith(process.env.MAILSOCKET_HOME), a.baseDir);
    assert.ok(a.getLockPath('C-1').endsWith(path.join('alpha', 'C-1.lock')));
    assert.ok(a.acquireLock('C-1').acquired);
    assert.ok(b.acquireLock('C-1').acquired, 'beta can lock its own C-1');
    assert.strictEqual(b.releaseLock('C-1'), true);
    assert.ok(fs.existsSync(a.getLockPath('C-1')), "beta's release must not remove alpha's lock");
    a.releaseLock('C-1');
  });

  await test('LockManager: ids are sanitised for file names', () => {
    const m = new LockManager('Claude', path.join(TMP, 'lm'), '../evil');
    assert.ok(m.getLockPath('..\\..\\x/y').startsWith(path.join(TMP, 'lm')));
    assert.ok(!path.basename(m.getLockPath('a/b')).includes('/'));
  });

  await test('LockManager: expired lock is recovered by exactly one of several racers', () => {
    const dir = path.join(TMP, 'lm2');
    const owner = new LockManager('Claude', dir, 'p');
    owner.acquireLock('M-1', 1);
    const start = Date.now(); while (Date.now() - start < 10) { /* lease expires */ }
    const racers = [1, 2, 3, 4].map(() => new LockManager('Claude', dir, 'p'));
    const results = racers.map(r => r.acquireLock('M-1', 5000));
    assert.strictEqual(results.filter(r => r.acquired).length, 1);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'p')).filter(f => f.includes('.stale.')), []);
  });

  // ── Adapter ─────────────────────────────────────────────────
  const mailbox = path.join(TMP, 'MAILBOX.md');
  fs.writeFileSync(mailbox, '### [X-1] Codex -> Claude, 2026-10-28 10:00\nDo it\n', 'utf8');
  const mkAdapter = (extra = {}) => new ClaudeAdapter({
    execMode: 'mock', mailboxPath: mailbox, lockDir: path.join(TMP, 'adapter-locks'), projectId: 'alpha', ...extra
  });
  const fakeSocket = (state) => ({ readyState: state, sent: [], send(d) { this.sent.push(JSON.parse(d)); }, close() {} });

  await test('Adapter: acks produced while disconnected are queued and flushed after re-authentication', async () => {
    const ad = mkAdapter({ mockHandler: async () => ({ evidence: 'done' }) });
    ad.ws = fakeSocket(3); // CLOSED
    await quiet(() => ad.handleNotification({ messageId: 'X-1', recipientRaw: 'Claude', project: 'alpha', number: 1, sender: 'Codex' }));
    assert.ok(ad.pendingAcks.length >= 3, `queued ${ad.pendingAcks.length}`);
    const ws = fakeSocket(1); // OPEN
    ad.ws = ws;
    ad.currentReconnectDelay = 20000;
    await quiet(() => ad.handleBrokerMessage({ type: 'AUTH_RESPONSE', success: true }));
    const statuses = ws.sent.filter(m => m.messageId === 'X-1').map(m => m.status);
    assert.ok(statuses.includes('COMPLETED') && statuses.includes('CLAIMED'), statuses.join(','));
    assert.strictEqual(ad.pendingAcks.length, 0);
    assert.strictEqual(ad.currentReconnectDelay, ad.reconnectIntervalMs, 'backoff reset after authentication');
  });

  await test('Adapter: processed ids are project-scoped and un-prefixed ids from old state migrate to the configured project', () => {
    const statePath = path.join(TMP, 'adapter_state.json');
    fs.writeFileSync(statePath, JSON.stringify({ processedMessageIds: ['X-1', 'beta:X-9'] }));
    const ad = mkAdapter({ statePath });
    assert.ok(ad.processedMessageIds.has('alpha:X-1'));
    assert.ok(ad.processedMessageIds.has('beta:X-9'));
    assert.ok(!ad.processedMessageIds.has('X-1'));
    const other = mkAdapter({ statePath: path.join(TMP, 'nostate.json'), projectId: 'beta' });
    assert.ok(!other.processedMessageIds.has('beta:X-1'));
  });

  await test('Adapter: a FAILED message is re-run at most maxRetries times locally', async () => {
    let runs = 0;
    const ad = mkAdapter({ maxRetries: 3, mockHandler: async () => { runs++; throw new Error('boom'); } });
    for (let i = 0; i < 6; i++) await quiet(() => ad.handleNotification({ messageId: 'X-1', recipientRaw: 'Claude', project: 'alpha', number: 1, sender: 'Codex' }));
    assert.strictEqual(runs, 3);
  });

  await test('Adapter: reconnect backoff is exponential and capped at 60s', () => {
    const ad = mkAdapter();
    ad.reconnectIntervalMs = 3000; ad.currentReconnectDelay = 3000;
    const seen = [];
    const realSet = global.setTimeout;
    global.setTimeout = (fn, ms) => { seen.push(ms); return { unref() {} }; };
    try {
      for (let i = 0; i < 8; i++) { ad.reconnectTimer = null; ad.scheduleReconnect(); }
    } finally { global.setTimeout = realSet; }
    assert.deepStrictEqual(seen.slice(0, 3), [3000, 6000, 12000]);
    assert.strictEqual(Math.max(...seen), 60000);
  });

  // ── McpServer ───────────────────────────────────────────────
  const savedEnv = { p: process.env.MAILBOX_PATH, j: process.env.MAILBOX_PROJECT, m: process.env.MAILBOX_MUTEX };
  delete process.env.MAILBOX_PATH; delete process.env.MAILBOX_PROJECT; delete process.env.MAILBOX_MUTEX;
  const rpc = (mcp) => async (name, args = {}) => {
    const res = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    if (res.error) throw new Error(res.error.message);
    return JSON.parse(res.result.content[0].text);
  };

  await test('McpServer: an ad-hoc MAILBOX_PATH project gets its own state/board/mutex, not the legacy data files', () => {
    const root = path.join(TMP, 'mcproot');
    const mk = (mb) => { fs.mkdirSync(path.dirname(mb), { recursive: true }); fs.writeFileSync(mb, '# m\n'); return new McpServer({ agentId: 'Claude', projectRoot: root, mailboxPath: mb, usageStoragePath: path.join(TMP, 'u.json') }); };
    const s1 = mk(path.join(TMP, 'one', 'MB.md'));
    const s2 = mk(path.join(TMP, 'two', 'MB.md'));
    const d1 = s1.projectDefs.get(s1.defaultProjectId);
    const d2 = s2.projectDefs.get(s2.defaultProjectId);
    assert.ok(d1.statePath.includes('_adhoc-') && d1.boardPath.includes('_adhoc-'));
    assert.notStrictEqual(d1.statePath, path.join(root, 'data', 'mailbox_state.json'));
    assert.notStrictEqual(d1.boardPath, path.join(root, 'data', 'board.json'));
    assert.notStrictEqual(d1.statePath, d2.statePath);
    assert.notStrictEqual(d1.boardPath, d2.boardPath);
    assert.notStrictEqual(d1.mutexName, d2.mutexName);
  });

  await test('McpServer: wait_for_message with project "all" keeps one baseline per project', async () => {
    const alpha = path.join(TMP, 'w-alpha.md');
    const beta = path.join(TMP, 'w-beta.md');
    const msg = (n) => `\n### [X-${n}] Codex -> Claude, 2026-10-28 10:00\nbody ${n}\n`;
    fs.writeFileSync(alpha, '# a\n' + [1, 2, 3, 4, 5, 6, 7, 8].map(msg).join(''));
    fs.writeFileSync(beta, '# b\n' + msg(1) + msg(2));
    const cfg = path.join(TMP, 'w-config.json');
    fs.writeFileSync(cfg, JSON.stringify({
      broker: { authToken: 'x', port: 1 }, defaultProject: 'alpha',
      projects: {
        alpha: { name: 'A', mailbox: { path: alpha, mutexName: 'Global\\WA' }, statePath: path.join(TMP, 'w-a-state.json'), boardPath: path.join(TMP, 'w-a-board.json') },
        beta: { name: 'B', mailbox: { path: beta, mutexName: 'Global\\WB' }, statePath: path.join(TMP, 'w-b-state.json'), boardPath: path.join(TMP, 'w-b-board.json') }
      }
    }));
    const mcp = new McpServer({ agentId: 'Claude', projectRoot: TMP, configPath: cfg, usageStoragePath: path.join(TMP, 'u2.json'), registryPath: path.join(TMP, 'w-reg.json'), logFilePath: path.join(TMP, 'w-log.jsonl') });
    const call = rpc(mcp);
    setTimeout(() => fs.appendFileSync(beta, msg(3)), 400); // number 3 < alpha's max 8: a shared cursor would hide it
    const r = await call('wait_for_message', { project: 'all', timeoutSeconds: 6 });
    assert.strictEqual(r.timeout, false, 'must not time out');
    assert.strictEqual(r.project, 'beta');
    assert.strictEqual(r.message.id, 'X-3');
  });
  for (const [k, v] of [['MAILBOX_PATH', savedEnv.p], ['MAILBOX_PROJECT', savedEnv.j], ['MAILBOX_MUTEX', savedEnv.m]]) { if (v !== undefined) process.env[k] = v; }

  // ── ServiceRunner ───────────────────────────────────────────
  await test('ServiceRunner: zrok cleanup condition requires zrok enabled (or --zrok)', () => {
    assert.strictEqual(ServiceRunner.shouldCleanupZrok({ zrok: { enabled: false } }, []), false);
    assert.strictEqual(ServiceRunner.shouldCleanupZrok({}, []), false);
    assert.strictEqual(ServiceRunner.shouldCleanupZrok({ zrok: { enabled: true } }, []), true);
    assert.strictEqual(ServiceRunner.shouldCleanupZrok({}, ['--stop', '--zrok']), true);
  });

  const runStop = (extraArgs) => {
    const home = fs.mkdtempSync(path.join(TMP, 'stophome-'));
    const marker = path.join(home, 'zrok-called.txt');
    const win = process.platform === 'win32';
    const fake = path.join(home, win ? 'fake-zrok.cmd' : 'fake-zrok.sh');
    fs.writeFileSync(fake, win ? `@echo off\r\necho called>> "${marker}"\r\n` : `#!/bin/sh\necho called >> "${marker}"\n`, { mode: 0o755 });
    const env = { ...process.env, MAILSOCKET_HOME: home, MAILSOCKET_PACKAGED: '1', MAILBOX_AUTH_TOKEN: 'test-token-not-default', ZROK_BIN: fake };
    delete env.ZROK_TOKEN;
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'service', 'ServiceRunner.js'), '--stop', ...extraArgs], { env, encoding: 'utf8', timeout: 30000 });
    return { r, called: fs.existsSync(marker) };
  };
  // The two spawn-based tests run `ServiceRunner --stop` against a temp home (set SKIP_STOP_E2E=1 to skip them)
  const e2e = process.env.SKIP_STOP_E2E === '1' ? async () => {} : test;
  await e2e('ServiceRunner --stop does not call zrok when zrok is disabled', () => {
    const { r, called } = runStop([]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(called, false, 'the zrok binary must not be invoked');
  });
  await e2e('ServiceRunner --stop --zrok does call the (fake) zrok binary (positive control)', () => {
    const { r, called } = runStop(['--zrok']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(called, true);
  });

  await test('ServiceRunner: removePidFileIfOurs only deletes a pid file holding our pid', () => {
    const pidPath = require('../src/config/Paths').pidPath();
    fs.writeFileSync(pidPath, String(process.pid + 100000));
    ServiceRunner.removePidFileIfOurs();
    assert.ok(fs.existsSync(pidPath), "another process's pid file stays");
    fs.writeFileSync(pidPath, String(process.pid));
    ServiceRunner.removePidFileIfOurs();
    assert.ok(!fs.existsSync(pidPath));
  });

  // ── Updater ─────────────────────────────────────────────────
  await test('Updater: a second download while one is running is refused', async () => {
    const u = new Updater({ appVersion: '1.0.0', platform: 'windows', home: path.join(TMP, 'uhome'), config: {}, httpGet: () => new Promise(() => {}) });
    const manifest = { version: '9.9.9', installerUrl: 'https://example.invalid/x.exe', installerSizeBytes: 1, installerSha256: 'a'.repeat(64) };
    const first = u.download(manifest).catch(() => {});
    await assert.rejects(() => u.download(manifest), /already running/);
    u.cancelDownload(); // pending httpGet never resolves: the first stays pending, which is fine for this test
    void first;
  });

  await test('InstallScripts.launchHelper: starts the helper at most once per work dir', () => {
    const calls = [];
    const spawnFn = (...a) => { calls.push(a); return { unref() {} }; };
    const opts = { platform: 'windows', workDir: path.join(TMP, 'helper'), pid: 1, installerPath: path.join(TMP, 'i.exe'), installDir: TMP, newExe: path.join(TMP, 'n.exe'), oldExe: path.join(TMP, 'o.exe'), spawnFn };
    InstallScripts.launchHelper(opts);
    assert.throws(() => InstallScripts.launchHelper(opts), /already started/);
    assert.strictEqual(calls.length, 1);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* best effort */ }
  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
