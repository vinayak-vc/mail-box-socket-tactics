/**
 * test_doctor_team_suite.js
 * Phase 5 spec test 7: Doctor team checks with an injected probe (no network, temp folders only).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDoctor, formatDoctorReport } = require('../src/ops/Doctor');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-doctor-team-'));
// Fake computer keys: only used to prove they never show up in any Doctor message.
const KEY_A = 'msk_' + 'A'.repeat(32);
const KEY_B = 'msk_' + 'b1'.repeat(16);
const URL = 'https://hostbox.example.ts.net';
const HOST = 'hostbox.example.ts.net';
let passed = 0;
let failed = 0;
let caseNo = 0;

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

/** A fresh home folder; remote = object (written as JSON), string (written raw) or undefined (no file). */
function makeHome(remote) {
  const dir = path.join(TMP, `case${++caseNo}`);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'MAILBOX.md'), '## [MSG-001] C -> A | 2026-12-03 10:00 | OPEN\nHi\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'MailboxPostSocket.ps1'), '# ps1\n');
  if (remote !== undefined) {
    fs.writeFileSync(path.join(dir, 'config', 'remote.json'), typeof remote === 'string' ? remote : JSON.stringify(remote, null, 2));
  }
  return dir;
}

const TEAM = { url: URL, tokens: { Claude: KEY_A, Codex: KEY_B }, projectUuids: { demo: 'uuid-1' } };

/** Runs the Doctor with everything else stubbed; authToken '' means the local token is missing. */
async function doctor(dir, teamProbe, authToken = '') {
  const mb = path.join(dir, 'data', 'MAILBOX.md');
  return runDoctor({
    rootDir: dir,
    env: { MAILBOX_AUTH_TOKEN: authToken },
    nodeVersion: '22.0.0',
    checkPort: async () => true,
    projectConfig: { projects: { demo: { name: 'Demo', mailboxPath: mb, mutexName: 'Global\\DemoTeam', headerFormat: 'tel' } } },
    agentConfigs: [],
    installedApps: [],
    mcpProcesses: [],
    psCheck: async () => true,
    teamProbe
  });
}

const byId = (res, id) => res.checks.find(c => c.id === id);

/** No key, no full URL in any message or fix, nor in the printed report. */
function assertNoSecrets(res) {
  const text = formatDoctorReport(res) + JSON.stringify(res.checks);
  for (const bad of [KEY_A, KEY_B, 'msk_', URL]) assert.ok(!text.includes(bad), `output must not contain ${bad.slice(0, 8)}...`);
}

/** The TeamConfig module is written in parallel: wait a little for it if it is not there yet. */
async function waitForTeamConfig() {
  const file = path.join(__dirname, '..', 'src', 'setup', 'TeamConfig.js');
  for (let i = 0; i < 30 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 2000));
  assert.ok(fs.existsSync(file), 'src/setup/TeamConfig.js is missing');
}

async function run() {
  console.log('===================================================================');
  console.log('   MAILSOCKETTACTICS DOCTOR TEAM CHECKS TEST SUITE                 ');
  console.log('===================================================================');
  await waitForTeamConfig();

  await test('No remote.json: no team checks, the probe is not called, a missing token still fails', async () => {
    let called = false;
    const res = await doctor(makeHome(undefined), async () => { called = true; return { state: 'connected' }; });
    assert.strictEqual(byId(res, 'team'), undefined);
    assert.strictEqual(byId(res, 'team_host'), undefined);
    assert.strictEqual(called, false);
    assert.strictEqual(byId(res, 'auth_token').status, 'fail');
    assert.strictEqual(res.ok, false);
  });

  await test('Connected: team and team_host pass; a missing local token becomes a warning', async () => {
    let got = null;
    const res = await doctor(makeHome(TEAM), async (data) => {
      got = data;
      return { state: 'connected', host: HOST, version: '1.4.0', agents: [{ agent: 'Claude', connectedAs: 'Claude-Laptop', ok: true }], replaced: [] };
    });
    assert.ok(got && got.url === URL && got.tokens.Claude === KEY_A, 'probe receives the saved team data');
    assert.deepStrictEqual(byId(res, 'team'), { id: 'team', status: 'pass', message: `Part of ${HOST}'s team (Claude, Codex).` });
    assert.deepStrictEqual(byId(res, 'team_host'), { id: 'team_host', status: 'pass', message: `Host ${HOST} answered (MailSocket 1.4.0).` });
    const auth = byId(res, 'auth_token');
    assert.strictEqual(auth.status, 'warn');
    assert.ok(auth.message.includes(" (this computer's own board only)"), auth.message);
    assert.strictEqual(res.ok, true, 'joined computer with a missing local token is still healthy');
    // Team checks come right after the app checks.
    const ids = res.checks.map(c => c.id);
    assert.ok(ids.indexOf('team') > ids.indexOf('update_check') && ids.indexOf('team') < ids.indexOf('auth_token'));
    assertNoSecrets(res);
  });

  await test('A set local token still passes on a joined computer', async () => {
    const res = await doctor(makeHome(TEAM), async () => ({ state: 'connected', host: HOST, version: '1.4.0', agents: [], replaced: [] }), 'a-strong-local-token-123');
    assert.strictEqual(byId(res, 'auth_token').status, 'pass');
  });

  await test('Unreachable host: team_host warns with the plain fix', async () => {
    const res = await doctor(makeHome(TEAM), async () => ({ state: 'unreachable', host: HOST, agents: [], replaced: [] }));
    const c = byId(res, 'team_host');
    assert.strictEqual(c.status, 'warn');
    assert.strictEqual(c.message, `Can't reach the host computer (${HOST}) right now.`);
    assert.strictEqual(c.fix, 'Check that the host is on and MailSocket is running there.');
    assertNoSecrets(res);
  });

  await test('Key refused: team_host fails and names the agent', async () => {
    const res = await doctor(makeHome(TEAM), async () => ({
      state: 'key_refused', host: HOST,
      agents: [{ agent: 'Claude', ok: true, connectedAs: 'Claude-Laptop' }, { agent: 'Codex', ok: false, error: 'refused' }], replaced: []
    }));
    const c = byId(res, 'team_host');
    assert.strictEqual(c.status, 'fail');
    assert.strictEqual(c.message, "The host refused this computer's key for Codex.");
    assert.strictEqual(c.fix, 'Ask the host owner for a New key, then paste it in Settings > Team.');
    assert.strictEqual(res.ok, false);
    assertNoSecrets(res);
  });

  await test('Project replaced: team_host warns with the project names', async () => {
    const res = await doctor(makeHome(TEAM), async () => ({ state: 'project_replaced', host: HOST, version: '1.4.0', agents: [], replaced: ['Demo', 'Shop'] }));
    const c = byId(res, 'team_host');
    assert.strictEqual(c.status, 'warn');
    assert.strictEqual(c.message, 'The host replaced or removed: Demo, Shop.');
    assert.strictEqual(c.fix, 'Ask the host owner for a new join text.');
    assertNoSecrets(res);
  });

  await test('Host too old, other errors and a throwing probe give a warning, not a crash', async () => {
    for (const probe of [
      async () => ({ state: 'host_too_old', host: HOST, agents: [], replaced: [] }),
      async () => ({ state: 'error', host: HOST, agents: [], replaced: [] }),
      async () => { throw new Error(`boom ${KEY_A} ${URL}`); }
    ]) {
      const res = await doctor(makeHome(TEAM), probe);
      const c = byId(res, 'team_host');
      assert.strictEqual(c.status, 'warn');
      assert.ok(c.message.includes(HOST), c.message);
      assertNoSecrets(res);
    }
  });

  await test('Damaged remote.json: team fails with the plain fix, no host probe', async () => {
    let called = false;
    const res = await doctor(makeHome('{ not json'), async () => { called = true; return { state: 'connected' }; });
    const c = byId(res, 'team');
    assert.strictEqual(c.status, 'fail');
    assert.ok(c.message.startsWith("This computer's team settings are damaged or incomplete: "), c.message);
    assert.strictEqual(c.fix, 'Open Settings > Team and paste the join text again, or click Leave team.');
    assert.strictEqual(byId(res, 'team_host'), undefined);
    assert.strictEqual(called, false);
    assert.strictEqual(byId(res, 'auth_token').status, 'warn', 'remote.json exists, so the local token check is a warning');
    assertNoSecrets(res);
  });

  await test('remote.json without any computer key: team fails as incomplete', async () => {
    const res = await doctor(makeHome({ url: URL, tokens: {} }), async () => ({ state: 'connected' }));
    const c = byId(res, 'team');
    assert.strictEqual(c.status, 'fail');
    // the file is reported as unusable by TeamConfig.readTeamFile, in plain words
    assert.ok(/no computer key/.test(c.message), c.message);
    assert.strictEqual(byId(res, 'team_host'), undefined);
    assertNoSecrets(res);
  });

  console.log('\n===================================================================');
  console.log(`DOCTOR TEAM SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('===================================================================');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
