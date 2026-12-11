/**
 * test_home_suite.js  (BT-23)
 * MAILSOCKET_HOME: every piece of writable state goes to the home folder, nothing into the repo.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-home-'));
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}
const run = (args, env = {}) => spawnSync(process.execPath, args, {
  cwd: ROOT, encoding: 'utf8', timeout: 60000,
  env: { ...process.env, MAILSOCKET_HOME: HOME, MAILBOX_AUTH_TOKEN: '', ...env }
});
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    e.isDirectory() ? walk(f, out) : out.push(f);
  }
  return out;
};
// repo files that matter for "nothing written": a snapshot of mtime+size of config/ and data/
const snap = () => ['config', 'data', 'Documentation'].flatMap(d => walk(path.join(ROOT, d)))
  .map(f => `${f}|${fs.statSync(f).size}|${fs.statSync(f).mtimeMs}`).sort().join('\n');

(async () => {
  console.log('RUNNING HOME FOLDER SUITE (BT-23)\n');
  const Paths = require('../src/config/Paths');

  await test('Resolver: MAILSOCKET_HOME wins, else repo (dev), packaged uses the platform user-data folder', () => {
    assert.strictEqual(Paths.home({ MAILSOCKET_HOME: HOME }), path.resolve(HOME));
    assert.strictEqual(Paths.homeSource({ MAILSOCKET_HOME: HOME }), 'env');
    assert.strictEqual(Paths.home({}), ROOT);
    assert.strictEqual(Paths.homeSource({}), 'repo');
    assert.strictEqual(Paths.homeSource({ MAILSOCKET_PACKAGED: '1' }), 'packaged');
    assert.strictEqual(Paths.userDataDir('win32', { APPDATA: 'C:\\U\\AppData\\Roaming' }, 'C:\\U'), path.join('C:\\U\\AppData\\Roaming', 'MailSocket'));
    assert.strictEqual(Paths.userDataDir('darwin', {}, '/Users/x'), path.join('/Users/x', 'Library', 'Application Support', 'MailSocket'));
    assert.strictEqual(Paths.userDataDir('linux', {}, '/home/x'), path.join('/home/x', '.config', 'MailSocket'));
    assert.strictEqual(Paths.defaultConfigPath(), path.join(ROOT, 'config', 'default.json'), 'default.json stays with the code');
  });

  await test('First run: ensureHome creates data/, config/ and a .env with random tokens in the home, none in the repo', () => {
    const before = snap();
    const r = run(['-e', "const r=require('./src/config/EnvBootstrap').ensureHome(); console.log(JSON.stringify({c:r.created,p:r.envPath}))"]);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.strictEqual(out.c, true);
    assert.strictEqual(out.p, path.join(HOME, 'config', '.env'));
    const env = fs.readFileSync(out.p, 'utf8');
    assert.match(env, /MAILBOX_AUTH_TOKEN=\S{20,}/);
    assert.match(env, /MAILBOX_TOKEN_CLAUDE=\S{20,}/);
    assert.ok(fs.existsSync(path.join(HOME, 'data')));
    const again = run(['-e', "console.log(require('./src/config/EnvBootstrap').ensureHome().created)"]);
    assert.strictEqual(again.stdout.trim(), 'false', 'second run keeps the file');
    assert.strictEqual(fs.readFileSync(out.p, 'utf8'), env, 'tokens unchanged');
    assert.strictEqual(snap(), before, 'repo untouched');
  });

  await test('Creating a project writes local.json and the managed mailbox into the home, not the repo', () => {
    const before = snap();
    const r = run(['-e', `
      const { createProject } = require('./src/config/ProjectCreator');
      const res = createProject({ name: 'Home Test' });
      console.log(JSON.stringify({ id: res.id, mb: res.def.mailboxPath || res.entry.mailbox.path }));
    `]);
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(fs.existsSync(path.join(HOME, 'config', 'local.json')), 'local.json in home');
    const mb = path.isAbsolute(out.mb) ? out.mb : path.join(HOME, out.mb);
    assert.ok(path.resolve(mb).startsWith(path.resolve(HOME)), `mailbox ${mb} is under the home`);
    assert.ok(fs.existsSync(mb), 'mailbox file exists');
    assert.strictEqual(snap(), before, 'repo untouched');
  });

  await test('Backup writes under <home>/data/backups', () => {
    const before = snap();
    const r = run([path.join('scripts', 'backup.js')]);
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.ok(walk(path.join(HOME, 'data', 'backups')).length > 0, 'backup files in home');
    assert.strictEqual(snap(), before, 'repo untouched');
  });

  await test('Writer, state, board, registry, usage and activity log default into <home>/data; posting uses the home .env', () => {
    const before = snap();
    const r = run(['-e', `
      const Paths = require('./src/config/Paths');
      const StateStore = require('./src/broker/StateStore');
      const BoardDomainService = require('./src/domain/BoardDomainService');
      const AgentRegistry = require('./src/broker/AgentRegistry');
      const UsageDomainService = require('./src/domain/UsageDomainService');
      const ActivityLogger = require('./src/broker/ActivityLogger');
      const out = {
        state: new StateStore().statePath,
        board: new BoardDomainService().storagePath,
        reg: new AgentRegistry().registryPath,
        usage: new UsageDomainService().storagePath,
        log: new ActivityLogger({}).logFilePath,
        mb: Paths.defaultMailboxPath(), cfg: Paths.defaultConfigPath()
      };
      console.log(JSON.stringify(out));
    `]);
    assert.strictEqual(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim().split('\n').pop());
    for (const k of ['state', 'board', 'reg', 'usage', 'log', 'mb']) {
      assert.ok(path.resolve(o[k]).startsWith(path.resolve(HOME)), `${k} -> ${o[k]}`);
    }
    assert.ok(path.resolve(o.cfg).startsWith(ROOT), 'default.json stays in the code');
    assert.strictEqual(snap(), before, 'repo untouched');
  });

  await test('Doctor and setup:agents report the active home', () => {
    const d = run([path.join('scripts', 'doctor.js')]);
    assert.ok(d.stdout.includes(HOME), `doctor output names the home:\n${d.stdout.slice(0, 600)}`);
    const s = run([path.join('scripts', 'setup-agents.js')]);
    assert.ok(s.stdout.includes(`home folder: ${HOME}`), s.stdout.slice(0, 400));
  });

  await test('setup:agents entry carries MAILSOCKET_HOME so the agent MCP server reads the same data', () => {
    const r = run(['-e', "const i=require('./src/setup/AgentConfigInstaller'); console.log(JSON.stringify(i.buildServerEntry({agent:'Claude'}).env||{}))"]);
    assert.strictEqual(JSON.parse(r.stdout.trim()).MAILSOCKET_HOME, path.resolve(HOME));
    const plain = spawnSync(process.execPath, ['-e', "const i=require('./src/setup/AgentConfigInstaller'); console.log(JSON.stringify((i.buildServerEntry({agent:'Claude'}).env||{}).MAILSOCKET_HOME||null))"],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, MAILSOCKET_HOME: '' } });
    assert.strictEqual(plain.stdout.trim(), 'null', 'dev mode entry unchanged');
  });

  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
