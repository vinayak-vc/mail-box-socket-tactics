/**
 * test_packaged_suite.js  (BT-28)
 * Agent setup, Claude Code setup and doctor in a FAKE packaged layout (MAILSOCKET_PACKAGED=1 + a temp home folder).
 * Development mode must stay exactly as before.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-pkg-'));
const HOME = path.join(TMP, 'MailSocketHome');
fs.mkdirSync(path.join(HOME, 'config'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'data'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'config', '.env'), 'MAILBOX_AUTH_TOKEN=' + 'a'.repeat(40) + '\nMAILBOX_TOKEN_CLAUDE=' + 'c'.repeat(40) + '\nMAILBOX_TOKEN_CODEX=' + 'd'.repeat(40) + '\n');
const LAUNCHER = path.join(HOME, 'mcp', 'launch.js');

let passed = 0; let failed = 0;
async function test(name, fn) {
  const saved = { P: process.env.MAILSOCKET_PACKAGED, H: process.env.MAILSOCKET_HOME };
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
  finally {
    for (const [k, v] of [['MAILSOCKET_PACKAGED', saved.P], ['MAILSOCKET_HOME', saved.H]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const packaged = () => { process.env.MAILSOCKET_PACKAGED = '1'; process.env.MAILSOCKET_HOME = HOME; };

(async () => {
  console.log('RUNNING PACKAGED-APP SUITE (BT-28)\n');
  const I = require('../src/setup/AgentConfigInstaller');

  await test('Packaged: the agent entry runs the app binary in node mode through the stable launcher in the home folder', () => {
    packaged();
    const e = I.buildServerEntry({ agent: 'Claude' });
    assert.strictEqual(e.command, process.execPath);
    assert.deepStrictEqual(e.args, [LAUNCHER, '--agent', 'Claude']);
    assert.strictEqual(e.env.ELECTRON_RUN_AS_NODE, '1');
    assert.strictEqual(e.env.MAILSOCKET_HOME, HOME);
    assert.strictEqual(e.env.MAILBOX_TOKEN_CLAUDE, 'c'.repeat(40), 'per-agent token comes from the HOME .env');
    assert.ok(!e.args.join(' ').includes(path.join('src', 'mcp')), 'no repo path in a packaged entry');
  });

  await test('Development mode is unchanged: node + <repo>/src/mcp/McpServer.js', () => {
    delete process.env.MAILSOCKET_PACKAGED; delete process.env.MAILSOCKET_HOME;
    const e = I.buildServerEntry({ agent: 'Codex' });
    assert.strictEqual(e.command, 'node');
    assert.strictEqual(e.args[0], I.MCP_SERVER_PATH);
    assert.ok(!e.env || (!e.env.ELECTRON_RUN_AS_NODE && !e.env.MAILSOCKET_HOME));
    // a custom projectRoot is always the plain form, even in a packaged process
    packaged();
    assert.strictEqual(I.buildServerEntry({ agent: 'Codex', projectRoot: path.join(TMP, 'other') }).command, 'node');
  });

  await test('Claude Desktop config: added, then unchanged; an old dev entry, an old/moved app path and a stale launcher are reported as not current and fixed', () => {
    packaged();
    const file = path.join(TMP, 'claude_desktop_config.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, theme: 'dark' }));
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'claude', file }).action, 'added');
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'claude', file, dryRun: true }).action, 'unchanged', 'current');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(saved.mcpServers.other && saved.theme === 'dark', 'other settings kept');
    assert.strictEqual(saved.mcpServers['mailsocket-claude'].command, process.execPath);
    // old development entry
    saved.mcpServers['mailsocket-claude'] = { command: 'node', args: [I.MCP_SERVER_PATH, '--agent', 'Claude'] };
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'claude', file, dryRun: true }).action, 'updated');
    // entry that points at an old version folder (not the stable launcher)
    saved.mcpServers['mailsocket-claude'] = { command: process.execPath, args: [path.join(HOME, 'mcp', '1.0.0', 'src', 'mcp', 'McpServer.js'), '--agent', 'Claude'], env: I.buildServerEntry({ agent: 'Claude' }).env };
    fs.writeFileSync(file, JSON.stringify(saved));
    const fixed = I.applyAgentConfig({ agentKey: 'claude', file });
    assert.strictEqual(fixed.action, 'updated');
    assert.ok(fixed.backup && fs.existsSync(fixed.backup), 'backup made');
    // the app was moved/reinstalled somewhere else
    saved.mcpServers['mailsocket-claude'] = { ...JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['mailsocket-claude'], command: path.join(TMP, 'Old Location', 'MailSocket.exe') };
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'claude', file, dryRun: true }).action, 'updated', 'moved app is not current');
  });

  await test('Codex TOML: packaged block has the app binary, the launcher and the node-mode env; second apply is unchanged', () => {
    packaged();
    const file = path.join(TMP, 'config.toml');
    fs.writeFileSync(file, 'model = "x"\n');
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'codex', file }).action, 'added');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(process.execPath.replace(/\\/g, '/')) && text.includes('launch.js') && text.includes('ELECTRON_RUN_AS_NODE'));
    assert.ok(text.includes('model = "x"'));
    assert.strictEqual(I.applyAgentConfig({ agentKey: 'codex', file }).action, 'unchanged');
  });

  await test('Claude Code (CLI) setup: packaged command carries the launcher; an entry for a different binary is replaced', async () => {
    packaged();
    const { runAutoSetup } = require('../src/setup/AutoSetup');
    const calls = [];
    const fake = (existingOutput) => async (args) => {
      calls.push(args);
      if (args[0] === '--version') return { found: true, status: 0, output: '1.0' };
      if (args[0] === 'mcp' && args[1] === 'get') return existingOutput ? { found: true, status: 0, output: existingOutput } : { found: true, status: 1, output: 'No MCP server found' };
      return { found: true, status: 0, output: 'ok' };
    };
    let r = await runAutoSetup({ apply: true, claudeCode: true, agents: ['claude'], installerOptions: { home: path.join(TMP, 'nohome'), env: {}, platform: 'linux' }, runClaude: fake(null) });
    const add = calls.find(c => c[0] === 'mcp' && c[1] === 'add');
    assert.ok(add, 'claude mcp add called');
    assert.ok(add.includes(process.execPath) && add.includes(LAUNCHER) && add.includes('ELECTRON_RUN_AS_NODE=1'), add.join(' '));
    assert.ok(!add.includes('node'), 'no plain node in the packaged command');
    calls.length = 0;
    await runAutoSetup({ apply: true, claudeCode: true, agents: ['claude'], installerOptions: { home: path.join(TMP, 'nohome'), env: {}, platform: 'linux' }, runClaude: fake(`mailsocket-claude: ${process.execPath} ${LAUNCHER} --agent Claude`) });
    assert.ok(!calls.some(c => c[1] === 'add'), 'a current entry is left alone');
    calls.length = 0;
    await runAutoSetup({ apply: true, claudeCode: true, agents: ['claude'], installerOptions: { home: path.join(TMP, 'nohome'), env: {}, platform: 'linux' }, runClaude: fake(`mailsocket-claude: C:\\old\\MailSocket.exe ${LAUNCHER} --agent Claude`) });
    assert.ok(calls.some(c => c[1] === 'remove') && calls.some(c => c[1] === 'add'), 'stale entry removed and re-added');
  });

  await test('Doctor in a fake packaged layout reports mode, home, version, channel, last update check and the launcher copy', async () => {
    packaged();
    const { runDoctor } = require('../src/ops/Doctor');
    const root = path.join(TMP, 'doctor-root');
    fs.mkdirSync(path.join(root, 'config'), { recursive: true }); fs.mkdirSync(path.join(root, 'data'), { recursive: true }); fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    fs.writeFileSync(path.join(root, 'config', 'default.json'), '{"projects":{}}');
    fs.writeFileSync(path.join(root, 'config', 'update.json'), JSON.stringify({ baseUrl: 'https://u.example.com/ms', channel: 'staging', keys: [{ keyId: 'k1', publicKeyPem: 'x' }] }));
    const get = async (id) => (await runDoctor({ rootDir: root, env: { MAILBOX_AUTH_TOKEN: 'z'.repeat(40) } })).checks.find(c => c.id === id);
    let app = await get('app');
    assert.match(app.message, /Packaged app, version 1\.2\.3; update channel 'staging' \(updater configured\)/);
    assert.match((await get('home')).message, /packaged app/);
    assert.strictEqual((await get('mcp_launcher')).status, 'warn', 'launcher missing');
    fs.mkdirSync(path.join(root, 'mcp'), { recursive: true });
    fs.writeFileSync(path.join(root, 'mcp', 'launch.js'), '//'); fs.writeFileSync(path.join(root, 'mcp', 'current.json'), JSON.stringify({ version: '1.2.3' }));
    assert.strictEqual((await get('mcp_launcher')).status, 'pass');
    fs.writeFileSync(path.join(root, 'mcp', 'current.json'), JSON.stringify({ version: '1.0.0' }));
    assert.strictEqual((await get('mcp_launcher')).status, 'warn', 'launcher copy of an older version');
    assert.match((await get('update_check')).message, /No update check/);
    fs.mkdirSync(path.join(root, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(root, 'updates', 'last-check.json'), JSON.stringify({ at: '2026-12-11T10:00:00Z', status: 'rejected', reason: 'signature: bad signature' }));
    const uc = await get('update_check');
    assert.strictEqual(uc.status, 'warn'); assert.match(uc.message, /rejected/);
    delete process.env.MAILSOCKET_PACKAGED;
    app = await get('app');
    assert.match(app.message, /Development \(source\) mode/);
    assert.strictEqual(await get('mcp_launcher'), undefined, 'no launcher check in dev mode');
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ok */ }
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
