/**
 * Regression tests for the audit fixes: a missing mailbox must not kill the broker, board log events carry their project,
 * the start-failure summary hides stack frames, and a throwing timer body is contained.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventBroker = require('../src/broker/EventBroker');
const BoardDomainService = require('../src/domain/BoardDomainService');
const { BrokerProcess } = require('../electron/BrokerProcess');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-audit-'));
  const quiet = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };

  await test('Default project with a missing mailbox: broker object is created, no watcher, watcherError set', () => {
    const def = {
      id: 'demo', name: 'Demo', mailboxPath: path.join(tmp, 'nope', 'TEAM_MAILBOX.md'), headerFormat: 'broker', mutexName: 'x',
      statePath: path.join(tmp, 'state.json'), boardPath: path.join(tmp, 'board.json')
    };
    const broker = quiet(() => new EventBroker({
      projectList: [def], defaultProject: 'demo', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
      appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
      localConfigPath: path.join(tmp, 'local.json')
    }));
    const ctx = broker.getProject('demo');
    assert.strictEqual(ctx.watcher, null);
    assert.ok(/not found/.test(ctx.watcherError), 'watcherError explains why');
    assert.ok(!fs.existsSync(def.mailboxPath), 'the mailbox must not be created (no split mailbox)');
  });

  await test('Board activity events are tagged with their project', () => {
    const events = [];
    const board = new BoardDomainService({
      storagePath: path.join(tmp, 'b2.json'), projectId: 'alpha', logger: { log: (e) => events.push(e) }
    });
    board.createTask({ title: 'Secret card', createdBy: 'Claude' });
    assert.ok(events.length > 0, 'a create event is logged');
    assert.ok(events.every(e => e.project === 'alpha'), 'every board event names its project');
  });

  await test('BrokerProcess.failureSummary drops stack frames and keeps the message', () => {
    const bp = new BrokerProcess({ codeRoot: tmp, httpPort: 1, wsPort: 2 });
    bp.logTail = ['Error: mailbox not found', '    at a (x.js:1:1)', '    at b (y.js:2:2)', '    at c (z.js:3:3)'];
    assert.strictEqual(bp.failureSummary(), 'Error: mailbox not found');
  });

  await test('A throwing guarded timer body is contained (does not throw out of the interval)', () => {
    const def = {
      id: 'p', name: 'P', mailboxPath: path.join(tmp, 'x', 'M.md'), headerFormat: 'broker', mutexName: 'x',
      statePath: path.join(tmp, 's3.json'), boardPath: path.join(tmp, 'b3.json')
    };
    const broker = quiet(() => new EventBroker({
      projectList: [def], defaultProject: 'p', registryPath: path.join(tmp, 'reg3.json'), logFilePath: path.join(tmp, 'l3.jsonl'),
      appsPath: path.join(tmp, 'a3.json'), appRequestsPath: path.join(tmp, 'r3.json'), usageStoragePath: path.join(tmp, 'u3.json'),
      localConfigPath: path.join(tmp, 'lc3.json')
    }));
    const err = console.error; console.error = () => {};
    try { broker._guarded('boom', () => { throw new Error('lock timeout'); }); } finally { console.error = err; }
    assert.ok(/lock timeout/.test(broker.lastError));
  });

  await test('First-run placeholder project lives under the writable home, not the code folder', () => {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const saved = { h: process.env.MAILSOCKET_HOME, k: process.env.MAILSOCKET_PACKAGED };
    process.env.MAILSOCKET_HOME = home; process.env.MAILSOCKET_PACKAGED = '1';
    try {
      const broker = quiet(() => new EventBroker({
        projectList: [], registryPath: path.join(tmp, 'reg4.json'), logFilePath: path.join(tmp, 'l4.jsonl'),
        appsPath: path.join(tmp, 'a4.json'), appRequestsPath: path.join(tmp, 'r4.json'), usageStoragePath: path.join(tmp, 'u4.json'),
        localConfigPath: path.join(tmp, 'lc4.json')
      }));
      const def = broker.getProject().def;
      assert.ok(def.placeholder);
      assert.ok(path.resolve(def.statePath).startsWith(path.resolve(home)), `state path ${def.statePath} must be under ${home}`);
    } finally {
      for (const [k, v] of [['MAILSOCKET_HOME', saved.h], ['MAILSOCKET_PACKAGED', saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  await test('zrok: the placeholder token from .env.example never enables the tunnel; a real one does', () => {
    const { hasRealZrokToken } = require('../src/service/ServiceRunner');
    for (const v of [undefined, '', '   ', 'your-zrok-token-here', 'YOUR-ZROK-TOKEN-HERE', '<token>']) assert.strictEqual(hasRealZrokToken(v), false, String(v));
    assert.strictEqual(hasRealZrokToken('abc123def456'), true);
  });

  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* temp cleanup is best effort */ }
  console.log(`\nAUDIT FIXES SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
