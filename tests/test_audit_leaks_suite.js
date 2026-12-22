/**
 * Regression tests for the cross-project leak fixes: agent telemetry is project-aware, a removed project leaves no
 * runtime state behind, projects can not share files, leftover data blocks id re-use, and the state file prunes history.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventBroker = require('../src/broker/EventBroker');
const StateStore = require('../src/broker/StateStore');
const { normalizeProjects, normalizeProject, DEFAULT_MUTEX_NAME } = require('../src/config/ProjectConfig');
const { prepareProject, createProject } = require('../src/config/ProjectCreator');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack}`); }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-leaks-'));
  const quiet = (fn) => { const w = console.warn, l = console.log; console.warn = () => {}; console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
  const mkdef = (id) => {
    const dir = path.join(tmp, id); fs.mkdirSync(dir, { recursive: true });
    const mb = path.join(dir, 'MAILBOX.md'); fs.writeFileSync(mb, '# mailbox\n');
    return { id, name: id.toUpperCase(), mailboxPath: mb, headerFormat: 'broker', mutexName: `m-${id}`, statePath: path.join(dir, 's.json'), boardPath: path.join(dir, 'b.json') };
  };
  const mkBroker = (defs, tag) => quiet(() => new EventBroker({
    projectList: defs, defaultProject: defs[0].id, registryPath: path.join(tmp, `reg-${tag}.json`), logFilePath: path.join(tmp, `log-${tag}.jsonl`),
    appsPath: path.join(tmp, `apps-${tag}.json`), appRequestsPath: path.join(tmp, `req-${tag}.json`), usageStoragePath: path.join(tmp, `use-${tag}.json`),
    localConfigPath: path.join(tmp, `local-${tag}.json`)
  }));

  await test('An ack in project B does not clear the task an agent works on in project A', () => {
    const broker = mkBroker([mkdef('a'), mkdef('b')], 't1');
    const a = broker.getProject('a'), b = broker.getProject('b');
    a.stateStore.getOrCreateTask({ messageId: 'A-1', sender: 'X', recipientRaw: 'Claude' });
    b.stateStore.getOrCreateTask({ messageId: 'B-1', sender: 'X', recipientRaw: 'Claude' });
    broker.agentTelemetry.set('claude', { status: 'idle', currentTaskId: null, currentTaskTitle: null, project: null, completedCount: 0, failedCount: 0 });
    quiet(() => broker.handleMessageAck('Claude', { messageId: 'A-1', status: 'CLAIMED', workerId: 'w' }, a));
    const t = broker.agentTelemetry.get('claude');
    assert.strictEqual(t.currentTaskId, 'A-1');
    assert.strictEqual(t.project, 'a');
    quiet(() => broker.handleMessageAck('Claude', { messageId: 'B-1', status: 'COMPLETED', workerId: 'w' }, b));
    assert.strictEqual(t.currentTaskId, 'A-1', 'task of project a is kept');
    assert.strictEqual(t.status, 'working');
    quiet(() => broker.handleMessageAck('Claude', { messageId: 'A-1', status: 'COMPLETED', workerId: 'w' }, a));
    assert.strictEqual(t.currentTaskId, null);
    assert.strictEqual(t.status, 'idle');
  });

  await test('Removing a project purges dispatch, loop and delivery state for its id', () => {
    const broker = mkBroker([mkdef('a'), mkdef('b')], 't2');
    broker.dispatchedAgents.set('b:M-1', new Set(['claude']));
    broker.dispatchedAgents.set('a:M-1', new Set(['claude']));
    broker.loopDetector.pairs.set('b:x<->y', { timestamps: [1] });
    const ws = { send() {}, on() {}, readyState: 1 };
    const st = { authenticated: true, subscriptions: new Set(), deliveredMessages: new Set(['b:M-1', 'a:M-1']) };
    broker.clients.set(ws, st);
    quiet(() => broker.removeProject('b'));
    assert.ok(!broker.dispatchedAgents.has('b:M-1'));
    assert.ok(broker.dispatchedAgents.has('a:M-1'));
    assert.ok(!broker.loopDetector.pairs.has('b:x<->y'));
    assert.ok(!st.deliveredMessages.has('b:M-1') && st.deliveredMessages.has('a:M-1'));
  });

  await test('normalizeProjects rejects two projects sharing a mailbox, state or board file', () => {
    const mk = (extra) => ({ projects: { p1: { mailbox: { path: path.join(tmp, 'x', 'M.md') } }, p2: { mailbox: { path: path.join(tmp, 'y', 'M.md') }, ...extra } } });
    assert.doesNotThrow(() => normalizeProjects(mk({}), { root: tmp }));
    assert.throws(() => normalizeProjects({ projects: { p1: { mailbox: { path: path.join(tmp, 'x', 'M.md') } }, p2: { mailbox: { path: path.join(tmp, 'X', 'm.md') } } } }, { root: tmp }), /share the same mailbox/);
    assert.throws(() => normalizeProjects(mk({ statePath: 'data/projects/p1/mailbox_state.json' }), { root: tmp }), /state file/);
    assert.throws(() => normalizeProjects(mk({ boardPath: 'data/projects/p1/board.json' }), { root: tmp }), /board file/);
  });

  await test('Mutex is derived from the project id; legacy single mailbox keeps the old default', () => {
    const multi = normalizeProjects({ projects: { p1: { mailbox: { path: path.join(tmp, 'x', 'M.md') } }, p2: { mailbox: { path: path.join(tmp, 'y', 'M.md') } } } }, { root: tmp });
    assert.notStrictEqual(multi.projects[0].mutexName, multi.projects[1].mutexName);
    assert.ok(multi.projects[0].mutexName.includes('p1'));
    const legacy = normalizeProjects({ mailbox: { path: path.join(tmp, 'x', 'M.md') } }, { root: tmp });
    assert.strictEqual(legacy.projects[0].mutexName, DEFAULT_MUTEX_NAME);
  });

  await test('prepareProject rejects state/board/mailbox files another project already uses', () => {
    const root = path.join(tmp, 'home1'); fs.mkdirSync(root, { recursive: true });
    const mb = path.join(root, 'M.md'); fs.writeFileSync(mb, '#');
    const st = path.join(root, 's.json'); fs.writeFileSync(st, '{}');
    const bd = path.join(root, 'b.json'); fs.writeFileSync(bd, '{}');
    const other = normalizeProject('first', { name: 'First', mailbox: { path: mb }, statePath: st, boardPath: bd }, { root });
    assert.throws(() => prepareProject({ name: 'Second', mailboxPath: path.join(root, 'N.md'), statePath: st }, { root, allowExternal: true, existingDefs: [other] }), /share the same state file/);
    assert.throws(() => prepareProject({ name: 'Second', mailboxPath: mb }, { root, allowExternal: true, existingDefs: [other] }), /share the same mailbox/);
    assert.throws(() => prepareProject({ name: 'Second', mailboxPath: path.join(root, 'N.md'), boardPath: bd }, { root, allowExternal: true, existingDefs: [other] }), /board file/);
    assert.doesNotThrow(() => prepareProject({ name: 'Second', mailboxPath: path.join(root, 'N.md') }, { root, allowExternal: true, existingDefs: [other] }));
  });

  await test('Creating a project with an id that has leftover data is refused; auto ids skip it; explicit import still works', () => {
    const root = path.join(tmp, 'home2');
    fs.mkdirSync(path.join(root, 'data', 'projects', 'ghost'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'projects', 'ghost', 'board.json'), '{"tasks":[{"id":"old"}]}');
    assert.throws(() => prepareProject({ name: 'Ghost', id: 'ghost' }, { root }), /leftover data/);
    const auto = prepareProject({ name: 'Ghost' }, { root });
    assert.notStrictEqual(auto.id, 'ghost');
    const imp = prepareProject({ name: 'Ghost', id: 'ghost', mailboxPath: path.join(root, 'M.md'), boardPath: path.join(root, 'data', 'projects', 'ghost', 'board.json') }, { root, allowExternal: true });
    assert.strictEqual(imp.id, 'ghost');
  });

  await test('createProject refuses an imported board already used by a saved project', () => {
    const root = path.join(tmp, 'home3'); fs.mkdirSync(root, { recursive: true });
    const localPath = path.join(root, 'local.json');
    const bd = path.join(root, 'shared-board.json'); fs.writeFileSync(bd, '{}');
    createProject({ name: 'One', mailboxPath: path.join(root, 'one.md'), boardPath: bd }, { localPath, root, allowExternal: true });
    assert.throws(() => createProject({ name: 'Two', mailboxPath: path.join(root, 'two.md'), boardPath: bd }, { localPath, root, allowExternal: true }), /share the same board file/);
  });

  await test('StateStore prunes the oldest COMPLETED tasks beyond the cap and never active ones', () => {
    const store = new StateStore({ statePath: path.join(tmp, 'prune', 'state.json'), maxCompletedTasks: 3 });
    for (let i = 1; i <= 6; i++) {
      store.getOrCreateTask({ messageId: `M-${i}`, sender: 'a', recipientRaw: 'b' });
    }
    store.getOrCreateTask({ messageId: 'ACTIVE', sender: 'a', recipientRaw: 'b' });
    for (let i = 1; i <= 6; i++) {
      store.markCompleted(`M-${i}`, 'w');
      store.updateTask(`M-${i}`, (t) => { t.completedAt = new Date(2026, 0, i).toISOString(); });
    }
    const ids = Array.from(store.tasks.keys());
    assert.ok(ids.includes('ACTIVE'), 'pending task kept');
    const done = ids.filter(i => i.startsWith('M-'));
    assert.strictEqual(done.length, 3, `kept ${done.join(',')}`);
    assert.deepStrictEqual(done.sort(), ['M-4', 'M-5', 'M-6']);
  });

  await test('StateStore default cap is 2000', () => {
    const store = new StateStore({ statePath: path.join(tmp, 'prune2', 'state.json') });
    assert.strictEqual(store.maxCompletedTasks, 2000);
  });

  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* best effort */ }
  console.log(`\nAUDIT LEAKS SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
