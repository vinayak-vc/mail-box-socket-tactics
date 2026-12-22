/**
 * test_projects_suite.js
 * Multi-project support: config loading (legacy + multi), the "tel" heading format,
 * per-project isolation in the broker (HTTP + WebSocket), concurrent sessions of one
 * agent, and the MCP `project` argument.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const EventBroker = require('../src/broker/EventBroker');
const McpServer = require('../src/mcp/McpServer');
const { normalizeProjects } = require('../src/config/ProjectConfig');
const { parseMailboxMessages } = require('../src/protocol/MessageProtocol');

const { getFreePorts } = require('./free_port');
let WS_PORT = 0;
let HTTP_PORT = 0;
const TOKEN = 'test-only-token-not-a-secret';
const REPO_ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-projects-'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}: ${err.message}`);
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function request(method, pathname, body = null) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: HTTP_PORT, path: pathname, method,
      headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
    }, res => {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => {
        let parsed = d;
        try { parsed = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Opens an authenticated broker socket and records every message it receives */
function connectAgent(agentId, extra = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);
    const received = [];
    ws.on('open', () => ws.send(JSON.stringify({ type: 'AUTH_REQUEST', agentId, token: TOKEN, ...extra })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.type === 'AUTH_RESPONSE') {
        if (msg.success) resolve({ ws, received });
        else reject(new Error('auth failed'));
      }
    });
    ws.on('error', reject);
  });
}

// ─── Fixtures ──────────────────────────────────────────────────
const ALPHA_MB = path.join(TMP, 'alpha', 'TEAM_MAILBOX.md');
const BETA_MB = path.join(TMP, 'beta', 'TEAM_MAILBOX.md');
const TEL_MB = path.join(TMP, 'tel', 'MAILBOX.md');
for (const p of [ALPHA_MB, BETA_MB, TEL_MB]) fs.mkdirSync(path.dirname(p), { recursive: true });
fs.writeFileSync(ALPHA_MB, '# Alpha mailbox\n');
fs.writeFileSync(BETA_MB, '# Beta mailbox\n');
fs.writeFileSync(TEL_MB, [
  '# Tel_Mailbox', '',
  'Header format: `## [MSG-###] FROM -> TO | YYYY-MM-DD | STATUS`', '', '---', '',
  '## [MSG-001] C -> A | 2026-11-20 | OPEN',
  'Subject: kickoff', '', '### 0. Ground rules', '1. rule one', '',
  '## [MSG-002] A -> C | 2026-11-20 | BLOCKED',
  'Subject: toolchain missing', ''
].join('\n'));

const projectsConfig = {
  defaultProject: 'alpha',
  projects: {
    alpha: { name: 'Alpha', mailbox: { path: ALPHA_MB, mutexName: 'Global\\TestAlphaMailbox' }, statePath: path.join(TMP, 'alpha_state.json'), boardPath: path.join(TMP, 'alpha_board.json') },
    beta: { name: 'Beta', mailbox: { path: BETA_MB, mutexName: 'Global\\TestBetaMailbox' }, statePath: path.join(TMP, 'beta_state.json'), boardPath: path.join(TMP, 'beta_board.json') },
    tel: { name: 'Tel Project', mailbox: { path: TEL_MB, headerFormat: 'tel' }, statePath: path.join(TMP, 'tel_state.json'), boardPath: path.join(TMP, 'tel_board.json') }
  }
};

async function run() {
  [WS_PORT, HTTP_PORT] = await getFreePorts(2);
  console.log('===================================================================');
  console.log('   MAILSOCKETTACTICS MULTI-PROJECT TEST SUITE                      ');
  console.log('===================================================================\n');

  // ─── 1. Config loading ───────────────────────────────────────
  await test('Legacy single "mailbox" block loads as one default project with legacy data files', () => {
    const { defaultProject, projects } = normalizeProjects({ mailbox: { path: ALPHA_MB, mutexName: 'Global\\X' } }, { root: REPO_ROOT });
    assert.strictEqual(projects.length, 1);
    assert.strictEqual(defaultProject, 'default');
    assert.strictEqual(projects[0].mailboxPath, path.normalize(ALPHA_MB));
    assert.strictEqual(projects[0].mutexName, 'Global\\X');
    assert.strictEqual(projects[0].headerFormat, 'broker');
    assert.strictEqual(projects[0].statePath, path.join(REPO_ROOT, 'data', 'mailbox_state.json'));
    assert.strictEqual(projects[0].boardPath, path.join(REPO_ROOT, 'data', 'board.json'));
  });

  await test('Legacy fallbackPath is used when the primary mailbox is missing', () => {
    const { projects } = normalizeProjects({ mailbox: { path: path.join(TMP, 'nope.md'), fallbackPath: ALPHA_MB } });
    assert.strictEqual(projects[0].mailboxPath, path.normalize(ALPHA_MB));
    assert.strictEqual(projects[0].usingFallback, true);
  });

  await test('Multi-project config loads every project with its own state/board defaults', () => {
    const { defaultProject, projects } = normalizeProjects({
      defaultProject: 'two',
      projects: {
        one: { name: 'One', mailbox: { path: ALPHA_MB } },
        two: { mailboxPath: BETA_MB, mutexName: 'Global\\Two', headerFormat: 'tel' }
      }
    }, { root: REPO_ROOT });
    assert.strictEqual(defaultProject, 'two');
    assert.deepStrictEqual(projects.map(p => p.id), ['one', 'two']);
    assert.strictEqual(projects[0].name, 'One');
    assert.strictEqual(projects[1].name, 'two');
    assert.strictEqual(projects[1].headerFormat, 'tel');
    assert.strictEqual(projects[1].mutexName, 'Global\\Two');
    assert.strictEqual(projects[0].statePath, path.join(REPO_ROOT, 'data', 'projects', 'one', 'mailbox_state.json'));
    assert.strictEqual(projects[1].boardPath, path.join(REPO_ROOT, 'data', 'projects', 'two', 'board.json'));
  });

  await test('"projects" takes precedence over the legacy "mailbox" block; first project is default', () => {
    const { defaultProject, projects } = normalizeProjects({
      mailbox: { path: TEL_MB },
      projects: { only: { mailbox: { path: ALPHA_MB } } }
    });
    assert.strictEqual(projects.length, 1);
    assert.strictEqual(defaultProject, 'only');
  });

  await test('Invalid project configs are rejected with clear errors', () => {
    assert.throws(() => normalizeProjects({ projects: { 'Bad Id': { mailbox: { path: ALPHA_MB } } } }), /Invalid project id/);
    assert.throws(() => normalizeProjects({ projects: { a: { name: 'no path' } } }), /no mailbox path/);
    assert.throws(() => normalizeProjects({ defaultProject: 'zzz', projects: { a: { mailbox: { path: ALPHA_MB } } } }), /defaultProject 'zzz'/);
    assert.throws(() => normalizeProjects({ projects: { a: { mailbox: { path: ALPHA_MB, headerFormat: 'yaml' } } } }), /unknown headerFormat/);
    assert.deepStrictEqual(normalizeProjects({}).projects, []);
  });

  // ─── 2. Tel heading format ───────────────────────────────────
  await test('Tel heading format parses ids, parties, recipients, status and keeps ### sub-headings in the body', () => {
    const text = fs.readFileSync(TEL_MB, 'utf8');
    const msgs = parseMailboxMessages(text, { format: 'tel' });
    assert.strictEqual(msgs.length, 2);
    assert.strictEqual(msgs[0].id, 'MSG-001');
    assert.strictEqual(msgs[0].number, 1);
    assert.strictEqual(msgs[0].party, 'C');
    assert.strictEqual(msgs[0].sender, 'C');
    assert.strictEqual(msgs[0].recipientRaw, 'A');
    assert.strictEqual(msgs[0].timestamp, '2026-11-20');
    assert.strictEqual(msgs[0].status, 'OPEN');
    assert.ok(msgs[0].body.includes('### 0. Ground rules'));
    assert.strictEqual(msgs[1].status, 'BLOCKED');
    // The broker format must not pick up tel headings (and vice versa)
    assert.strictEqual(parseMailboxMessages(text).length, 0);
    assert.strictEqual(parseMailboxMessages('### [C-1] Claude -> Codex, 2026-11-20 10:00\nx', { format: 'tel' }).length, 0);
  });

  await test('Tel parser accepts date-only, date+time and ISO timestamps in the same mailbox', () => {
    const text = [
      '## [MSG-001] C -> A | 2026-11-20 | OPEN', 'old date-only',
      '## [MSG-002] A -> C | 2026-11-20 14:45 | ACK', 'new with time',
      '## [MSG-003] C -> X | 2026-11-20T14:45:12+05:30 | REVIEW', 'iso'
    ].join('\n');
    const msgs = parseMailboxMessages(text, { format: 'tel' });
    assert.deepStrictEqual(msgs.map(m => [m.id, m.timestamp, m.status]), [
      ['MSG-001', '2026-11-20', 'OPEN'],
      ['MSG-002', '2026-11-20 14:45', 'ACK'],
      ['MSG-003', '2026-11-20T14:45:12+05:30', 'REVIEW']
    ]);
  });

  if (process.platform === 'win32') {
    await test('MailboxPostSocket.ps1 -Format tel writes a local date AND time in the heading', () => {
      const { execFileSync } = require('child_process');
      const mb = path.join(TMP, 'post_tel', 'MAILBOX.md');
      fs.mkdirSync(path.dirname(mb), { recursive: true });
      fs.writeFileSync(mb, '# Tel\n\n## [MSG-001] C -> A | 2026-11-20 | OPEN\nold\n');
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'scripts', 'MailboxPostSocket.ps1'),
        '-As', 'C', '-To', 'Antigravity', '-Body', 'time test', '-Mailbox', mb,
        '-MutexName', 'Global\\MstTestTelMailbox', '-Format', 'tel', '-Project', 'tel',
        '-HttpPort', '9', '-AuthToken', TOKEN
      ], { encoding: 'utf8' });
      assert.ok(/POSTED MSG-002/.test(out), out);
      const msgs = parseMailboxMessages(fs.readFileSync(mb, 'utf8'), { format: 'tel' });
      assert.strictEqual(msgs.length, 2, 'old date-only header still parses next to the new one');
      assert.match(msgs[1].timestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, `got '${msgs[1].timestamp}'`);
      assert.strictEqual(msgs[1].recipientRaw, 'A');
      assert.strictEqual(msgs[1].status, 'OPEN');
    });

    // ─── Concurrency: many writers, one mutex, unique numbers ──────────────
    const { spawn } = require('child_process');
    const POST_SCRIPT = path.join(REPO_ROOT, 'scripts', 'MailboxPostSocket.ps1');
    // Runs the post script in its own powershell.exe process; resolves with { code, out }
    const postProcess = (args) => new Promise((resolve) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', POST_SCRIPT, ...args], { shell: false });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { out += d; });
      p.on('close', code => resolve({ code, out }));
    });
    const telIds = (file) => parseMailboxMessages(fs.readFileSync(file, 'utf8'), { format: 'tel' }).map(m => m.id);
    const assertUniqueContiguous = (ids, from, to) => {
      assert.strictEqual(new Set(ids).size, ids.length, `duplicate ids: ${ids.join(', ')}`);
      const expected = [];
      for (let n = from; n <= to; n++) expected.push(`MSG-${String(n).padStart(3, '0')}`);
      assert.deepStrictEqual(ids.slice().sort(), expected);
    };

    await test('Concurrency: 8 powershell processes posting at once get 8 unique, contiguous MSG numbers', async () => {
      const mb = path.join(TMP, 'race_tel', 'MAILBOX.md');
      fs.mkdirSync(path.dirname(mb), { recursive: true });
      fs.writeFileSync(mb, '# Tel\n\n## [MSG-001] H -> C | 2026-11-20 | OPEN\nkickoff\n');
      const parties = ['C', 'X', 'A', 'H', 'C', 'X', 'A', 'H'];
      const results = await Promise.all(parties.map((as, i) => postProcess([
        '-As', as, '-To', 'Claude', '-Body', `race ${i}`, '-Mailbox', mb,
        '-MutexName', 'Global\\MstTestRaceTel', '-Format', 'tel', '-Project', 'tel', '-Status', 'ACK',
        '-HttpPort', '9', '-AuthToken', TOKEN
      ])));
      for (const r of results) assert.strictEqual(r.code, 0, r.out);
      const posted = results.map(r => (r.out.match(/POSTED (MSG-\d+)/) || [])[1]);
      assertUniqueContiguous(posted, 2, 9);
      assertUniqueContiguous(telIds(mb), 1, 9);
    });

    await test('Concurrency: two MailboxDomainService instances (MCP / broker path) never reuse a number', async () => {
      const MailboxDomainService = require('../src/domain/MailboxDomainService');
      const mb = path.join(TMP, 'race_svc', 'MAILBOX.md');
      fs.mkdirSync(path.dirname(mb), { recursive: true });
      fs.writeFileSync(mb, '# Tel\n\n## [MSG-001] H -> C | 2026-11-20 | OPEN\nkickoff\n');
      const opts = { mailboxPath: mb, headerFormat: 'tel', mutexName: 'Global\\MstTestRaceSvc', projectId: 'tel', httpPort: 9 };
      const codexSide = new MailboxDomainService(opts);
      const agSide = new MailboxDomainService(opts);
      const jobs = [];
      for (let i = 0; i < 3; i++) {
        jobs.push(codexSide.postMessage({ as: 'X', to: 'Claude', body: `codex ${i}`, status: 'ACK' }));
        jobs.push(agSide.postMessage({ as: 'A', to: 'Claude', body: `ag ${i}`, status: 'ACK' }));
      }
      const results = await Promise.all(jobs);
      assertUniqueContiguous(results.map(r => r.messageId), 2, 7);
      assertUniqueContiguous(telIds(mb), 1, 7);
    });

    await test('A mutex abandoned by a crashed writer does not block or fail the next post', async () => {
      const mb = path.join(TMP, 'abandoned', 'MAILBOX.md');
      fs.mkdirSync(path.dirname(mb), { recursive: true });
      fs.writeFileSync(mb, '# Tel\n');
      const mutexName = 'Global\\MstTestAbandoned';
      // Takes the mutex and exits without releasing it, as a killed process would
      await new Promise((resolve) => {
        const p = spawn('powershell.exe', ['-NoProfile', '-Command',
          `$m = New-Object System.Threading.Mutex($false, '${mutexName}'); [void]$m.WaitOne(); exit 0`], { shell: false });
        p.on('close', resolve);
      });
      const r = await postProcess(['-As', 'C', '-To', 'Codex', '-Body', 'after crash', '-Mailbox', mb,
        '-MutexName', mutexName, '-Format', 'tel', '-HttpPort', '9', '-AuthToken', TOKEN]);
      assert.strictEqual(r.code, 0, r.out);
      assert.match(r.out, /POSTED MSG-001/);
    });
  }

  await test('Watcher reports a duplicate heading id once (hand-edited mailbox) and ignores old ones at start-up', async () => {
    const MailboxWatcher = require('../src/broker/MailboxWatcher');
    const mb = path.join(TMP, 'dup_tel', 'MAILBOX.md');
    fs.mkdirSync(path.dirname(mb), { recursive: true });
    fs.writeFileSync(mb, '# Tel\n\n## [MSG-001] C -> A | 2026-11-20 | OPEN\na\n\n## [MSG-001] A -> C | 2026-11-20 | REVIEW\nold dup\n');
    const w = new MailboxWatcher({ mailboxPath: mb, headerFormat: 'tel', projectId: 'tel' });
    const dups = [];
    w.on('duplicate_id', d => dups.push(d));
    await w.initBaseline();
    fs.appendFileSync(mb, '\n## [MSG-002] X -> C | 2026-11-20 23:38 | ACK\nx\n\n## [MSG-002] A -> C | 2026-11-20 23:38 | ACK\nhand-written\n');
    await w.checkNow();
    await w.checkNow();
    assert.strictEqual(dups.length, 1, JSON.stringify(dups));
    assert.strictEqual(dups[0].messageId, 'MSG-002');
    assert.strictEqual(dups[0].project, 'tel');
    assert.match(dups[0].headerLine, /A -> C/);
    assert.match(dups[0].firstHeaderLine, /X -> C/);
  });

  await test('Onboarding / adapter post command names the project mailbox and format (plain Node CLI)', () => {
    const PromptGenerator = require('../src/broker/PromptGenerator');
    const cmd = PromptGenerator.buildPostCommand({
      partyCode: 'A', mailboxPath: TEL_MB, mutexName: 'Global\\MusicalTambolaMailbox', headerFormat: 'tel', projectId: 'musical-tambola'
    });
    assert.ok(cmd.startsWith('node ') && cmd.includes('scripts') && cmd.includes('post.js'), cmd);
    assert.ok(cmd.includes(`--mailbox "${TEL_MB}"`), cmd);
    assert.ok(cmd.includes('--format tel') && cmd.includes('--project musical-tambola') && cmd.includes('--status'), cmd);
    assert.ok(!/powershell/i.test(cmd), cmd);
    const prompt = PromptGenerator.generate({ id: 'Antigravity', partyCode: 'A' }, {
      mailbox: { path: TEL_MB, mutexName: 'Global\\MusicalTambolaMailbox', headerFormat: 'tel', projectId: 'musical-tambola' }
    });
    assert.ok(prompt.includes('## [MSG-<Number>] A ->'), 'tel heading example');
    assert.ok(prompt.includes('project: "musical-tambola"'), 'send_message project hint');
    assert.ok(prompt.includes(cmd), 'exact command embedded');
  });

  // ─── 3. Broker isolation ─────────────────────────────────────
  const broker = new EventBroker({
    port: WS_PORT, httpPort: HTTP_PORT, authToken: TOKEN,
    heartbeatIntervalMs: 60000,
    registryPath: path.join(TMP, 'registry.json'),
    logFilePath: path.join(TMP, 'activity.jsonl'),
    usageStoragePath: path.join(TMP, 'usage.json'),
    ...projectsConfig
  });
  await broker.start();

  const sockets = [];
  try {
    await test('Broker creates one watcher + state store per project and exposes /api/projects', async () => {
      assert.strictEqual(broker.projects.size, 3);
      assert.strictEqual(broker.defaultProjectId, 'alpha');
      assert.notStrictEqual(broker.getProject('alpha').stateStore, broker.getProject('beta').stateStore);
      const res = await request('GET', '/api/projects');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.defaultProject, 'alpha');
      assert.deepStrictEqual(res.body.projects.map(p => p.id), ['alpha', 'beta', 'tel']);
      assert.ok(res.body.projects.every(p => p.exists && p.watcherRunning));
      assert.strictEqual(res.body.projects.find(p => p.id === 'tel').headerFormat, 'tel');
    });

    // Codex scoped to alpha, Antigravity unscoped (all projects)
    const codex = await connectAgent('Codex', { projects: ['alpha'], instanceId: 'codex-1' });
    const ag = await connectAgent('Antigravity', { instanceId: 'ag-1' });
    sockets.push(codex.ws, ag.ws);

    // Same message id "C-1" in two projects
    fs.appendFileSync(ALPHA_MB, '\n### [C-1] Claude -> Codex, 2026-11-20 10:00\nTASK: alpha work\n');
    fs.appendFileSync(BETA_MB, '\n### [C-1] Claude -> Codex, Antigravity, 2026-11-20 10:05\nTASK: beta work\n');
    fs.appendFileSync(TEL_MB, '\n## [MSG-003] C -> A | 2026-11-21 | OPEN\nSubject: tel work\n');
    const pub = await request('POST', '/publish', {});
    await sleep(200);

    await test('/publish without a project re-scans every project mailbox', () => {
      assert.strictEqual(pub.status, 200);
      assert.strictEqual(pub.body.newMessagesFound, 3);
    });

    await test('A message in project A never shows up in project B (mailbox API)', async () => {
      const a = await request('GET', '/api/mailbox?project=alpha');
      const b = await request('GET', '/api/mailbox?project=beta');
      const t = await request('GET', '/api/mailbox?project=tel');
      const def = await request('GET', '/api/mailbox');
      assert.strictEqual(a.body.project, 'alpha');
      assert.deepStrictEqual(a.body.messages.map(m => m.body), ['TASK: alpha work']);
      assert.deepStrictEqual(b.body.messages.map(m => m.body), ['TASK: beta work']);
      assert.deepStrictEqual(t.body.messages.map(m => m.id), ['MSG-001', 'MSG-002', 'MSG-003']);
      assert.ok(t.body.messages.every(m => m.project === 'tel'));
      assert.strictEqual(def.body.project, 'alpha', 'missing project param uses the default project');
    });

    await test('Task state is isolated per project even when message ids collide', async () => {
      const a = await request('GET', '/api/tasks?project=alpha');
      const b = await request('GET', '/api/tasks?project=beta');
      assert.deepStrictEqual(a.body.tasks.map(t => [t.messageId, t.project, t.recipient]), [['C-1', 'alpha', 'Codex']]);
      assert.deepStrictEqual(b.body.tasks.map(t => [t.messageId, t.project]), [['C-1', 'beta']]);
      const snap = await request('GET', '/api/snapshot?project=beta');
      assert.strictEqual(snap.body.project.id, 'beta');
      assert.strictEqual(snap.body.mailbox.path, path.normalize(BETA_MB));
      assert.strictEqual(snap.body.mailbox.mutexName, 'Global\\TestBetaMailbox');
      assert.strictEqual(snap.body.tasks.all.length, 1);
      assert.strictEqual(snap.body.projects.length, 3);
    });

    await test('Unknown project returns 404 with the list of known projects', async () => {
      const res = await request('GET', '/api/mailbox?project=does-not-exist');
      assert.strictEqual(res.status, 404);
      assert.deepStrictEqual(res.body.projects, ['alpha', 'beta', 'tel']);
      const cfg = await request('GET', '/api/config?project=does-not-exist');
      assert.strictEqual(cfg.status, 200, '/api/config must survive a stale project id');
    });

    await test('WS notifications are tagged with their project and respect a client project scope', () => {
      const codexNotes = codex.received.filter(m => m.type === 'MAILBOX_MESSAGE_NOTIFY');
      assert.deepStrictEqual(codexNotes.map(n => [n.project, n.messageId]), [['alpha', 'C-1']], 'Codex is scoped to alpha only');
      const agNotes = ag.received.filter(m => m.type === 'MAILBOX_MESSAGE_NOTIFY');
      assert.deepStrictEqual(agNotes.map(n => [n.project, n.messageId]).sort(), [['beta', 'C-1'], ['tel', 'MSG-003']]);
      assert.strictEqual(agNotes.find(n => n.project === 'tel').projectName, 'Tel Project');
    });

    await test('MESSAGE_ACK with a project completes only that project\'s task', async () => {
      ag.ws.send(JSON.stringify({ type: 'MESSAGE_ACK', project: 'beta', messageId: 'C-1', status: 'COMPLETED', workerId: 'ag-1' }));
      await sleep(150);
      assert.strictEqual(broker.getProject('beta').stateStore.getTask('C-1').status, 'COMPLETED');
      assert.strictEqual(broker.getProject('alpha').stateStore.getTask('C-1').status, 'PENDING');
      ag.ws.send(JSON.stringify({ type: 'MESSAGE_ACK', project: 'nope', messageId: 'C-1', status: 'COMPLETED' }));
      await sleep(100);
      const err = ag.received.find(m => m.type === 'ERROR' && /Unknown project/.test(m.error));
      assert.ok(err, 'unknown project ACK is rejected');
    });

    await test('Board data is per project', async () => {
      const created = await request('POST', '/api/board/tasks?project=tel', { title: 'Tel-only task' });
      assert.strictEqual(created.status, 201);
      const telBoard = await request('GET', '/api/board?project=tel');
      const alphaBoard = await request('GET', '/api/board');
      assert.deepStrictEqual(telBoard.body.tasks.map(t => t.title), ['Tel-only task']);
      assert.strictEqual(alphaBoard.body.tasks.length, 0);
    });

    await test('Activity log entries are tagged and filtered by project', async () => {
      const logs = await request('GET', '/api/logs?project=beta&type=MAILBOX_MESSAGE');
      assert.ok(logs.body.logs.length >= 1);
      assert.ok(logs.body.logs.every(e => e.project === 'beta' || e.project === null));
    });

    // ─── 4. Concurrent sessions of one agent (connect/disconnect loop fix) ───
    await test('Two sessions of the same agent stay connected (no mutual eviction loop)', async () => {
      const s1 = await connectAgent('Claude', { instanceId: 'claude-window-1' });
      const s2 = await connectAgent('Claude', { instanceId: 'claude-window-2' });
      sockets.push(s1.ws, s2.ws);
      await sleep(200);
      assert.strictEqual(s1.ws.readyState, WebSocket.OPEN, 'first session must not be kicked');
      assert.strictEqual(s2.ws.readyState, WebSocket.OPEN);
      s2.ws.close();
      await sleep(150);
      assert.notStrictEqual(broker.agentTelemetry.get('claude').status, 'offline', 'still online while one session remains');
      s1.ws.close();
      await sleep(150);
      assert.strictEqual(broker.agentTelemetry.get('claude').status, 'offline');
    });

    await test('A reconnect from the same client instance replaces its own stale socket', async () => {
      const old = await connectAgent('Claude', { instanceId: 'claude-same' });
      sockets.push(old.ws);
      const closed = new Promise(r => old.ws.on('close', r));
      const fresh = await connectAgent('Claude', { instanceId: 'claude-same' });
      sockets.push(fresh.ws);
      await Promise.race([closed, sleep(1000)]);
      assert.notStrictEqual(old.ws.readyState, WebSocket.OPEN);
      assert.strictEqual(fresh.ws.readyState, WebSocket.OPEN);
    });
  } finally {
    for (const ws of sockets) { try { ws.terminate(); } catch (_) {} }
    await broker.stop();
  }

  // ─── 5. MCP project argument ─────────────────────────────────
  const cfgPath = path.join(TMP, 'mcp_config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ broker: { authToken: TOKEN, port: 1 }, ...projectsConfig }, null, 2));
  const mcpOpts = {
    agentId: 'Claude',
    projectRoot: REPO_ROOT,
    configPath: cfgPath,
    registryPath: path.join(TMP, 'mcp_registry.json'),
    logFilePath: path.join(TMP, 'mcp_activity.jsonl')
  };
  const savedEnv = { MAILBOX_PATH: process.env.MAILBOX_PATH, MAILBOX_PROJECT: process.env.MAILBOX_PROJECT };
  delete process.env.MAILBOX_PATH;
  delete process.env.MAILBOX_PROJECT;

  try {
    const mcp = new McpServer(mcpOpts);
    const call = async (name, args = {}) => {
      const res = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      if (res.error) throw new Error(res.error.message);
      return JSON.parse(res.result.content[0].text);
    };

    await test('MCP: config defaultProject is the default; list_projects returns every project', async () => {
      assert.strictEqual(mcp.defaultProjectId, 'alpha');
      const r = await call('list_projects');
      assert.strictEqual(r.defaultProject, 'alpha');
      assert.deepStrictEqual(r.projects.map(p => [p.id, p.headerFormat]), [['alpha', 'broker'], ['beta', 'broker'], ['tel', 'tel']]);
    });

    await test('MCP: project-scoped tools declare an optional "project" argument', () => {
      const tools = mcp.getTools();
      for (const n of ['send_message', 'get_pending_messages', 'wait_for_message', 'get_team_status', 'claim_message', 'complete_task', 'get_board']) {
        const t = tools.find(x => x.name === n);
        assert.ok(t.inputSchema.properties.project, `${n} has project`);
        assert.ok(!(t.inputSchema.required || []).includes('project'), `${n} project is optional`);
      }
    });

    await test('MCP: get_pending_messages / get_message are isolated by project', async () => {
      const def = await call('get_pending_messages');
      assert.strictEqual(def.project, 'alpha');
      assert.deepStrictEqual(def.messages.map(m => m.id), [], 'alpha has nothing for Claude');
      const tel = await call('get_pending_messages', { project: 'tel' });
      assert.deepStrictEqual(tel.messages.map(m => m.id), ['MSG-002']);
      assert.ok(tel.messages.every(m => m.project === 'tel'));
      const msg = await call('get_message', { project: 'tel', messageId: 'MSG-002' });
      assert.strictEqual(msg.status, 'BLOCKED');
      await assert.rejects(() => call('get_message', { messageId: 'MSG-002' }), /not found in project 'alpha'/);
      const all = await call('get_pending_messages', { project: 'all' });
      assert.deepStrictEqual(all.messages.map(m => `${m.project}:${m.id}`), ['tel:MSG-002']);
    });

    await test('MCP: claim/complete write only the named project\'s state', async () => {
      const claimed = await call('claim_message', { project: 'tel', messageId: 'MSG-002' });
      assert.strictEqual(claimed.project, 'tel');
      assert.strictEqual(mcp._getProject('tel').stateStore.getTask('MSG-002').status, 'CLAIMED');
      assert.strictEqual(mcp._getProject('alpha').stateStore.getTask('MSG-002'), null);
      await call('complete_task', { project: 'tel', messageId: 'MSG-002', evidence: { summary: 'ok' } });
      const after = await call('get_pending_messages', { project: 'tel' });
      assert.strictEqual(after.total, 0);
      const status = await call('get_team_status', { project: 'tel' });
      assert.strictEqual(status.project, 'tel');
      assert.strictEqual(status.taskCounts.completed, 1);
    });

    await test('MCP: unknown project is rejected before any side effect', async () => {
      await assert.rejects(() => call('send_message', { project: 'ghost', to: 'Codex', body: 'x' }), /Unknown project 'ghost'/);
    });
    mcp.close();

    await test('MCP: MAILBOX_PROJECT selects the default project', () => {
      process.env.MAILBOX_PROJECT = 'tel';
      const m = new McpServer(mcpOpts);
      assert.strictEqual(m.defaultProjectId, 'tel');
      m.close();
      delete process.env.MAILBOX_PROJECT;
      process.env.MAILBOX_PROJECT = 'ghost';
      assert.throws(() => new McpServer(mcpOpts), /MAILBOX_PROJECT 'ghost' is not configured/);
      delete process.env.MAILBOX_PROJECT;
    });

    await test('MCP: MAILBOX_PATH matching a configured project selects it (legacy env still works)', () => {
      process.env.MAILBOX_PATH = BETA_MB.toUpperCase();
      const m = new McpServer(mcpOpts);
      assert.strictEqual(m.defaultProjectId, 'beta');
      assert.strictEqual(m.mailboxPath, path.normalize(BETA_MB));
      m.close();
      delete process.env.MAILBOX_PATH;
    });

    await test('MCP: an unconfigured MAILBOX_PATH becomes an ad-hoc default project', () => {
      const other = path.join(TMP, 'other', 'TEAM_MAILBOX.md');
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(other, '# other\n');
      const m = new McpServer({ ...mcpOpts, mailboxPath: other, statePath: path.join(TMP, 'adhoc_state.json') });
      assert.strictEqual(m.defaultProjectId, 'default');
      assert.strictEqual(m.mailboxPath, path.normalize(other));
      assert.ok(m.projectDefs.has('alpha'), 'configured projects stay addressable');
      m.close();
    });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  await test('BT-4: publishing one message with 2 sockets for the same agent logs exactly one NOTIFICATION_DISPATCHED', async () => {
    const bt4Dir = path.join(TMP, 'bt4');
    const bt4Mb = path.join(bt4Dir, 'MAILBOX.md');
    fs.mkdirSync(bt4Dir, { recursive: true });
    fs.writeFileSync(bt4Mb, '# BT-4\n');
    const [portWs10, portHttp10] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const broker = new EventBroker({
      port: portWs10,
      httpPort: portHttp10,
      authToken: TOKEN,
      projects: {
        bt4: {
          name: 'BT4',
          mailboxPath: bt4Mb,
          statePath: path.join(bt4Dir, 'state.json'),
          boardPath: path.join(bt4Dir, 'board.json'),
          headerFormat: 'tel'
        }
      },
      defaultProject: 'bt4'
    });
    await broker.start();

    const connectCodex = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${portWs10}`);
      const msgs = [];
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'AUTH_REQUEST', agentId: 'Codex', token: TOKEN }));
      });
      ws.on('message', (raw) => {
        const data = JSON.parse(raw.toString());
        if (data.type === 'AUTH_RESPONSE' && data.success) resolve({ ws, msgs });
        else if (data.type === 'MAILBOX_MESSAGE_NOTIFY') msgs.push(data);
        else if (data.type === 'REPLAY_RESPONSE' && Array.isArray(data.messages)) msgs.push(...data.messages);
      });
      ws.on('error', reject);
    });

    const s1 = await connectCodex();
    const s2 = await connectCodex();

    try {
      const msg = {
        id: 'MSG-401',
        messageId: 'MSG-401',
        sender: 'C',
        recipientRaw: 'X',
        project: 'bt4',
        timestamp: '2026-12-03 10:00'
      };
      broker.publishMessage(msg);
      // Simulate a second publish (e.g. /publish + watcher)
      broker.publishMessage(msg);
      await sleep(100);

      assert.strictEqual(s1.msgs.length, 1, `socket 1 expected 1 notification, got ${s1.msgs.length}`);
      assert.strictEqual(s2.msgs.length, 1, `socket 2 expected 1 notification, got ${s2.msgs.length}`);

      const dispatchLogs = broker.logger.getEvents({ type: 'NOTIFICATION_DISPATCHED', project: 'bt4' })
        .filter(e => e.messageId === 'MSG-401' && e.agentId === 'Codex');
      assert.strictEqual(dispatchLogs.length, 1, `expected 1 dispatch log, got ${dispatchLogs.length}`);
      assert.strictEqual(broker.metrics.notificationsSent, 1, 'notificationsSent should be 1');

      // Explicit redispatch delivers again and logs again
      broker.publishMessage(msg, null, { redispatch: true });
      await sleep(100);
      assert.strictEqual(s1.msgs.length, 2, `socket 1 expected 2 notifications after redispatch, got ${s1.msgs.length}`);
      assert.strictEqual(s2.msgs.length, 2, `socket 2 expected 2 notifications after redispatch, got ${s2.msgs.length}`);
      const redispatchLogs = broker.logger.getEvents({ type: 'NOTIFICATION_DISPATCHED', project: 'bt4' })
        .filter(e => e.messageId === 'MSG-401' && e.agentId === 'Codex');
      assert.strictEqual(redispatchLogs.length, 2, `expected 2 dispatch logs after redispatch, got ${redispatchLogs.length}`);

      // A socket connecting after first publish still receives the message via catch-up (REPLAY_REQUEST)
      fs.appendFileSync(bt4Mb, '\n## [MSG-401] C -> X | 2026-12-03 10:00 | OPEN\nTest body\n');
      const s3 = await connectCodex();
      try {
        s3.ws.send(JSON.stringify({ type: 'REPLAY_REQUEST', project: 'bt4' }));
        await sleep(150);
        assert.ok(s3.msgs.some(m => m.messageId === 'MSG-401'), 'late-connecting socket should receive MSG-401 via catch-up');
      } finally {
        s3.ws.close();
      }
    } finally {
      s1.ws.close();
      s2.ws.close();
      await broker.stop();
    }
  });

  await test('BT-1: unclaimed message becomes stalled after N minutes, is not flagged again, and clears on ACK', async () => {
    let fakeNow = 1700000000000;
    const bt1Dir = path.join(TMP, 'bt1');
    const bt1Mb = path.join(bt1Dir, 'MAILBOX.md');
    fs.mkdirSync(bt1Dir, { recursive: true });
    fs.writeFileSync(bt1Mb, '# BT-1\n');
    const [portWs11, portHttp11] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const broker = new EventBroker({
      port: portWs11,
      httpPort: portHttp11,
      authToken: TOKEN,
      now: () => fakeNow,
      stalledThresholdMinutes: 15,
      stalledCheckIntervalMs: 50,
      projects: {
        bt1: {
          name: 'BT1',
          mailboxPath: bt1Mb,
          statePath: path.join(bt1Dir, 'state.json'),
          boardPath: path.join(bt1Dir, 'board.json'),
          headerFormat: 'tel'
        }
      },
      defaultProject: 'bt1'
    });
    await broker.start();

    try {
      // Offline agent (no socket connected): message still records delivery and stalls after threshold
      broker.publishMessage({ id: 'MSG-402', messageId: 'MSG-402', sender: 'C', recipientRaw: 'X', project: 'bt1' });
      // Broadcast & owner messages should be ignored
      broker.publishMessage({ id: 'MSG-403', messageId: 'MSG-403', sender: 'C', recipientRaw: 'All', project: 'bt1' });
      broker.publishMessage({ id: 'MSG-404', messageId: 'MSG-404', sender: 'C', recipientRaw: 'Owner', project: 'bt1' });

      await sleep(80);
      const ctx = broker.getProject('bt1');
      assert.strictEqual(ctx.stateStore.getStalledTasks().length, 0, 'not stalled before 15m');

      // Advance clock; periodic timer fires automatically without calling checkStalledMessages()
      fakeNow += 16 * 60 * 1000;
      await sleep(100);
      assert.strictEqual(ctx.stateStore.getStalledTasks().length, 1, '1 stalled message for offline agent via periodic timer');
      assert.strictEqual(ctx.stateStore.getStalledTasks()[0].messageId, 'MSG-402');

      // Not flagged again on subsequent ticks
      await sleep(80);
      const stalledLogs = broker.logger.getEvents({ type: 'STALLED_MESSAGE', project: 'bt1' });
      assert.strictEqual(stalledLogs.length, 1, 'STALLED_MESSAGE logged once');

      // Clears when agent claims via StateStore.claimTask (MCP path)
      ctx.stateStore.claimTask('MSG-402', 'Codex-mcp-123');
      assert.strictEqual(ctx.stateStore.getStalledTasks().length, 0, 'stalledTasks clears after StateStore.claimTask');

      // Multi-recipient "A, X" records separate keys, and mailbox REVIEW reply via watcher clears stall
      fs.appendFileSync(bt1Mb, '\n## [MSG-405] C -> A, X | 2026-12-03 10:00 | OPEN\nPlease handle\n');
      await ctx.watcher.checkNow();
      fakeNow += 16 * 60 * 1000;
      await sleep(100);
      assert.strictEqual(ctx.stateStore.getStalledTasks().filter(s => s.messageId === 'MSG-405').length, 2, 'A and X both stalled');
      fs.appendFileSync(bt1Mb, '\n## [MSG-406] A -> C | 2026-12-03 10:16 | REVIEW\nRe: MSG-405 done\n');
      await ctx.watcher.checkNow();
      assert.strictEqual(ctx.stateStore.getStalledTasks().filter(s => s.messageId === 'MSG-405').length, 1, 'Antigravity cleared by watcher REVIEW reply');
    } finally {
      await broker.stop();
    }
  });

  await test('BT-3: searchMessages, getThread, and getUnreadSince with large mailbox & cross-process cursor', async () => {
    const StateStore = require('../src/broker/StateStore');
    const MailboxDomainService = require('../src/domain/MailboxDomainService');
    const bt3Dir = path.join(TMP, 'bt3');
    const bt3Mb = path.join(bt3Dir, 'MAILBOX.md');
    const bt3State = path.join(bt3Dir, 'state.json');
    fs.mkdirSync(bt3Dir, { recursive: true });

    // Generate a large mailbox (250 messages)
    const lines = ['# BT-3 Large Mailbox\n'];
    for (let i = 1; i <= 250; i++) {
      const id = `MSG-${String(i).padStart(3, '0')}`;
      const body = i === 120 ? 'Needle: special-bt3-keyword' : (i === 180 ? 'Re: MSG-120 follow-up reply' : `Routine body ${i}`);
      lines.push(`## [${id}] C -> A | 2026-12-03 10:00 | OPEN\n${body}\n`);
    }
    fs.writeFileSync(bt3Mb, lines.join('\n'));

    const store1 = new StateStore({ statePath: bt3State, projectId: 'bt3' });
    const store2 = new StateStore({ statePath: bt3State, projectId: 'bt3' });
    const svc1 = new MailboxDomainService(store1, { mailboxPath: bt3Mb, projectId: 'bt3', headerFormat: 'tel' });
    const svc2 = new MailboxDomainService(store2, { mailboxPath: bt3Mb, projectId: 'bt3', headerFormat: 'tel' });
    svc1.setMailboxPath(bt3Mb);
    svc2.setMailboxPath(bt3Mb);
    svc1.headerFormat = 'tel';
    svc2.headerFormat = 'tel';
    svc1.stateStore = store1;
    svc2.stateStore = store2;

    const found = await svc1.searchMessages({ query: 'special-bt3-keyword' });
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].id, 'MSG-120');

    const thread = await svc1.getThread('MSG-120');
    assert.strictEqual(thread.length, 2);
    assert.strictEqual(thread[0].id, 'MSG-120');
    assert.strictEqual(thread[1].id, 'MSG-180');

    // Unread without markRead does not advance cursor
    const u1 = await svc1.getUnreadSince('Antigravity', { markRead: false, limit: 100 });
    assert.strictEqual(u1.previousCursor, 0);
    assert.strictEqual(u1.cursor, 0);
    assert.strictEqual(u1.messages.length, 100);

    // Unread with markRead advances cursor and persists to store2
    const u2 = await svc1.getUnreadSince('Antigravity', { markRead: true, limit: 100 });
    assert.strictEqual(u2.cursor, 100);
    // Read positions live under "pos:<agent>" since Phase 3 (file positions, one unit for every reader)
    assert.strictEqual(store2.getReadCursor('pos:antigravity'), 100, 'second process sees updated cursor');

    const u3 = await svc2.getUnreadSince('Antigravity', { markRead: false, limit: 200 });
    assert.strictEqual(u3.totalUnread, 150);
    assert.strictEqual(u3.messages[0].number, 101);

    // McpServer.handleRequest (tools/call) + broker format cursor + Re: MSG-1 vs MSG-10
    const bt3BrokerDir = path.join(TMP, 'bt3-broker');
    const bt3BrokerMb = path.join(bt3BrokerDir, 'MAILBOX.md');
    fs.mkdirSync(bt3BrokerDir, { recursive: true });
    fs.writeFileSync(bt3BrokerMb, [
      '### [C-12] Claude -> Antigravity, 2026-12-03',
      'First',
      '### [X-3] Codex -> Antigravity, 2026-12-03',
      'Second',
      '### [C-13] Claude -> Antigravity, 2026-12-03',
      'Third'
    ].join('\n') + '\n');

    const bt3LocalCfg = path.join(bt3BrokerDir, 'local.json');
    fs.writeFileSync(bt3LocalCfg, JSON.stringify({
      defaultProject: 'b',
      projects: {
        b: { name: 'B', mailbox: { path: bt3BrokerMb, headerFormat: 'broker' }, statePath: path.join(bt3BrokerDir, 'state.json') },
        t: { name: 'T', mailbox: { path: bt3Mb, headerFormat: 'tel' }, statePath: bt3State }
      }
    }));

    const mcp = new McpServer({
      agentId: 'Antigravity',
      authToken: TOKEN,
      configPath: bt3LocalCfg,
      registryPath: path.join(bt3BrokerDir, 'mcp_registry.json'),
      logFilePath: path.join(bt3BrokerDir, 'mcp_activity.jsonl')
    });
    try {
      const r1 = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_unread_since', arguments: { project: 'b', markRead: true } } });
      assert.ok(r1.result, `r1 error: ${JSON.stringify(r1)}`);
      const d1 = JSON.parse(r1.result.content[0].text);
      assert.strictEqual(d1.messages.length, 3, 'broker format: all 3 unread');

      fs.appendFileSync(bt3BrokerMb, '### [X-4] Codex -> Antigravity, 2026-12-03\nFourth\n');
      const r2 = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_unread_since', arguments: { project: 'b', markRead: false } } });
      const d2 = JSON.parse(r2.result.content[0].text);
      assert.strictEqual(d2.messages.length, 1, 'broker format: X-4 after C-13 is still visible');
      assert.strictEqual(d2.messages[0].id, 'X-4');

      const r3 = await mcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_messages', arguments: { project: 't', from: 'Claude', query: 'special-bt3-keyword' } } });
      const d3 = JSON.parse(r3.result.content[0].text);
      assert.strictEqual(d3.messages.length, 1, 'search_messages from: Claude matches tel party C');
    } finally {
      mcp.close();
    }
  });

  await test('BT-5: NeedsYouService identifies multi-recipient owner, unrelated owner note, resolved BLOCKED, and /api/needs-you', async () => {
    const { getNeedsYouItems } = require('../src/domain/NeedsYouService');
    const messages = [
      { id: 'MSG-1', sender: 'C', recipientRaw: 'Owner', status: 'OPEN', body: '**Please** approve `plan`' },
      { id: 'MSG-2', sender: 'X', recipientRaw: 'All', status: 'OPEN', body: 'DECISION NEEDED: pick A or B' },
      { id: 'MSG-3', sender: 'A', recipientRaw: 'C', status: 'BLOCKED', body: 'Blocked on API key' },
      { id: 'MSG-4', sender: 'C', recipientRaw: 'Owner', status: 'OPEN', body: 'Already answered' },
      { id: 'MSG-5', sender: 'H', recipientRaw: 'A', status: 'OPEN', body: 'Unrelated note to Antigravity' },
      { id: 'MSG-6', sender: 'H', recipientRaw: 'C', status: 'OPEN', body: 'Re: MSG-4 Approved' },
      { id: 'MSG-7', sender: 'C', recipientRaw: 'Claude, Owner', status: 'OPEN', body: 'Multi-recipient owner' },
      { id: 'MSG-8', sender: 'X', recipientRaw: 'C, H', status: 'OPEN', body: 'Multi-recipient H' },
      { id: 'MSG-9', sender: 'A', recipientRaw: 'C', status: 'BLOCKED', body: 'Blocked but resolved' },
      { id: 'MSG-10', sender: 'C', recipientRaw: 'A', status: 'OPEN', body: 'Re: MSG-9 Unblocked now' }
    ];
    const boardTasks = [
      { id: 'BT-99', title: 'Blocked task', column: 'blocked', labels: [], assignee: 'Antigravity' },
      { id: 'BT-100', title: 'Normal task', column: 'in-progress', labels: [] }
    ];
    const stalledMessages = [
      { messageId: 'MSG-11', agentId: 'Codex', sender: 'C', stalledAt: 1700000000000 }
    ];
    const items = getNeedsYouItems({ messages, boardTasks, stalledMessages });
    const ids = items.map(i => i.id);
    assert.ok(ids.includes('MSG-1'), 'owner message without reply (unrelated note to A must not clear)');
    assert.ok(ids.includes('MSG-2'), 'DECISION NEEDED');
    assert.ok(ids.includes('MSG-3'), 'unanswered BLOCKED message');
    assert.strictEqual(items.find(i => i.id === 'MSG-3').audience, 'between_agents');
    assert.ok(!ids.includes('MSG-4'), 'replied owner message excluded');
    assert.ok(ids.includes('MSG-7'), 'multi-recipient Claude, Owner');
    assert.ok(ids.includes('MSG-8'), 'multi-recipient C, H');
    assert.ok(!ids.includes('MSG-9'), 'resolved BLOCKED message excluded');
    assert.ok(ids.includes('BT-99'), 'blocked board card');
    assert.ok(!ids.includes('BT-100'), 'normal board card excluded');
    assert.ok(ids.includes('MSG-11'), 'stalled message');
    assert.strictEqual(items.find(i => i.id === 'MSG-1').preview, 'Please approve plan', 'markdown stripped');

    // HTTP endpoint test: 401 without token, 200 with token, project-scoped
    const bt5Dir = path.join(TMP, 'bt5');
    const bt5Mb = path.join(bt5Dir, 'MAILBOX.md');
    fs.mkdirSync(bt5Dir, { recursive: true });
    fs.writeFileSync(bt5Mb, '## [MSG-001] C -> H | 2026-12-03 10:00 | OPEN\nNeed approval\n');
    const [portWs12, portHttp12] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const broker = new EventBroker({
      port: portWs12,
      httpPort: portHttp12,
      authToken: TOKEN,
      projects: {
        bt5: { name: 'BT5', mailboxPath: bt5Mb, statePath: path.join(bt5Dir, 'state.json'), boardPath: path.join(bt5Dir, 'board.json'), headerFormat: 'tel' }
      },
      defaultProject: 'bt5'
    });
    await broker.start();
    try {
      const unauth = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${portHttp12}/api/needs-you?project=bt5`, (res) => {
          resolve(res.statusCode);
        }).on('error', reject);
      });
      assert.strictEqual(unauth, 401, 'unauthenticated /api/needs-you returns 401');

      const authRes = await new Promise((resolve, reject) => {
        http.get({
          hostname: '127.0.0.1',
          port: portHttp12,
          path: '/api/needs-you?project=bt5',
          headers: { Authorization: `Bearer ${TOKEN}` }
        }, (res) => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
        }).on('error', reject);
      });
      assert.strictEqual(authRes.status, 200);
      assert.strictEqual(authRes.body.project, 'bt5');
      assert.strictEqual(authRes.body.count, 1);
      assert.strictEqual(authRes.body.items[0].id, 'MSG-001');
    } finally {
      await broker.stop();
    }
  });

  await test('BT-6: extractReferences and parseMailboxMessages link Re: MSG-n/X-n and BT-n in both formats', () => {
    const { extractReferences } = require('../src/protocol/MessageProtocol');
    const telMsgs = parseMailboxMessages(
      '## [MSG-010] C -> A | 2026-12-03 10:00 | REVIEW\nRe: MSG-004 and bt-22 ready.\n',
      { format: 'tel' }
    );
    assert.deepStrictEqual(telMsgs[0].references.replyToIds, ['MSG-004']);
    assert.deepStrictEqual(telMsgs[0].references.cardIds, ['BT-22']);

    const brokerMsgs = parseMailboxMessages(
      '### [X-5] Codex -> Claude, 2026-12-03\nRe: X-1 for BT-6\n',
      { format: 'broker' }
    );
    assert.deepStrictEqual(brokerMsgs[0].references.replyToIds, ['X-1']);
    assert.deepStrictEqual(brokerMsgs[0].references.cardIds, ['BT-6']);

    const refs = extractReferences('Re: MSG-1 Re: msg-1 BT-2 bt-2');
    assert.deepStrictEqual(refs.replyToIds, ['MSG-1']);
    assert.deepStrictEqual(refs.cardIds, ['BT-2']);

    // False-positive cases & zero-padded numeric comparison
    const { isReplyTo } = require('../src/protocol/MessageProtocol');
    assert.deepStrictEqual(extractReferences('Subject: Re: UTF-8 handling').replyToIds, []);
    assert.deepStrictEqual(extractReferences('Re: SHA-256 of the file').replyToIds, []);
    const btRef = extractReferences('Re: BT-22 card');
    assert.deepStrictEqual(btRef.replyToIds, []);
    assert.deepStrictEqual(btRef.cardIds, ['BT-22']);
    assert.strictEqual(isReplyTo({ body: 'Re: MSG-12 done' }, 'MSG-012'), true, 'MSG-12 matches MSG-012');
    assert.strictEqual(isReplyTo({ body: 'Re: MSG-1 done' }, 'MSG-10'), false, 'MSG-1 does not match MSG-10');
  });

  await test('BT-7: LoopDetector pauses after N consecutive messages without status change and resumes cleanly', async () => {
    const LoopDetector = require('../src/domain/LoopDetector');
    const ld = new LoopDetector({ threshold: 4, windowMs: 60000 });
    const t0 = 1700000000000;

    // Normal back-and-forth with REVIEW resets counter
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(ld.recordAndCheck({ project: 'p1', sender: 'C', recipient: 'A', status: 'OPEN', timestampMs: t0 + i * 1000 }).loopDetected, false);
    }
    assert.strictEqual(ld.recordAndCheck({ project: 'p1', sender: 'A', recipient: 'C', status: 'REVIEW', timestampMs: t0 + 4000 }).loopDetected, false);
    assert.strictEqual(ld.isPaused('p1', 'C', 'A'), false);

    // 4 consecutive OPEN messages trigger loop protection
    for (let i = 0; i < 3; i++) {
      ld.recordAndCheck({ project: 'p1', sender: 'C', recipient: 'A', status: 'OPEN', timestampMs: t0 + 10000 + i * 1000 });
    }
    const res = ld.recordAndCheck({ project: 'p1', sender: 'A', recipient: 'C', status: 'OPEN', timestampMs: t0 + 13000 });
    assert.strictEqual(res.loopDetected, true);
    assert.strictEqual(ld.isPaused('p1', 'C', 'A'), true);
    assert.strictEqual(ld.isPaused('p1', 'Claude', 'Antigravity'), true);

    assert.strictEqual(ld.resume('p1', 'Claude', 'Antigravity'), true);
    assert.strictEqual(ld.isPaused('p1', 'C', 'A'), false);

    // End-to-end through EventBroker.publishMessage + /api/loops/resume
    const bt7Dir = path.join(TMP, 'bt7');
    const bt7Mb = path.join(bt7Dir, 'MAILBOX.md');
    fs.mkdirSync(bt7Dir, { recursive: true });
    fs.writeFileSync(bt7Mb, '# BT-7\n');
    const [portWs13, portHttp13] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const broker = new EventBroker({
      port: portWs13,
      httpPort: portHttp13,
      authToken: TOKEN,
      loopThreshold: 3,
      loopWindowMs: 60000,
      projects: {
        bt7: { name: 'BT7', mailboxPath: bt7Mb, statePath: path.join(bt7Dir, 'state.json'), boardPath: path.join(bt7Dir, 'board.json'), headerFormat: 'tel' }
      },
      defaultProject: 'bt7'
    });
    await broker.start();
    try {
      broker.publishMessage({ id: 'MSG-701', sender: 'C', recipientRaw: 'A', status: 'OPEN', project: 'bt7' });
      broker.publishMessage({ id: 'MSG-702', sender: 'A', recipientRaw: 'C', status: 'OPEN', project: 'bt7' });
      broker.publishMessage({ id: 'MSG-703', sender: 'C', recipientRaw: 'A', status: 'OPEN', project: 'bt7' });
      const logs = broker.logger.getEvents({ type: 'LOOP_SUSPECTED', project: 'bt7' });
      assert.strictEqual(logs.length, 1, 'LOOP_SUSPECTED logged');
      assert.strictEqual(broker.loopDetector.isPaused('bt7', 'C', 'A'), true, 'pair is paused');

      // Send 2 messages while paused -> held, not dispatched
      broker.publishMessage({ id: 'MSG-704', sender: 'C', recipientRaw: 'A', status: 'OPEN', project: 'bt7' });
      broker.publishMessage({ id: 'MSG-705', sender: 'C', recipientRaw: 'A', status: 'OPEN', project: 'bt7' });
      const nyRes7 = await fetch(`http://127.0.0.1:${portHttp13}/api/needs-you?project=bt7`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const ny7 = await nyRes7.json();
      const loopItem = ny7.items.find(i => i.kind === 'loop_suspected');
      assert.ok(loopItem, 'needs-you items should include loop_suspected');
      assert.strictEqual(loopItem.heldCount, 2, 'heldCount should be 2');

      // Resume via POST /api/loops/resume using full names (replays 2 held messages)
      const resumeRes = await fetch(`http://127.0.0.1:${portHttp13}/api/loops/resume`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'bt7', agentA: 'Claude', agentB: 'Antigravity' })
      });
      const resumeBody = await resumeRes.json();
      assert.strictEqual(resumeRes.status, 200);
      assert.strictEqual(resumeBody.replayed, 2);
      assert.strictEqual(broker.loopDetector.isPaused('bt7', 'C', 'A'), false, 'pair resumed');

      // Second resume returns 404
      const resume2 = await fetch(`http://127.0.0.1:${portHttp13}/api/loops/resume`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'bt7', agentA: 'Claude', agentB: 'Antigravity' })
      });
      assert.strictEqual(resume2.status, 404);
    } finally {
      await broker.stop();
    }
  });

  await test('BT-35: loop protection ignores GIS-style OPEN reports with card moves, still pauses a real loop, tells the owner once, and expires', async () => {
    const dir = path.join(TMP, 'bt35');
    const mb = path.join(dir, 'MAILBOX.md');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(mb, '# BT-35\n');
    const [wsPort, httpPort] = await getFreePorts(2);
    const clock = { offset: 0 };
    const broker = new EventBroker({
      port: wsPort, httpPort, authToken: TOKEN,
      loopThreshold: 6, loopWindowMs: 60 * 60 * 1000,
      now: () => Date.now() + clock.offset,
      projects: { bt35: { name: 'BT35', mailboxPath: mb, statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json'), headerFormat: 'tel' } },
      defaultProject: 'bt35'
    });
    await broker.start();
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    try {
      const ctx = broker.getProject('bt35');
      const board = ctx.services.boardService;
      const card = board.createTask({ title: 'work', assignee: 'Antigravity', createdBy: 'Claude', column: 'todo' });
      const cols = ['in-progress', 'review', 'todo', 'in-progress', 'review', 'todo', 'in-progress', 'review', 'todo', 'in-progress'];

      // 1. GIS-style: ten OPEN messages between C and A, a card moves between every two of them. No pause.
      for (let i = 0; i < 10; i++) {
        broker.publishMessage({ id: `MSG-${3500 + i}`, sender: i % 2 ? 'A' : 'C', recipientRaw: i % 2 ? 'C' : 'A', status: 'OPEN', project: 'bt35' });
        await sleep(5);
        board.moveTask(card.id, cols[i], 'Antigravity');
        await sleep(5);
      }
      assert.strictEqual(broker.loopDetector.isPaused('bt35', 'C', 'A'), false, 'card moves are progress: no pause');
      assert.strictEqual(broker.logger.getEvents({ type: 'LOOP_SUSPECTED', project: 'bt35' }).length, 0);

      // 2. A real loop: 6 OPEN messages in a row with the board untouched. Paused, owner told exactly once.
      for (let i = 0; i < 6; i++) {
        broker.publishMessage({ id: `MSG-${3600 + i}`, sender: i % 2 ? 'A' : 'C', recipientRaw: i % 2 ? 'C' : 'A', status: 'OPEN', project: 'bt35' });
      }
      assert.strictEqual(broker.loopDetector.isPaused('bt35', 'C', 'A'), true, 'real loop pauses');
      broker.publishMessage({ id: 'MSG-3610', sender: 'C', recipientRaw: 'A', status: 'OPEN', project: 'bt35' });
      broker.publishMessage({ id: 'MSG-3611', sender: 'A', recipientRaw: 'C', status: 'OPEN', project: 'bt35' });
      await sleep(400);
      const mailText = fs.readFileSync(mb, 'utf8');
      const notes = (mailText.match(/MailSocket loop protection/g) || []).length;
      assert.strictEqual(notes, 1, `exactly one owner note per pause (found ${notes})`);
      assert.ok(/-> H/.test(mailText), 'the note is addressed to the owner (H)');

      // 3. Nobody resumes: 16 minutes later the pause ends by itself and the held messages are delivered
      clock.offset = 16 * 60 * 1000;
      broker.checkStalledMessages();
      assert.strictEqual(broker.loopDetector.isPaused('bt35', 'C', 'A'), false, 'pause expired');
      assert.strictEqual(broker.logger.getEvents({ type: 'LOOP_PAUSE_EXPIRED', project: 'bt35' }).length, 1);
    } finally {
      await broker.stop();
    }
  });

  await test('BT-9: MailboxIntegrity allows append and detects edit and delete once', async () => {
    const { computeMessageChecksum, detectIntegrityViolations } = require('../src/domain/MailboxIntegrity');
    const m1 = { id: 'MSG-1', headerLine: '## [MSG-1] C -> A | 2026-12-03 10:00 | OPEN', body: 'Hello' };
    const m2 = { id: 'MSG-2', headerLine: '## [MSG-2] A -> C | 2026-12-03 10:01 | OPEN', body: 'World' };
    const baseline = new Map([
      ['MSG-1', computeMessageChecksum(m1)],
      ['MSG-2', computeMessageChecksum(m2)]
    ]);

    // Append is fine
    const m3 = { id: 'MSG-3', headerLine: '## [MSG-3] C -> A | 2026-12-03 10:02 | OPEN', body: 'New' };
    const vAppend = detectIntegrityViolations(baseline, [m1, m2, m3]);
    assert.strictEqual(vAppend.edited.length, 0);
    assert.strictEqual(vAppend.removed.length, 0);
    assert.strictEqual(vAppend.appended.length, 1);

    // Edit m1 and delete m2
    const m1Edited = { ...m1, body: 'Tampered' };
    const vTamper = detectIntegrityViolations(baseline, [m1Edited, m3]);
    assert.strictEqual(vTamper.edited.length, 1);
    assert.strictEqual(vTamper.edited[0].messageId, 'MSG-1');
    assert.strictEqual(vTamper.removed.length, 1);
    assert.strictEqual(vTamper.removed[0].messageId, 'MSG-2');

    // End-to-end through EventBroker + MailboxWatcher + /api/needs-you + /api/integrity/accept
    const bt9Dir = path.join(TMP, 'bt9');
    const bt9Mb = path.join(bt9Dir, 'MAILBOX.md');
    fs.mkdirSync(bt9Dir, { recursive: true });
    fs.writeFileSync(bt9Mb, '## [MSG-1] C -> A | 2026-12-03 10:00 | OPEN\nHello\n\n## [MSG-2] A -> C | 2026-12-03 10:01 | OPEN\nWorld\n', 'utf8');
    const [bt9Ws, bt9Http] = await getFreePorts(2);
    const bt9Broker = new EventBroker({
      port: bt9Ws,
      httpPort: bt9Http,
      authToken: 'bt9-secret',
      projects: { bt9: { name: 'BT9', headerFormat: 'tel', mailboxPath: bt9Mb, statePath: path.join(bt9Dir, 'state.json'), boardPath: path.join(bt9Dir, 'board.json') } },
      activityLogPath: path.join(bt9Dir, 'activity.log')
    });
    await bt9Broker.start();
    try {
      const ctx9 = bt9Broker.getProject('bt9');
      // First scan establishes silent baseline
      await ctx9.watcher.checkNow();
      let nyRes = await fetch(`http://127.0.0.1:${bt9Broker.httpPort}/api/needs-you?project=bt9`, { headers: { Authorization: 'Bearer bt9-secret' } });
      let ny = await nyRes.json();
      assert.strictEqual(ny.items.filter(i => i.kind === 'mailbox_edited' || i.kind === 'mailbox_removed').length, 0);

      // Edit MSG-1 and remove MSG-2
      fs.writeFileSync(bt9Mb, '## [MSG-1] C -> A | 2026-12-03 10:00 | OPEN\nTampered\n', 'utf8');
      await ctx9.watcher.checkNow();
      await ctx9.watcher.checkNow(); // second scan should not duplicate alerts
      // Append MSG-3 after edit: still only one MESSAGE_EDITED log entry
      fs.appendFileSync(bt9Mb, '\n## [MSG-3] C -> A | 2026-12-03 10:05 | OPEN\nAppended\n', 'utf8');
      await ctx9.watcher.checkNow();
      const editedLogs = (bt9Broker.logger.events || []).filter(e => e.type === 'MESSAGE_EDITED');
      assert.strictEqual(editedLogs.length, 1, 'edit then append must still produce only one MESSAGE_EDITED log entry');
      nyRes = await fetch(`http://127.0.0.1:${bt9Broker.httpPort}/api/needs-you?project=bt9`, { headers: { Authorization: 'Bearer bt9-secret' } });
      ny = await nyRes.json();
      const alerts = ny.items.filter(i => i.kind === 'mailbox_edited' || i.kind === 'mailbox_removed');
      assert.strictEqual(alerts.length, 2);
      assert.ok(Array.isArray(alerts[0].ids) && alerts[0].ids.length === 1);

      // Accept changes re-baselines and clears alerts
      const accRes = await fetch(`http://127.0.0.1:${bt9Broker.httpPort}/api/integrity/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bt9-secret' },
        body: JSON.stringify({ project: 'bt9' })
      });
      const accBody = await accRes.json();
      assert.strictEqual(accRes.status, 200);
      assert.strictEqual(accBody.accepted, true);
      nyRes = await fetch(`http://127.0.0.1:${bt9Broker.httpPort}/api/needs-you?project=bt9`, { headers: { Authorization: 'Bearer bt9-secret' } });
      ny = await nyRes.json();
      assert.strictEqual(ny.items.filter(i => i.kind === 'mailbox_edited' || i.kind === 'mailbox_removed').length, 0);
    } finally {
      await bt9Broker.stop();
    }
  });

  await test('BT-10: BackupManager snapshots, rotates, refuses restore without confirm, and round-trips', async () => {
    const { backupProject, listBackups, restoreProject } = require('../src/ops/BackupManager');
    const bt10Root = path.join(TMP, 'bt10');
    const mb = path.join(bt10Root, 'outside', 'MAILBOX.md');
    const board = path.join(bt10Root, 'data', 'board.json');
    const state = path.join(bt10Root, 'data', 'state.json');
    fs.mkdirSync(path.dirname(mb), { recursive: true });
    fs.mkdirSync(path.dirname(board), { recursive: true });
    fs.writeFileSync(mb, 'original-mailbox');
    fs.writeFileSync(board, '{"tasks":[]}');
    fs.writeFileSync(state, '{"tasks":{}}');

    const def = { id: 'bt10', mailboxPath: mb, boardPath: board, statePath: state };
    backupProject(def, { rootDir: bt10Root, keep: 2, timestamp: '2026-12-01T00-00-00-000Z' });
    backupProject(def, { rootDir: bt10Root, keep: 2, timestamp: '2026-12-02T00-00-00-000Z' });
    backupProject(def, { rootDir: bt10Root, keep: 2, timestamp: '2026-12-03T00-00-00-000Z' });

    const snaps = listBackups('bt10', { rootDir: bt10Root });
    assert.deepStrictEqual(snaps, ['2026-12-03T00-00-00-000Z', '2026-12-02T00-00-00-000Z'], 'rotation keeps last 2');

    // List when --at omitted
    const listed = restoreProject(def, { rootDir: bt10Root });
    assert.strictEqual(listed.listed, true);
    assert.strictEqual(listed.snapshots.length, 2);

    // Refuse without confirm
    assert.throws(() => restoreProject(def, { rootDir: bt10Root, at: snaps[0], confirm: false }), /--confirm/);

    // Reject path traversal in --at
    assert.throws(() => restoreProject(def, { rootDir: bt10Root, at: '../other', confirm: true }), /Invalid backup timestamp/);

    // Modify mailbox and restore oldest snapshot
    fs.writeFileSync(mb, 'corrupted-mailbox');
    const restored = restoreProject(def, { rootDir: bt10Root, at: snaps[1], confirm: true });
    assert.strictEqual(restored.restored, true);

    // Restore with zero files throws an error
    const emptyTs = '2026-12-04T00-00-00-000Z';
    fs.mkdirSync(path.join(bt10Root, 'data', 'backups', 'bt10', emptyTs), { recursive: true });
    assert.throws(() => restoreProject(def, { rootDir: bt10Root, at: emptyTs, confirm: true }), /No files were restored/);

    // Scheduled backup timer in EventBroker logs BACKUP_CREATED
    const bt10BrokerRoot = path.join(bt10Root, 'broker');
    fs.mkdirSync(bt10BrokerRoot, { recursive: true });
    const [bt10Ws, bt10Http] = await getFreePorts(2);
    const bt10Broker = new EventBroker({
      port: bt10Ws,
      httpPort: bt10Http,
      authToken: 'bt10-secret',
      rootDir: bt10BrokerRoot,
      backupIntervalMs: 30,
      projects: { bt10b: { name: 'BT10B', mailboxPath: mb, statePath: state, boardPath: board } },
      activityLogPath: path.join(bt10BrokerRoot, 'activity.log')
    });
    await bt10Broker.start();
    try {
      await new Promise(r => setTimeout(r, 80));
      const backupEvents = (bt10Broker.logger.events || []).filter(e => e.type === 'BACKUP_CREATED');
      assert.ok(backupEvents.length >= 1, 'scheduled backup timer should log BACKUP_CREATED');
      assert.ok(listBackups('bt10b', { rootDir: bt10BrokerRoot }).length >= 1, 'scheduled backup should create snapshot');
    } finally {
      await bt10Broker.stop();
    }
    assert.strictEqual(fs.readFileSync(mb, 'utf8'), 'original-mailbox');
  });

  await test('BT-11: ProgressDomainService derives from board when TASKS.md is missing', () => {
    const ProgressDomainService = require('../src/domain/ProgressDomainService');
    const BoardDomainService = require('../src/domain/BoardDomainService');
    const bt11Dir = path.join(TMP, 'bt11');
    fs.mkdirSync(bt11Dir, { recursive: true });

    const boardSvc = new BoardDomainService({ storagePath: path.join(bt11Dir, 'board.json') });
    boardSvc.createTask({ title: 'T1', column: 'done', labels: ['core'] });
    boardSvc.createTask({ title: 'T2', column: 'in-progress', labels: ['core'] });
    boardSvc.createTask({ title: 'T3', column: 'backlog', labels: ['ui'] });

    const prog = new ProgressDomainService({ docsDir: bt11Dir, boardService: boardSvc });
    const pBoard = prog.getProgress();
    assert.strictEqual(pBoard.docsAvailable, true, 'no warning banner for board-only project');
    assert.strictEqual(pBoard.source, 'board');
    assert.strictEqual(pBoard.totalTasks, 3);
    assert.strictEqual(pBoard.counts.done, 1);
    assert.strictEqual(pBoard.counts.doing, 1);
    assert.strictEqual(pBoard.counts.todo, 1);
    assert.strictEqual(pBoard.areas.length, 2);

    // When TASKS.md exists, keep TASKS.md path
    fs.writeFileSync(path.join(bt11Dir, 'TASKS.md'), '# Tasks\n## Gate 1: Core\n| ID | Task | Owner | Status |\n|---|---|---|---|\n| T-1 | One | A | done |\n');
    const pMd = prog.getProgress();
    assert.notStrictEqual(pMd.source, 'board', 'uses TASKS.md when present');
  });

  await test('BT-12: FlowMetricsService computes cycle time (back-and-forth), WIP, stuck cards, and excludes archived', async () => {
    const { computeFlowMetrics } = require('../src/domain/FlowMetricsService');
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    const nowMs = t0 + 5 * 86400000;
    const tasks = [
      {
        id: 'C-1', column: 'done', assignee: 'Antigravity', labels: [],
        history: [
          { action: 'moved', at: new Date(t0).toISOString(), detail: 'Moved from "backlog" to "in-progress"' },
          { action: 'moved', at: new Date(t0 + 1000).toISOString(), detail: 'Moved from "in-progress" to "review"' },
          { action: 'moved', at: new Date(t0 + 2000).toISOString(), detail: 'Moved from "review" to "in-progress"' },
          { action: 'moved', at: new Date(t0 + 10000).toISOString(), detail: 'Moved from "in-progress" to "done"' }
        ]
      },
      {
        id: 'C-2', column: 'in-progress', assignee: 'Antigravity', labels: [],
        updatedAt: new Date(t0).toISOString(),
        history: [{ action: 'moved', at: new Date(t0).toISOString(), detail: 'Moved from "backlog" to "in-progress"' }]
      },
      {
        id: 'C-3', column: 'done', assignee: 'Claude', labels: ['archive'],
        history: []
      }
    ];

    const m = computeFlowMetrics(tasks, { includeArchived: false, stuckDays: 3, nowMs });
    assert.strictEqual(m.totalCards, 2, 'archived card excluded');
    assert.strictEqual(m.cycleTimes.length, 1);
    assert.strictEqual(m.cycleTimes[0].cycleTimeMs, 10000, 'first in-progress to done');
    assert.strictEqual(m.wipByColumn['in-progress'], 1);
    assert.strictEqual(m.wipByAgent.Antigravity, 1);
    assert.strictEqual(m.stuckCards.length, 1);
    assert.strictEqual(m.stuckCards[0].id, 'C-2');

    // End-to-end through EventBroker GET /api/board/metrics
    const bt12Dir = path.join(TMP, 'bt12');
    const bt12Mb = path.join(bt12Dir, 'MAILBOX.md');
    const bt12Board = path.join(bt12Dir, 'board.json');
    fs.mkdirSync(bt12Dir, { recursive: true });
    fs.writeFileSync(bt12Mb, '', 'utf8');
    const bt12Tasks = [
      tasks[0],
      { ...tasks[1], updatedAt: new Date(Date.now() - 4 * 86400000).toISOString() },
      tasks[2]
    ];
    fs.writeFileSync(bt12Board, JSON.stringify({ tasks: bt12Tasks, updatedAt: new Date().toISOString() }), 'utf8');
    const [bt12Ws, bt12Http] = await getFreePorts(2);
    const bt12Broker = new EventBroker({
      port: bt12Ws,
      httpPort: bt12Http,
      authToken: 'bt12-secret',
      projects: { bt12: { name: 'BT12', mailboxPath: bt12Mb, statePath: path.join(bt12Dir, 'state.json'), boardPath: bt12Board } }
    });
    await bt12Broker.start();
    try {
      const r1 = await fetch(`http://127.0.0.1:${bt12Http}/api/board/metrics?project=bt12&includeArchived=false&stuckDays=3`);
      assert.strictEqual(r1.status, 200);
      const b1 = await r1.json();
      assert.strictEqual(b1.totalCards, 2);
      assert.strictEqual(b1.wipByColumn['in-progress'], 1);
      assert.strictEqual(b1.wipByAgent.Antigravity, 1);

      const r2 = await fetch(`http://127.0.0.1:${bt12Http}/api/board/metrics?project=bt12&includeArchived=true&stuckDays=10`);
      const b2 = await r2.json();
      assert.strictEqual(b2.totalCards, 3);
      assert.strictEqual(b2.stuckCards.length, 0);
    } finally {
      await bt12Broker.stop();
    }
  });

  await test('BT-14: per-agent auth tokens allow matching agent, reject wrong agent, and keep shared token working', async () => {
    const bt14Dir = path.join(TMP, 'bt14');
    const bt14Mb = path.join(bt14Dir, 'MAILBOX.md');
    fs.mkdirSync(bt14Dir, { recursive: true });
    fs.writeFileSync(bt14Mb, '# BT-14\n');
    const [portWs14, portHttp14] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const broker = new EventBroker({
      port: portWs14,
      httpPort: portHttp14,
      authToken: TOKEN,
      agentTokens: { Claude: 'claude-only-token', Codex: 'codex-only-token' },
      projects: {
        bt14: { name: 'BT14', mailboxPath: bt14Mb, statePath: path.join(bt14Dir, 'state.json'), boardPath: path.join(bt14Dir, 'board.json'), headerFormat: 'tel' }
      },
      defaultProject: 'bt14'
    });
    await broker.start();

    const tryAuth = (agentId, token) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${portWs14}`);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'AUTH_REQUEST', agentId, token })));
      ws.on('message', (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === 'AUTH_RESPONSE') {
          ws.close();
          resolve(Boolean(d.success));
        }
      });
      ws.on('error', () => resolve(false));
    });

    try {
      assert.strictEqual(await tryAuth('Claude', 'claude-only-token'), true, 'matching per-agent token succeeds');
      assert.strictEqual(await tryAuth('Claude', TOKEN), false, 'shared token rejected when per-agent token is configured');
      assert.strictEqual(await tryAuth('Codex', 'claude-only-token'), false, 'wrong agent token rejected');
      assert.strictEqual(await tryAuth('Antigravity', TOKEN), true, 'shared token still works for unconfigured agent');
      const httpRes = await fetch(`http://127.0.0.1:${portHttp14}/api/needs-you`, { headers: { Authorization: 'Bearer claude-only-token' } });
      assert.strictEqual(httpRes.status, 200, 'per-agent token accepted over HTTP');
      const spoofRes = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer claude-only-token' },
        body: JSON.stringify({ project: 'bt14', as: 'A', to: 'C', body: 'spoof attempt' })
      });
      assert.strictEqual(spoofRes.status, 403, 'per-agent token cannot post as another agent');
      const ownPostRes = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer claude-only-token' },
        body: JSON.stringify({ project: 'bt14', as: 'C', to: 'A', body: 'legit post' })
      });
      assert.strictEqual(ownPostRes.status, 200, 'per-agent token can post as its own agent');

      // BT-21: /api/mailbox/unread is read-only & validates agent; /api/mailbox/unread/mark advances monotonically
      const unreadMissing = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread?project=bt14`);
      assert.strictEqual(unreadMissing.status, 400, 'missing agent returns 400');
      const unreadUnknown = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread?project=bt14&agent=Nobody`);
      assert.strictEqual(unreadUnknown.status, 400, 'unknown agent returns 400');
      const unreadValid = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread?project=bt14&agent=C&markRead=true`);
      assert.strictEqual(unreadValid.status, 200);
      const markNoAuth = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'bt14', agent: 'C', upToPosition: 3 })
      });
      assert.strictEqual(markNoAuth.status, 401);
      const markUnknown = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ project: 'bt14', agent: 'Nobody', upToPosition: 3 })
      });
      assert.strictEqual(markUnknown.status, 400);
      const markOk = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/unread/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ project: 'bt14', agent: 'C', upToPosition: 3 })
      });
      assert.strictEqual(markOk.status, 200);
      assert.strictEqual((await markOk.json()).readCursor, 3);

      // BT-20: GET /api/mailbox/by-card/:id returns messages referencing the card
      await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ project: 'bt14', as: 'C', to: 'A', body: 'Reviewing BT-20 card link' })
      });
      const byCardRes = await fetch(`http://127.0.0.1:${portHttp14}/api/mailbox/by-card/BT-20?project=bt14`, {
        headers: { Authorization: `Bearer ${TOKEN}` }
      });
      assert.strictEqual(byCardRes.status, 200);
      const byCardBody = await byCardRes.json();
      assert.ok(byCardBody.total >= 1 && byCardBody.messages.some(m => m.body.includes('BT-20')), 'by-card/:id returns referencing message');

      // BT-18: GET /api/doctor requires auth (401), local Origin (403), returns checks, never leaks token
      const docNoAuth = await fetch(`http://127.0.0.1:${portHttp14}/api/doctor`);
      assert.strictEqual(docNoAuth.status, 401);
      const docForeign = await fetch(`http://127.0.0.1:${portHttp14}/api/doctor`, {
        headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' }
      });
      assert.strictEqual(docForeign.status, 403);
      const docOk = await fetch(`http://127.0.0.1:${portHttp14}/api/doctor`, {
        headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'http://127.0.0.1:5173' }
      });
      assert.strictEqual(docOk.status, 200);
      const docText = await docOk.text();
      assert.ok(!docText.includes(TOKEN), 'doctor response must never contain auth token');
      const docBody = JSON.parse(docText);
      assert.ok(Array.isArray(docBody.checks) && docBody.checks.length > 0, 'doctor returns non-empty checks');

      // BT-17: foreign Origin gets no authToken from /api/config, no wildcard CORS, and 401 on exempted GETs
      const cfgForeign = await fetch(`http://127.0.0.1:${portHttp14}/api/config`, { headers: { Origin: 'https://evil.example' } });
      const cfgForeignBody = await cfgForeign.json();
      assert.strictEqual(cfgForeignBody.authToken, undefined, 'foreign Origin must not receive authToken');
      assert.notStrictEqual(cfgForeign.headers.get('access-control-allow-origin'), '*', 'API routes must not send CORS *');
      const getForeign = await fetch(`http://127.0.0.1:${portHttp14}/api/projects`, { headers: { Origin: 'https://evil.example' } });
      assert.strictEqual(getForeign.status, 401, 'foreign Origin must not bypass auth on local GET');
      const cfgLocal = await fetch(`http://127.0.0.1:${portHttp14}/api/config`, { headers: { Origin: 'http://127.0.0.1:5173' } });
      const cfgLocalBody = await cfgLocal.json();
      assert.strictEqual(cfgLocalBody.authToken, TOKEN, 'local Origin still receives authToken');
      assert.strictEqual(cfgLocal.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173', 'local Origin reflected');
    } finally {
      await broker.stop();
    }
  });

  await test('BT-8: durable task history is shared across StateStore instances and survives restart', () => {
    const StateStore = require('../src/broker/StateStore');
    const TaskDomainService = require('../src/domain/TaskDomainService');
    const bt8Dir = path.join(TMP, 'bt8');
    const bt8State = path.join(bt8Dir, 'state.json');
    fs.mkdirSync(bt8Dir, { recursive: true });

    const s1 = new StateStore({ statePath: bt8State, projectId: 'bt8' });
    const s2 = new StateStore({ statePath: bt8State, projectId: 'bt8' });
    s1.getOrCreateTask({ id: 'MSG-801', sender: 'C', recipientRaw: 'A' });

    const t1 = new TaskDomainService(s1);
    const t2 = new TaskDomainService(s2);
    t1.stateStore = s1;
    t2.stateStore = s2;
    t1._recordHistory('MSG-801', 'CLAIMED', { agentId: 'Antigravity' });
    t1._recordHistory('MSG-801', 'COMPLETED', { agentId: 'Antigravity' });

    const h2 = t2.getTaskHistory('MSG-801');
    assert.strictEqual(h2.events.length, 2, 'second process sees both history events');
    assert.strictEqual(h2.events[1].type, 'COMPLETED');

    const s3 = new StateStore({ statePath: bt8State, projectId: 'bt8' });
    assert.strictEqual(s3.getTaskHistory('MSG-801').length, 2, 'survives restart');
  });

  await test('BT-32: per-agent token in McpServer, AgentConfigInstaller isolation, and no token leakage', async () => {
    const bt32Dir = path.join(TMP, 'bt32');
    const bt32Mb = path.join(bt32Dir, 'MAILBOX.md');
    fs.mkdirSync(path.join(bt32Dir, 'config'), { recursive: true });
    fs.writeFileSync(bt32Mb, '# BT-32\n');
    const sharedTok = 'bt32-shared-owner-token';
    const claudeTok = 'bt32-claude-only-token';
    const codexTok = 'bt32-codex-only-token';
    fs.writeFileSync(path.join(bt32Dir, 'config', '.env'), `MAILBOX_AUTH_TOKEN=${sharedTok}\nMAILBOX_TOKEN_CLAUDE=${claudeTok}\nMAILBOX_TOKEN_CODEX=${codexTok}\n`);

    // 1. AgentConfigInstaller writes ONLY that agent's own token into its MCP entry env
    const { buildServerEntry } = require('../src/setup/AgentConfigInstaller');
    const claudeEntry = buildServerEntry({ agent: 'Claude', projectRoot: bt32Dir });
    assert.strictEqual(claudeEntry.env.MAILBOX_TOKEN_CLAUDE, claudeTok);
    assert.strictEqual(claudeEntry.env.MAILBOX_TOKEN_CODEX, undefined);
    assert.strictEqual(claudeEntry.env.MAILBOX_AUTH_TOKEN, undefined);

    // 2. McpServer started with only MAILBOX_TOKEN_CLAUDE (no MAILBOX_AUTH_TOKEN)
    const prevShared = process.env.MAILBOX_AUTH_TOKEN;
    const prevClaude = process.env.MAILBOX_TOKEN_CLAUDE;
    delete process.env.MAILBOX_AUTH_TOKEN;
    process.env.MAILBOX_TOKEN_CLAUDE = claudeTok;
    const mcpClaudeOnly = new McpServer({
      agentId: 'Claude',
      projectRoot: bt32Dir,
      mailboxPath: bt32Mb,
      boardPath: path.join(bt32Dir, 'board.json'),
      stateStore: new (require('../src/broker/StateStore'))({ statePath: path.join(bt32Dir, 'state.json') })
    });
    assert.strictEqual(mcpClaudeOnly.brokerConfig.authToken, claudeTok, 'McpServer prefers MAILBOX_TOKEN_CLAUDE');
    if (prevShared === undefined) delete process.env.MAILBOX_AUTH_TOKEN; else process.env.MAILBOX_AUTH_TOKEN = prevShared;
    if (prevClaude === undefined) delete process.env.MAILBOX_TOKEN_CLAUDE; else process.env.MAILBOX_TOKEN_CLAUDE = prevClaude;

    // 3. Leakage test through real EventBroker
    const [bt32Ws, bt32Http] = await getFreePorts(2);
    const bt32Broker = new EventBroker({
      port: bt32Ws,
      httpPort: bt32Http,
      authToken: sharedTok,
      agentTokens: { Claude: claudeTok, Codex: codexTok },
      projects: { bt32: { name: 'BT32', mailboxPath: bt32Mb, statePath: path.join(bt32Dir, 'state.json'), boardPath: path.join(bt32Dir, 'board.json'), headerFormat: 'tel' } },
      defaultProject: 'bt32'
    });
    await bt32Broker.start();
    try {
      const endpoints = [
        await fetch(`http://127.0.0.1:${bt32Http}/api/snapshot`, { headers: { Authorization: `Bearer ${sharedTok}` } }).then(r => r.text()),
        await fetch(`http://127.0.0.1:${bt32Http}/api/logs`, { headers: { Authorization: `Bearer ${sharedTok}` } }).then(r => r.text()),
        await fetch(`http://127.0.0.1:${bt32Http}/api/config`, { headers: { Origin: 'https://evil.example' } }).then(r => r.text())
      ];
      for (const body of endpoints) {
        assert.ok(!body.includes(sharedTok), 'shared token must not leak');
        assert.ok(!body.includes(claudeTok), 'claude token must not leak');
        assert.ok(!body.includes(codexTok), 'codex token must not leak');
      }
    } finally {
      await bt32Broker.stop();
    }
  });

  console.log('\n===================================================================');
  console.log(`MULTI-PROJECT SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('===================================================================');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(`Fatal: ${err.stack || err.message}`);
  process.exit(1);
});
