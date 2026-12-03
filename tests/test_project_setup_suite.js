/**
 * test_project_setup_suite.js
 * Portable setup: layered config (tracked defaults + untracked local.json), creating projects at
 * runtime (broker API, no restart), safe paths, MCP hot-reload of new projects, and the agent MCP
 * config installer. Uses temp folders only: never touches this machine's real config/local.json,
 * data/ folder or agent config files.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const EventBroker = require('../src/broker/EventBroker');
const McpServer = require('../src/mcp/McpServer');
const ConfigLoader = require('../src/config/ConfigLoader');
const ProjectCreator = require('../src/config/ProjectCreator');
const installer = require('../src/setup/AgentConfigInstaller');
const { parseMailboxMessages } = require('../src/protocol/MessageProtocol');

const REPO_ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-setup-'));
const { getFreePorts } = require('./free_port');
let WS_PORT = 0;
let HTTP_PORT = 0;
const TOKEN = 'test-only-token-not-a-secret';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.log(`[FAIL] ${name}: ${err.message}`);
  }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function request(method, pathname, body = null, { auth = true, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json', ...headers };
    if (auth) h.Authorization = `Bearer ${TOKEN}`;
    const req = http.request({ hostname: '127.0.0.1', port: HTTP_PORT, path: pathname, method, headers: h }, (res) => {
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

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

async function run() {
  [WS_PORT, HTTP_PORT] = await getFreePorts(2);
  console.log('===================================================================');
  console.log('RUNNING PROJECT SETUP SUITE');
  console.log('===================================================================\n');

  // ─── Repository hygiene ────────────────────────────────────────
  await test('Tracked config/default.json is portable: no secrets, projects or machine paths', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'config', 'default.json'), 'utf8');
    const cfg = JSON.parse(text);
    assert.ok(!(cfg.broker && cfg.broker.authToken), 'default.json must not carry an auth token');
    assert.deepStrictEqual(cfg.projects || {}, {}, 'projects belong in config/local.json');
    // A drive letter at the start of a word ("C:\" or "C:/"), not the "p:/" inside "http://"
    assert.ok(!/(^|[^A-Za-z])[A-Za-z]:(\\|\/)/.test(text), 'default.json must not contain absolute Windows paths');
    assert.ok(!/Users\\\\|\/Users\/|\/home\//.test(text), 'default.json must not contain user home paths');
    const ignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    assert.ok(/^config\/local\.json$/m.test(ignore), 'config/local.json must be git-ignored');
  });

  await test('Source has no built-in fallback auth token', () => {
    const mcp = fs.readFileSync(path.join(REPO_ROOT, 'src', 'mcp', 'McpServer.js'), 'utf8');
    assert.ok(!/authToken:\s*token\s*\|\|\s*'[^']+'/.test(mcp), 'McpServer must not fall back to a hardcoded token');
  });

  // ─── ConfigLoader ──────────────────────────────────────────────
  await test('deepMerge: objects merge, arrays and scalars replace, __proto__ is ignored', () => {
    const merged = ConfigLoader.deepMerge(
      { a: { x: 1, y: 2 }, list: [1, 2], keep: true },
      JSON.parse('{"a":{"y":3,"z":4},"list":[9],"__proto__":{"polluted":true}}')
    );
    assert.deepStrictEqual(merged.a, { x: 1, y: 3, z: 4 });
    assert.deepStrictEqual(merged.list, [9]);
    assert.strictEqual(merged.keep, true);
    assert.strictEqual({}.polluted, undefined, 'Object prototype must stay clean');
    assert.strictEqual(merged.polluted, undefined);
  });

  await test('loadMergedConfig layers local.json over default.json; a missing local.json is fine', () => {
    const dir = path.join(TMP, 'layers');
    fs.mkdirSync(dir, { recursive: true });
    const def = path.join(dir, 'default.json');
    const local = path.join(dir, 'local.json');
    fs.writeFileSync(def, JSON.stringify({ broker: { port: 8765, httpPort: 8766 }, projects: {} }));
    assert.strictEqual(ConfigLoader.loadMergedConfig({ defaultPath: def, localPath: local }).broker.port, 8765);
    fs.writeFileSync(local, JSON.stringify({ broker: { port: 9000 }, projects: { p: { name: 'P' } } }));
    const merged = ConfigLoader.loadMergedConfig({ defaultPath: def, localPath: local });
    assert.strictEqual(merged.broker.port, 9000);
    assert.strictEqual(merged.broker.httpPort, 8766, 'untouched default stays');
    assert.strictEqual(merged.projects.p.name, 'P');
    fs.writeFileSync(local, '{ not json');
    assert.throws(() => ConfigLoader.loadMergedConfig({ defaultPath: def, localPath: local }), /Invalid JSON in .*local\.json/);
  });

  // ─── ProjectCreator ────────────────────────────────────────────
  await test('slugify and unique ids', () => {
    assert.strictEqual(ProjectCreator.slugifyProjectId('Media Tambola!'), 'media-tambola');
    assert.strictEqual(ProjectCreator.slugifyProjectId('  --  '), 'project');
    assert.strictEqual(ProjectCreator.uniqueProjectId('game', ['game', 'game-2']), 'game-3');
  });

  const creatorRoot = path.join(TMP, 'creator');
  fs.mkdirSync(creatorRoot, { recursive: true });
  const creatorLocal = path.join(creatorRoot, 'local.json');
  const creatorOpts = (extra = {}) => ({ localPath: creatorLocal, root: creatorRoot, existingIds: [], ...extra });

  await test('createProject: managed mailbox, derived mutex, relative portable path, saved to local.json', () => {
    const r = ProjectCreator.createProject({ name: 'My Game' }, creatorOpts());
    assert.strictEqual(r.id, 'my-game');
    assert.strictEqual(r.createdMailbox, true);
    assert.strictEqual(r.def.mailboxPath, path.join(creatorRoot, 'data', 'projects', 'my-game', 'MAILBOX.md'));
    assert.ok(fs.readFileSync(r.def.mailboxPath, 'utf8').includes('My Game'));
    const saved = readJson(creatorLocal);
    assert.strictEqual(saved.projects['my-game'].mailbox.path, 'data/projects/my-game/MAILBOX.md', 'stored relative so it works on any machine');
    assert.strictEqual(saved.projects['my-game'].mailbox.mutexName, 'Global\\MailSocket-my-game');
    assert.strictEqual(saved.projects['my-game'].mailbox.headerFormat, 'tel');
    assert.strictEqual(saved.defaultProject, 'my-game', 'first project becomes the default');
    // The starter file must parse as an empty mailbox
    assert.deepStrictEqual(parseMailboxMessages(fs.readFileSync(r.def.mailboxPath, 'utf8'), { format: 'tel' }), []);
  });

  await test('createProject: duplicate name gets a free id; an explicit duplicate id is refused (409)', () => {
    const r = ProjectCreator.createProject({ name: 'My Game' }, creatorOpts());
    assert.strictEqual(r.id, 'my-game-2');
    assert.throws(() => ProjectCreator.createProject({ name: 'X', id: 'my-game' }, creatorOpts()), (e) => e.statusCode === 409);
  });

  await test('createProject: an existing mailbox file is used as is, never overwritten', () => {
    const dir = path.join(TMP, 'existing');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'MAILBOX.md');
    fs.writeFileSync(file, '# my own content\n');
    const r = ProjectCreator.createProject({ name: 'Existing', mailboxPath: file }, creatorOpts({ allowExternal: true }));
    assert.strictEqual(r.createdMailbox, false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '# my own content\n');
  });

  await test('createProject: unsafe input is rejected before anything is written', () => {
    const before = fs.readFileSync(creatorLocal, 'utf8');
    const ext = creatorOpts({ allowExternal: true });
    const dir = path.join(TMP, 'existing');
    const cases = [
      [{ name: '' }, /name is required/i],
      [{ name: 'a\nb' }, /single line/i],
      [{ name: 'x', headerFormat: 'xml' }, /headerFormat/],
      [{ name: 'x', id: 'Bad Id!' }, /Invalid project id/],
      [{ name: 'x', mailboxPath: '\\\\server\\share\\m.md' }, /network shares/i],
      [{ name: 'x', mailboxPath: 'relative/MAILBOX.md' }, /absolute/i],
      [{ name: 'x', mailboxPath: path.join(dir, 'notes.txt') }, /\.md/],
      [{ name: 'x', mailboxPath: path.join(TMP, 'no-such-folder', 'M.md') }, /does not exist/i],
      [{ name: 'x', docsDir: path.join(dir, 'MAILBOX.md') }, /not a folder/i],
      [{ name: 'x', mailboxPath: 'http://evil.example/m.md' }, /absolute local path/i]
    ];
    for (const [input, pattern] of cases) {
      assert.throws(() => ProjectCreator.createProject(input, ext), pattern, JSON.stringify(input));
    }
    assert.strictEqual(fs.readFileSync(creatorLocal, 'utf8'), before, 'local.json untouched by rejected requests');
  });

  await test('Custom folders are refused unless the caller is trusted (tunnelled requests)', () => {
    assert.throws(
      () => ProjectCreator.createProject({ name: 'Remote', mailboxPath: path.join(TMP, 'existing', 'R.md') }, creatorOpts({ allowExternal: false })),
      (e) => e.statusCode === 403
    );
  });

  await test('buildAgentBrief names the project, the tools and the no-hand-edit rule', () => {
    const { def } = ProjectCreator.prepareProject({ name: 'Brief Test' }, { root: creatorRoot });
    const brief = ProjectCreator.buildAgentBrief(def);
    assert.ok(brief.includes('project: "brief-test"'));
    assert.ok(brief.includes('get_pending_messages') && brief.includes('send_message'));
    assert.ok(/never edit the mailbox file by hand/i.test(brief));
    assert.ok(brief.includes('npm run setup:agents'));
  });

  // ─── Broker: first run and runtime project creation ────────────
  const brokerRoot = path.join(TMP, 'broker-root');
  fs.mkdirSync(brokerRoot, { recursive: true });
  const brokerLocal = path.join(brokerRoot, 'local.json');
  const broker = new EventBroker({
    port: WS_PORT, httpPort: HTTP_PORT, authToken: TOKEN, heartbeatIntervalMs: 60000,
    registryPath: path.join(TMP, 'registry.json'),
    logFilePath: path.join(TMP, 'activity.jsonl'),
    usageStoragePath: path.join(TMP, 'usage.json'),
    localConfigPath: brokerLocal,
    projectsRoot: brokerRoot,
    projectList: [], // fresh machine: nothing configured
    configPath: path.join(TMP, 'agents-config.json')
  });
  await broker.start();

  try {
    await test('First run: no project configured shows only the stand-in, flagged as placeholder', async () => {
      const r = await request('GET', '/api/projects');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.projects.length, 1);
      assert.strictEqual(r.body.projects[0].placeholder, true);
    });

    await test('POST /api/projects needs the bearer token', async () => {
      const r = await request('POST', '/api/projects', { name: 'Nope' }, { auth: false });
      assert.strictEqual(r.status, 401);
      assert.ok(!fs.existsSync(brokerLocal));
    });

    let created;
    await test('Creating the first project replaces the placeholder, becomes default, watches its mailbox: no restart', async () => {
      const r = await request('POST', '/api/projects', { name: 'Media Tambola', welcome: false });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      created = r.body;
      assert.strictEqual(created.project.id, 'media-tambola');
      assert.strictEqual(created.project.isDefault, true);
      assert.strictEqual(created.project.watcherRunning, true);
      assert.ok(created.brief.includes('media-tambola'));
      assert.ok(fs.existsSync(created.project.mailboxPath), 'mailbox file created');
      assert.ok(created.project.mailboxPath.startsWith(brokerRoot), 'managed mailbox stays inside the install folder');
      const list = (await request('GET', '/api/projects')).body;
      assert.deepStrictEqual(list.projects.map(p => p.id), ['media-tambola']);
      assert.strictEqual(list.defaultProject, 'media-tambola');
      assert.strictEqual(readJson(brokerLocal).projects['media-tambola'].name, 'Media Tambola');
    });

    await test('The new project is fully usable straight away (snapshot, board, scoped API)', async () => {
      const snap = await request('GET', '/api/snapshot?project=media-tambola');
      assert.strictEqual(snap.status, 200);
      assert.strictEqual(snap.body.project.id, 'media-tambola');
      assert.strictEqual(snap.body.mailbox.headerFormat, 'tel');
      const t = await request('POST', '/api/board/tasks?project=media-tambola', { title: 'First card' });
      assert.strictEqual(t.status, 201, JSON.stringify(t.body));
      assert.strictEqual(t.body.task.id, 'BT-1');
    });

    await test('A message appended to the new mailbox is dispatched and tagged with the project', async () => {
      fs.appendFileSync(created.project.mailboxPath, '\n## [MSG-001] H -> C | 2026-12-01 10:00 | OPEN\nhello new project\n');
      await broker.getProject('media-tambola').watcher.checkNow();
      const mb = await request('GET', '/api/mailbox?project=media-tambola');
      const msgs = (mb.body.messages || mb.body || []);
      assert.ok(Array.isArray(msgs) ? msgs.some(m => m.id === 'MSG-001') : JSON.stringify(mb.body).includes('MSG-001'));
    });

    await test('A second project can be added while the first keeps running; ids never collide', async () => {
      const r = await request('POST', '/api/projects', { name: 'Media Tambola', headerFormat: 'broker', welcome: false });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.body.project.id, 'media-tambola-2');
      assert.strictEqual(r.body.project.isDefault, false, 'default stays with the first project');
      assert.strictEqual(r.body.project.headerFormat, 'broker');
      const list = (await request('GET', '/api/projects')).body;
      assert.deepStrictEqual(list.projects.map(p => p.id).sort(), ['media-tambola', 'media-tambola-2']);
    });

    await test('Custom folders are refused for tunnelled requests, accepted from this machine', async () => {
      const dir = path.join(TMP, 'own-project');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'MAILBOX.md');
      const viaTunnel = await request('POST', '/api/projects', { name: 'Tunnel', mailboxPath: file }, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
      assert.strictEqual(viaTunnel.status, 403, JSON.stringify(viaTunnel.body));
      assert.ok(!fs.existsSync(file), 'nothing created for the refused request');
      const local = await request('POST', '/api/projects', { name: 'Own Project', mailboxPath: file, welcome: false });
      assert.strictEqual(local.status, 201, JSON.stringify(local.body));
      assert.strictEqual(path.normalize(local.body.project.mailboxPath), path.normalize(file));
    });

    await test('Invalid requests return 400 with a message and change nothing', async () => {
      const before = fs.readFileSync(brokerLocal, 'utf8');
      const r = await request('POST', '/api/projects', { name: 'Bad', mailboxPath: '\\\\evil\\share\\m.md' });
      assert.strictEqual(r.status, 400);
      assert.match(r.body.error, /absolute|network/i);
      const r2 = await request('POST', '/api/projects', { name: '' });
      assert.strictEqual(r2.status, 400);
      assert.strictEqual(fs.readFileSync(brokerLocal, 'utf8'), before);
    });

    await test('DELETE needs auth, keeps the files, and moves the default when the default is removed', async () => {
      const noAuth = await request('DELETE', '/api/projects/media-tambola', null, { auth: false });
      assert.strictEqual(noAuth.status, 401);
      const r = await request('DELETE', '/api/projects/media-tambola');
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(fs.existsSync(created.project.mailboxPath), 'mailbox file is kept');
      assert.ok(!readJson(brokerLocal).projects['media-tambola'], 'removed from local.json');
      assert.notStrictEqual(r.body.defaultProject, 'media-tambola');
      assert.ok(r.body.projects.length >= 1);
      const gone = await request('GET', '/api/snapshot?project=media-tambola');
      assert.ok(gone.status === 404 || gone.body.project.id !== 'media-tambola');
    });

    await test('A project defined outside local.json cannot be removed from the dashboard (409)', async () => {
      // Put a project into the running broker that local.json does not know about
      const { normalizeProject } = require('../src/config/ProjectConfig');
      const file = path.join(TMP, 'outside', 'MAILBOX.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '# outside\n');
      await broker.addProject(normalizeProject('outside', { name: 'Outside', mailbox: { path: file, headerFormat: 'tel' } }, { root: brokerRoot }));
      const r = await request('DELETE', '/api/projects/outside');
      assert.strictEqual(r.status, 409);
      assert.match(r.body.error, /local\.json/);
    });

    await test('Removing every project brings the first-run placeholder back', async () => {
      for (const p of (await request('GET', '/api/projects')).body.projects.map(x => x.id)) {
        broker.removeProject(p);
      }
      const r = (await request('GET', '/api/projects')).body;
      assert.strictEqual(r.projects.length, 1);
      assert.strictEqual(r.projects[0].placeholder, true);
    });

    await test('GET /api/setup/agents lists agents with snippets and the setup command (read-only)', async () => {
      const r = await request('GET', '/api/setup/agents');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.setupCommand, 'npm run setup:agents');
      assert.deepStrictEqual(r.body.agents.map(a => a.key), ['claude', 'codex', 'antigravity']);
      for (const a of r.body.agents) assert.ok(a.snippet.includes('McpServer.js'));
      assert.ok(r.body.claudeCodeCommand.startsWith('claude mcp add'));
    });

    if (process.platform === 'win32') {
      await test('Welcome message is posted into the new mailbox for the agents (header, project, how to join)', async () => {
        const r = await request('POST', '/api/projects', { name: 'Welcome Test' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.welcomePosted, true, r.body.welcomeError);
        const msgs = parseMailboxMessages(fs.readFileSync(r.body.project.mailboxPath, 'utf8'), { format: 'tel' });
        assert.strictEqual(msgs.length, 1);
        assert.strictEqual(msgs[0].party, 'H');
        assert.ok(msgs[0].body.includes('project: "welcome-test"'));
      });
    }
  } finally {
    await broker.stop();
  }

  // ─── MCP: new projects appear without restarting the app ───────
  const mcpDir = path.join(TMP, 'mcp');
  fs.mkdirSync(mcpDir, { recursive: true });
  const mcpCfg = path.join(mcpDir, 'config.json');
  const mkMb = (name) => {
    const f = path.join(mcpDir, `${name}.md`);
    fs.writeFileSync(f, `# ${name}\n`);
    return f;
  };
  const mcpOpts = () => ({
    agentId: 'Claude', projectRoot: mcpDir, configPath: mcpCfg,
    registryPath: path.join(mcpDir, 'registry.json'), logFilePath: path.join(mcpDir, 'activity.jsonl')
  });
  const callTool = async (mcp, name, args = {}) => {
    const res = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const text = res.result && res.result.content && res.result.content[0] && res.result.content[0].text;
    if (res.error || (res.result && res.result.isError)) throw new Error(text || (res.error && res.error.message));
    return JSON.parse(text);
  };
  const savedEnv = { MAILBOX_PATH: process.env.MAILBOX_PATH, MAILBOX_PROJECT: process.env.MAILBOX_PROJECT };
  delete process.env.MAILBOX_PATH;
  delete process.env.MAILBOX_PROJECT;

  try {
    await test('MCP on a fresh machine: starts with no project, says how to create one, recovers once one exists', async () => {
      fs.writeFileSync(mcpCfg, JSON.stringify({ projects: {} }));
      const mcp = new McpServer(mcpOpts());
      const none = await callTool(mcp, 'list_projects');
      assert.deepStrictEqual(none.projects, []);
      assert.strictEqual(none.defaultProject, null);
      await assert.rejects(() => callTool(mcp, 'get_pending_messages'), /No MailSocket project exists yet/);

      // The owner creates a project in the dashboard; the already-running MCP server must notice
      fs.writeFileSync(mcpCfg, JSON.stringify({
        defaultProject: 'first',
        projects: { first: { name: 'First', mailbox: { path: mkMb('first'), headerFormat: 'tel' }, statePath: path.join(mcpDir, 's1.json'), boardPath: path.join(mcpDir, 'b1.json') } }
      }));
      const list = await callTool(mcp, 'list_projects');
      assert.deepStrictEqual(list.projects.map(p => p.id), ['first']);
      assert.strictEqual(list.defaultProject, 'first');
      const pending = await callTool(mcp, 'get_pending_messages');
      assert.ok(pending, 'default project tools work after the project appears');
      mcp.close();
    });

    await test('MCP: a project created after start-up is addressable by name and via "all", no restart', async () => {
      const first = { name: 'First', mailbox: { path: mkMb('a'), headerFormat: 'tel' }, statePath: path.join(mcpDir, 'sa.json'), boardPath: path.join(mcpDir, 'ba.json') };
      fs.writeFileSync(mcpCfg, JSON.stringify({ defaultProject: 'a', projects: { a: first } }));
      const mcp = new McpServer(mcpOpts());
      await assert.rejects(() => callTool(mcp, 'get_pending_messages', { project: 'later' }), /Unknown project 'later'/);
      fs.writeFileSync(mcpCfg, JSON.stringify({
        defaultProject: 'a',
        projects: { a: first, later: { name: 'Later', mailbox: { path: mkMb('later'), headerFormat: 'tel' }, statePath: path.join(mcpDir, 'sl.json'), boardPath: path.join(mcpDir, 'bl.json') } }
      }));
      await callTool(mcp, 'get_pending_messages', { project: 'later' });
      const all = await callTool(mcp, 'list_projects');
      assert.deepStrictEqual(all.projects.map(p => p.id).sort(), ['a', 'later']);
      await callTool(mcp, 'get_pending_messages', { project: 'all' });
      mcp.close();
    });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // ─── Agent MCP config installer (temp home, never the real one) ─
  const home = path.join(TMP, 'home');
  const appData = path.join(home, 'AppData', 'Roaming');
  const env = { APPDATA: appData, LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
  const detectOpts = { home, env, platform: 'win32' };

  await test('Detection finds only files that exist and knows which already have MailSocket', () => {
    const claudeCfg = path.join(appData, 'Claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.dirname(claudeCfg), { recursive: true });
    fs.writeFileSync(claudeCfg, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    const detected = installer.detectAgentConfigs(detectOpts);
    const claude = detected.find(d => d.key === 'claude');
    assert.strictEqual(claude.files.filter(f => f.exists).length, 1);
    assert.strictEqual(claude.files.find(f => f.exists).installed, false);
    assert.strictEqual(detected.find(d => d.key === 'codex').files.some(f => f.exists), false);
    assert.ok(!detected.find(d => d.key === 'antigravity').files.some(f => /backup/i.test(f.path)), 'backup folders are never targeted');
  });

  await test('JSON agents: entry added, other servers and settings kept, backup made, second run changes nothing', () => {
    const file = path.join(appData, 'Claude', 'claude_desktop_config.json');
    fs.writeFileSync(file, JSON.stringify({ globalShortcut: 'Ctrl+Space', mcpServers: { other: { command: 'x', args: ['1'] } } }, null, 2));
    const r1 = installer.applyAgentConfig({ agentKey: 'claude', file });
    assert.strictEqual(r1.action, 'added');
    assert.strictEqual(r1.name, 'mailsocket-claude');
    assert.ok(r1.backup && fs.existsSync(r1.backup), 'backup copy created');
    const saved = readJson(file);
    assert.strictEqual(saved.globalShortcut, 'Ctrl+Space');
    assert.deepStrictEqual(saved.mcpServers.other, { command: 'x', args: ['1'] });
    assert.deepStrictEqual(saved.mcpServers['mailsocket-claude'].args, [installer.MCP_SERVER_PATH, '--agent', 'Claude']);
    const backups = fs.readdirSync(path.dirname(file)).filter(n => n.includes('.mailsocket-backup-')).length;
    const r2 = installer.applyAgentConfig({ agentKey: 'claude', file });
    assert.strictEqual(r2.action, 'unchanged');
    assert.strictEqual(fs.readdirSync(path.dirname(file)).filter(n => n.includes('.mailsocket-backup-')).length, backups, 'no extra backup when nothing changed');
  });

  await test('A working entry with different path formatting or extra env is left untouched', () => {
    const file = path.join(home, 'custom', 'cfg.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const slashPath = installer.MCP_SERVER_PATH.replace(/\\/g, '/');
    const original = { mcpServers: { 'mailsocket-claude': { command: 'node', args: [slashPath, '--agent', 'Claude'], env: { MAILBOX_PATH: 'C:/somewhere/TEAM_MAILBOX.md' } } } };
    fs.writeFileSync(file, JSON.stringify(original, null, 2));
    const r = installer.applyAgentConfig({ agentKey: 'claude', file });
    assert.strictEqual(r.action, 'unchanged');
    assert.deepStrictEqual(readJson(file), original);
  });

  await test('An entry pointing at another install is updated; extra fields such as env are kept', () => {
    const file = path.join(home, 'custom', 'old.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { mailsocket: { command: 'node', args: ['D:/old/McpServer.js', '--agent', 'Claude'], env: { KEEP: '1' } } } }));
    const r = installer.applyAgentConfig({ agentKey: 'claude', file });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.name, 'mailsocket', 'the existing key name is reused');
    const entry = readJson(file).mcpServers.mailsocket;
    assert.strictEqual(entry.args[0], installer.MCP_SERVER_PATH);
    assert.deepStrictEqual(entry.env, { KEEP: '1' });
  });

  await test('A config file that is not valid JSON is never overwritten', () => {
    const file = path.join(home, 'custom', 'broken.json');
    fs.writeFileSync(file, '{ "mcpServers": ');
    assert.throws(() => installer.applyAgentConfig({ agentKey: 'antigravity', file }), /not valid JSON/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ "mcpServers": ');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: [] }));
    assert.throws(() => installer.applyAgentConfig({ agentKey: 'antigravity', file }), /not an object/);
  });

  await test('Dry run reports the change but writes nothing', () => {
    const file = path.join(home, 'custom', 'dry.json');
    fs.writeFileSync(file, '{}');
    const r = installer.applyAgentConfig({ agentKey: 'antigravity', file, dryRun: true });
    assert.strictEqual(r.action, 'added');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{}');
    assert.ok(!fs.readdirSync(path.dirname(file)).some(n => n.startsWith('dry.json.mailsocket-backup')));
  });

  await test('Codex TOML: table appended after existing tables, comments kept, then idempotent', () => {
    const file = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = '# my codex settings\nmodel = "gpt-x"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "thing"]\n';
    fs.writeFileSync(file, original);
    const r1 = installer.applyAgentConfig({ agentKey: 'codex', file });
    assert.strictEqual(r1.action, 'added');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.startsWith(original.trimEnd()), 'existing content is untouched');
    assert.ok(text.includes('[mcp_servers.mailsocket]'));
    assert.ok(text.includes('"--agent", "Codex"'));
    assert.ok(text.includes(installer.MCP_SERVER_PATH.replace(/\\/g, '/')), 'TOML path uses forward slashes (no escape issues)');
    assert.strictEqual(installer.applyAgentConfig({ agentKey: 'codex', file }).action, 'unchanged');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
  });

  await test('Codex TOML: a stale mailsocket table (with its env sub-table) is replaced, neighbours kept, CRLF kept', () => {
    const file = path.join(home, '.codex', 'stale.toml');
    const crlf = (t) => t.replace(/\n/g, '\r\n');
    fs.writeFileSync(file, crlf('[mcp_servers.mailsocket]\ncommand = "node"\nargs = ["D:/old/McpServer.js", "--agent", "Codex"]\n\n[mcp_servers.mailsocket.env]\nMAILBOX_PATH = "D:/old/TEAM_MAILBOX.md"\n\n[mcp_servers.after]\ncommand = "keep-me"\n'));
    const r = installer.applyAgentConfig({ agentKey: 'codex', file });
    assert.strictEqual(r.action, 'updated');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(installer.MCP_SERVER_PATH.replace(/\\/g, '/')));
    assert.ok(!text.includes('D:/old'), 'stale table and its env sub-table are gone');
    assert.ok(text.includes('[mcp_servers.after]') && text.includes('keep-me'), 'neighbouring table kept');
    assert.ok(text.includes('\r\n') && !/[^\r]\n/.test(text), 'line endings stay CRLF');
  });

  await test('manualSnippet gives valid JSON for JSON agents and a TOML table for Codex', () => {
    const j = JSON.parse(installer.manualSnippet('claude'));
    assert.deepStrictEqual(Object.keys(j.mcpServers), ['mailsocket-claude']);
    assert.ok(installer.manualSnippet('codex').startsWith('[mcp_servers.mailsocket]'));
    assert.throws(() => installer.manualSnippet('nope'), /Unknown agent/);
  });

  // ─── CLIs run for real (preview mode only: nothing is written) ─
  await test('npm run setup:agents (preview) runs and writes nothing; unknown options fail', () => {
    const home2 = path.join(TMP, 'cli-home');
    fs.mkdirSync(home2, { recursive: true });
    const cliEnv = { ...process.env, USERPROFILE: home2, HOME: home2, APPDATA: path.join(home2, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home2, 'AppData', 'Local') };
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'setup-agents.js')], { env: cliEnv, encoding: 'utf8' });
    assert.ok(out.includes('preview only'));
    assert.ok(out.includes('claude mcp add'));
    assert.deepStrictEqual(fs.readdirSync(home2), [], 'preview created no files');
    assert.throws(() => execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'setup-agents.js'), '--bogus'], { env: cliEnv, stdio: 'pipe' }));
  });

  // ─── One-step setup (--auto) and launchers ─────────────────────
  const autoHome = path.join(TMP, 'auto-home');
  const autoEnv = {
    ...process.env,
    USERPROFILE: autoHome, HOME: autoHome,
    APPDATA: path.join(autoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(autoHome, 'AppData', 'Local')
  };
  const runAuto = (extra = []) => {
    try {
      const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'setup-agents.js'), '--auto', '--no-claude-code', ...extra], { env: autoEnv, encoding: 'utf8', stdio: 'pipe' });
      return { code: 0, out };
    } catch (err) {
      return { code: err.status, out: String(err.stdout || '') };
    }
  };

  await test('Installed-app detection works without a config file and creatableConfigPaths never guesses Antigravity', () => {
    const h = path.join(TMP, 'detect-home');
    const e = { APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local') };
    const o = { home: h, env: e, platform: 'win32' };
    assert.deepStrictEqual(installer.detectInstalledApps(o), { claude: false, codex: false, antigravity: false });
    fs.mkdirSync(path.join(e.APPDATA, 'Claude'), { recursive: true });
    fs.mkdirSync(path.join(h, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(h, '.gemini', 'antigravity'), { recursive: true });
    assert.deepStrictEqual(installer.detectInstalledApps(o), { claude: true, codex: true, antigravity: true });
    assert.strictEqual(installer.creatableConfigPaths('claude', o)[0], path.join(e.APPDATA, 'Claude', 'claude_desktop_config.json'));
    assert.strictEqual(installer.creatableConfigPaths('codex', o)[0], path.join(h, '.codex', 'config.toml'));
    assert.deepStrictEqual(installer.creatableConfigPaths('antigravity', o), [], 'unknown location: do not guess');
  });

  await test('--auto on a machine with nothing installed changes nothing and says so', () => {
    fs.mkdirSync(autoHome, { recursive: true });
    const r = runAuto();
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(r.out.includes('not installed'));
    assert.deepStrictEqual(fs.readdirSync(autoHome), [], 'no files or folders created');
  });

  await test('--auto configures installed apps (creating missing config files), skips the rest, and is repeatable', () => {
    fs.mkdirSync(path.join(autoEnv.APPDATA, 'Claude'), { recursive: true });
    fs.mkdirSync(path.join(autoHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(autoHome, '.gemini', 'antigravity'), { recursive: true });
    const r1 = runAuto();
    assert.strictEqual(r1.code, 0, r1.out);
    const claudeFile = path.join(autoEnv.APPDATA, 'Claude', 'claude_desktop_config.json');
    const codexFile = path.join(autoHome, '.codex', 'config.toml');
    assert.deepStrictEqual(readJson(claudeFile).mcpServers['mailsocket-claude'].args, [installer.MCP_SERVER_PATH, '--agent', 'Claude']);
    assert.ok(fs.readFileSync(codexFile, 'utf8').includes('[mcp_servers.mailsocket]'));
    assert.ok(/Antigravity\s+installed, config file not found/.test(r1.out), 'Antigravity location is not guessed');
    assert.ok(!fs.existsSync(path.join(autoHome, '.gemini', 'antigravity', 'mcp_config.json')));
    assert.ok(r1.out.includes('quit and reopen'.slice(0, 4)) || /Done\./.test(r1.out));
    const second = runAuto();
    assert.strictEqual(second.code, 0, second.out);
    assert.ok(/Nothing needed changing|already/.test(second.out));
    assert.strictEqual(fs.readdirSync(path.dirname(claudeFile)).filter(n => n.includes('mailsocket-backup')).length, 0, 'a new file needs no backup, an unchanged one none either');
  });

  await test('--auto: an Antigravity config that exists is updated, with a backup of the original', () => {
    const agFile = path.join(autoHome, '.gemini', 'antigravity', 'mcp_config.json');
    fs.writeFileSync(agFile, JSON.stringify({ mcpServers: { unity: { command: 'x' } } }));
    const r = runAuto();
    assert.strictEqual(r.code, 0, r.out);
    const saved = readJson(agFile);
    assert.ok(saved.mcpServers.unity && saved.mcpServers['mailsocket-antigravity']);
    assert.strictEqual(fs.readdirSync(path.dirname(agFile)).filter(n => n.includes('mailsocket-backup')).length, 1);
  });

  await test('--auto reports a broken config file as a problem (exit 2) without touching it', () => {
    const claudeFile = path.join(autoEnv.APPDATA, 'Claude', 'claude_desktop_config.json');
    fs.writeFileSync(claudeFile, '{ broken');
    const r = runAuto(['--agent', 'claude']);
    assert.strictEqual(r.code, 2, r.out);
    assert.ok(r.out.includes('Some items need attention'));
    assert.strictEqual(fs.readFileSync(claudeFile, 'utf8'), '{ broken');
  });

  await test('Launchers exist: .bat runs setup + --auto, .command is a bash script with LF endings', () => {
    const bat = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'Setup-Agents.bat'), 'utf8');
    assert.ok(bat.includes('setup-agents.js --auto') && bat.includes('setup.js') && /where node/.test(bat));
    const cmd = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'Setup-Agents.command'), 'utf8');
    assert.ok(cmd.startsWith('#!/bin/bash\n'));
    assert.ok(!cmd.includes('\r'), 'macOS script must use LF line endings');
    assert.ok(cmd.includes('setup-agents.js --auto'));
    const ps1 = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'Setup-Agents.ps1'), 'utf8');
    assert.ok(ps1.includes('setup-agents.js --auto'));
  });

  // ─── Dashboard builds itself when missing or outdated ──────────
  const { ensureClientBuild, isBuildCurrent } = require('../src/service/ClientBuilder');
  const mkClient = (name) => {
    const root = path.join(TMP, name);
    fs.mkdirSync(path.join(root, 'client', 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'client', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'client', 'package.json'), '{"name":"c"}');
    fs.writeFileSync(path.join(root, 'client', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(root, 'client', 'src', 'App.tsx'), 'v1');
    return root;
  };
  // Fake "npm run build -- --outDir <dir>": writes index.html into that folder
  const fakeRun = (calls, { fail = false } = {}) => async (cmd, args, cwd) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    if (fail) return { code: 1, output: 'tsc error TS2322' };
    if (args[0] === 'run') {
      const out = path.join(cwd, args[args.indexOf('--outDir') + 1]);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'index.html'), '<html>built</html>');
    }
    return { code: 0, output: '' };
  };
  const quiet = { log() {}, warn() {} };

  await test('Dashboard: no build -> built; same sources -> current (no rebuild); changed sources -> rebuilt', async () => {
    const root = mkClient('ui1');
    const calls = [];
    const run = fakeRun(calls);
    assert.strictEqual((await ensureClientBuild({ root, run, log: quiet })).status, 'built');
    assert.ok(fs.existsSync(path.join(root, 'client', 'dist', 'index.html')));
    assert.strictEqual(isBuildCurrent(path.join(root, 'client')), true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual((await ensureClientBuild({ root, run, log: quiet })).status, 'current');
    assert.strictEqual(calls.length, 1, 'no build when nothing changed');
    fs.writeFileSync(path.join(root, 'client', 'src', 'App.tsx'), 'v2');
    assert.strictEqual(isBuildCurrent(path.join(root, 'client')), false);
    assert.strictEqual((await ensureClientBuild({ root, run, log: quiet })).status, 'built');
    assert.strictEqual(calls.length, 2);
    assert.ok(!fs.existsSync(path.join(root, 'client', 'dist-next')) && !fs.existsSync(path.join(root, 'client', 'dist-old')), 'temp folders cleaned up');
    assert.ok(!fs.existsSync(path.join(root, 'client', '.build.lock')), 'lock released');
  });

  await test('Dashboard: a failed build keeps the previous dashboard and reports failure', async () => {
    const root = mkClient('ui2');
    await ensureClientBuild({ root, run: fakeRun([]), log: quiet });
    fs.writeFileSync(path.join(root, 'client', 'src', 'App.tsx'), 'broken');
    const r = await ensureClientBuild({ root, run: fakeRun([], { fail: true }), log: quiet });
    assert.strictEqual(r.status, 'failed');
    assert.strictEqual(fs.readFileSync(path.join(root, 'client', 'dist', 'index.html'), 'utf8'), '<html>built</html>', 'old build still served');
    assert.ok(!fs.existsSync(path.join(root, 'client', 'dist-next')));
  });

  await test('Dashboard: dependencies are installed first when node_modules is missing; opt-out and missing sources are skipped', async () => {
    const root = mkClient('ui3');
    fs.rmSync(path.join(root, 'client', 'node_modules'), { recursive: true });
    const calls = [];
    await ensureClientBuild({ root, run: fakeRun(calls), log: quiet });
    assert.ok(calls[0].startsWith('npm install') && calls[1].startsWith('npm run build -- --outDir dist-next'), calls.join(' | '));
    const off = await ensureClientBuild({ root: mkClient('ui4'), run: fakeRun([]), log: quiet, env: { MAILSOCKET_NO_AUTOBUILD: '1' } });
    assert.strictEqual(off.status, 'skipped');
    const none = await ensureClientBuild({ root: path.join(TMP, 'no-client'), run: fakeRun([]), log: quiet });
    assert.strictEqual(none.status, 'skipped');
  });

  await test('Dashboard: a second process does not build at the same time (busy), a dead process\'s lock is taken over', async () => {
    const root = mkClient('ui5');
    const lock = path.join(root, 'client', '.build.lock');
    fs.writeFileSync(lock, String(process.pid)); // held by a live process (this one)
    assert.strictEqual((await ensureClientBuild({ root, run: fakeRun([]), log: quiet })).status, 'busy');
    fs.writeFileSync(lock, '999999'); // pid that does not exist
    assert.strictEqual((await ensureClientBuild({ root, run: fakeRun([]), log: quiet })).status, 'built');
  });

  await test('Broker placeholder page says the dashboard is being built and reloads itself', async () => {
    const [pWs, pHttp] = await getFreePorts(2);
    const b = new EventBroker({
      port: pWs, httpPort: pHttp, authToken: TOKEN, heartbeatIntervalMs: 60000,
      registryPath: path.join(TMP, 'r2.json'), logFilePath: path.join(TMP, 'a2.jsonl'), usageStoragePath: path.join(TMP, 'u2.json'),
      localConfigPath: path.join(TMP, 'l2.json'), projectsRoot: TMP, projectList: [], configPath: path.join(TMP, 'agents2.json')
    });
    b.distPath = path.join(TMP, 'no-dist-here');
    await b.start();
    try {
      const get = () => new Promise((resolve) => http.get({ host: '127.0.0.1', port: pHttp, path: '/' }, (res) => {
        let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve(d));
      }));
      b.setClientBuildState('building');
      const building = await get();
      assert.ok(/being built/.test(building) && /http-equiv="refresh"/.test(building));
      b.setClientBuildState('failed', 'tsc error <script>');
      const failed = await get();
      assert.ok(/could not be built/.test(failed) && !/<script>/.test(failed) && !/http-equiv="refresh"/.test(failed));
    } finally {
      await b.stop();
    }
  });

  await test('BT-16: POST /api/setup/agents/apply & GET /api/setup/agents security, needsSetup, current, and idempotency', async () => {
    const setupRoot = fs.mkdtempSync(path.join(TMP, 'bt16-broker-'));
    const setupHome = path.join(setupRoot, 'home');
    const setupEnv = {
      APPDATA: path.join(setupHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(setupHome, 'AppData', 'Local')
    };
    const claudeDir = process.platform === 'win32'
      ? path.join(setupEnv.APPDATA, 'Claude')
      : process.platform === 'darwin'
        ? path.join(setupHome, 'Library', 'Application Support', 'Claude')
        : path.join(setupHome, '.config', 'Claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, 'claude_desktop_config.json');
    // Pre-seed Claude config pointing at ANOTHER install so `current` must be false and `needsSetup` must be true
    fs.writeFileSync(claudeFile, JSON.stringify({
      mcpServers: {
        'mailsocket-claude': { command: 'node', args: [path.join(setupRoot, 'other', 'src', 'mcp', 'McpServer.js'), '--agent', 'Claude'] }
      }
    }), 'utf8');

    const [portWs10, portHttp10] = await getFreePorts(2); // allocated right before use and reserved across test runs
    const pWs = portWs10;
    const pHttp = portHttp10;
    const b = new EventBroker({
      port: pWs,
      httpPort: pHttp,
      authToken: 'bt16-secret-token',
      projectRoot: setupRoot,
      agentSetup: {
        home: setupHome,
        env: setupEnv,
        platform: process.platform,
        runClaude: () => ({ found: false, status: 1, output: '' })
      }
    });
    await b.start();
    try {
      const basePort = b.httpPort;
      const reqSetup = (method, urlPath, { token = 'bt16-secret-token', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({
          hostname: '127.0.0.1',
          port: basePort,
          path: urlPath,
          method,
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...headers
          }
        }, (res) => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => {
            try { resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} }); }
            catch (_) { resolve({ status: res.statusCode, body: raw }); }
          });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });

      // 1. GET /api/setup/agents: needsSetup=true, current=false for stale install
      const g1 = await reqSetup('GET', '/api/setup/agents');
      assert.strictEqual(g1.status, 200);
      assert.strictEqual(g1.body.needsSetup, true);
      const claudeInfo1 = g1.body.agents.find(a => a.key === 'claude');
      assert.ok(claudeInfo1 && claudeInfo1.files[0].current === false, 'stale install has current=false');

      // 2. Security: no token -> 401; X-Forwarded-For -> 403; foreign Origin -> 403
      const noTok = await reqSetup('POST', '/api/setup/agents/apply', { token: null, headers: { Origin: `http://127.0.0.1:${basePort}` }, body: {} });
      assert.strictEqual(noTok.status, 401);
      const xff = await reqSetup('POST', '/api/setup/agents/apply', { headers: { Origin: `http://127.0.0.1:${basePort}`, 'X-Forwarded-For': '203.0.113.5' }, body: {} });
      assert.strictEqual(xff.status, 403);
      const foreign = await reqSetup('POST', '/api/setup/agents/apply', { headers: { Origin: 'https://evil.example' }, body: {} });
      assert.strictEqual(foreign.status, 403);

      // 3. Apply succeeds and updates temp home config
      const a1 = await reqSetup('POST', '/api/setup/agents/apply', { headers: { Origin: `http://127.0.0.1:${basePort}` }, body: {} });
      assert.strictEqual(a1.status, 200);
      const claudeRes1 = a1.body.agents.find(a => a.key === 'claude');
      assert.strictEqual(claudeRes1.state, 'configured');

      // 4. Second call reports already set up
      const a2 = await reqSetup('POST', '/api/setup/agents/apply', { headers: { Origin: `http://127.0.0.1:${basePort}` }, body: {} });
      assert.strictEqual(a2.status, 200);
      const claudeRes2 = a2.body.agents.find(a => a.key === 'claude');
      assert.strictEqual(claudeRes2.state, 'already');

      // 5. GET /api/setup/agents now has claude removed from unconfigured and current=true
      const g2 = await reqSetup('GET', '/api/setup/agents');
      assert.strictEqual(g2.status, 200);
      assert.ok(!g2.body.unconfigured.some(u => u.key === 'claude'), 'claude no longer unconfigured');
      const claudeInfo2 = g2.body.agents.find(a => a.key === 'claude');
      assert.strictEqual(claudeInfo2.files[0].current, true);
    } finally {
      await b.stop();
    }
  });

  console.log('\n===================================================================');
  console.log(`PROJECT SETUP SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('===================================================================');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(`Fatal: ${err.stack || err.message}`);
  process.exit(1);
});
