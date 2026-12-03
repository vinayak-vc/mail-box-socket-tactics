/**
 * test_doctor_suite.js
 * Tests for npm run doctor (BT-2) using temp folders only.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDoctor, formatDoctorReport } = require('../src/ops/Doctor');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-doctor-'));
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

async function run() {
  console.log('===================================================================');
  console.log('   MAILSOCKETTACTICS DOCTOR TEST SUITE                             ');
  console.log('===================================================================');

  await test('Healthy temp environment passes and never prints the auth token', async () => {
    const dir = path.join(TMP, 'healthy');
    const mb = path.join(dir, 'data', 'MAILBOX.md');
    fs.mkdirSync(path.dirname(mb), { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(mb, '## [MSG-001] C -> A | 2026-12-03 10:00 | OPEN\nHi\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'MailboxPostSocket.ps1'), '# ps1\n');

    const secret = 'super-secret-doctor-token-9999';
    const res = await runDoctor({
      rootDir: dir,
      env: { MAILBOX_AUTH_TOKEN: secret },
      nodeVersion: '20.11.0',
      checkPort: async () => true,
      projectConfig: {
        projects: {
          demo: { name: 'Demo', mailboxPath: mb, mutexName: 'Global\\Demo', headerFormat: 'tel' }
        }
      },
      agentConfigs: [{ key: 'claude', label: 'Claude Desktop', files: [{ path: 'x', exists: true, installed: true, invalid: false }] }],
      installedApps: [{ key: 'claude', label: 'Claude Desktop', installed: true }],
      mcpProcesses: ['Claude', 'Codex'],
      psCheck: async () => true
    });

    assert.strictEqual(res.ok, true, 'should be healthy');
    const report = formatDoctorReport(res);
    assert.ok(!report.includes(secret), 'report must never contain the token');
  });

  await test('Missing/placeholder token, missing mailbox, shared mutex, and old Node fail', async () => {
    const dir = path.join(TMP, 'unhealthy');
    fs.mkdirSync(dir, { recursive: true });
    const res = await runDoctor({
      rootDir: dir,
      env: { MAILBOX_AUTH_TOKEN: 'changeme' },
      nodeVersion: '16.0.0',
      checkPort: async () => false,
      projectConfig: {
        projects: {
          p1: { name: 'P1', mailboxPath: path.join(dir, 'missing1.md'), mutexName: 'Global\\Same' },
          p2: { name: 'P2', mailboxPath: path.join(dir, 'missing2.md'), mutexName: 'Global\\Same' }
        }
      },
      agentConfigs: [{ key: 'codex', label: 'Codex', files: [{ path: 'x', exists: true, installed: false, invalid: false }] }],
      installedApps: [{ key: 'codex', label: 'Codex', installed: true }],
      mcpProcesses: ['Claude', 'Claude']
    });

    assert.strictEqual(res.ok, false, 'should be unhealthy');
    const ids = new Map(res.checks.map(c => [c.id, c.status]));
    assert.strictEqual(ids.get('auth_token'), 'fail');
    assert.strictEqual(ids.get('node_version'), 'fail');
    assert.strictEqual(ids.get('ports'), 'warn');
    assert.strictEqual(ids.get('mutex_p2'), 'fail');
    assert.strictEqual(ids.get('mailbox_p1'), 'fail');
    assert.strictEqual(ids.get('agent_configs'), 'warn');
    assert.strictEqual(ids.get('duplicate_mcp'), 'warn');
  });

  await test('Stale lock file from dead PID is warned', async () => {
    const dir = path.join(TMP, 'locks');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'MailboxPostSocket.ps1'), '# ps1\n');
    fs.writeFileSync(path.join(dataDir, 'board.json.lock'), '999999');

    const res = await runDoctor({
      rootDir: dir,
      env: { MAILBOX_AUTH_TOKEN: 'valid-token-123' },
      checkPort: async () => true,
      projectConfig: { projects: {} },
      agentConfigs: []
    });

    const lockCheck = res.checks.find(c => c.id === 'stale_locks');
    assert.ok(lockCheck && lockCheck.status === 'warn', 'stale lock should warn');
  });

  await test('End-to-end: node scripts/doctor.js --root <temp> reports duplicate id, shared mutex, exit 1, and redacts token', () => {
    const { spawnSync } = require('child_process');
    const e2eDir = path.join(TMP, 'e2e');
    const mb1 = path.join(e2eDir, 'data', 'p1.md');
    const mb2 = path.join(e2eDir, 'data', 'p2.md');
    fs.mkdirSync(path.join(e2eDir, 'config'), { recursive: true });
    fs.mkdirSync(path.dirname(mb1), { recursive: true });
    fs.mkdirSync(path.join(e2eDir, 'scripts'), { recursive: true });
    const secret = 'e2e-secret-token-xyz-9876';
    fs.writeFileSync(path.join(e2eDir, 'config', '.env'), `MAILBOX_AUTH_TOKEN=${secret}\n`);
    fs.writeFileSync(path.join(e2eDir, 'config', 'default.json'), JSON.stringify({ broker: {}, projects: {} }));
    fs.writeFileSync(path.join(e2eDir, 'config', 'local.json'), JSON.stringify({
      defaultProject: 'p1',
      projects: {
        p1: { name: 'P1', mailbox: { path: mb1, mutexName: 'Global\\SharedMutex', headerFormat: 'tel' } },
        p2: { name: 'P2', mailbox: { path: mb2, mutexName: 'Global\\SharedMutex', headerFormat: 'tel' } }
      }
    }));
    fs.writeFileSync(mb1, '## [MSG-001] C -> A | 2026-12-03 10:00 | OPEN\na\n## [MSG-001] C -> A | 2026-12-03 10:01 | OPEN\nb\n');
    fs.writeFileSync(mb2, '## [MSG-001] C -> A | 2026-12-03 10:00 | OPEN\nc\n');
    fs.writeFileSync(path.join(e2eDir, 'scripts', 'MailboxPostSocket.ps1'), 'Write-Output "ok"\n');

    const childEnv = { ...process.env };
    delete childEnv.MAILBOX_AUTH_TOKEN;
    const proc = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/doctor.js'), '--root', e2eDir], {
      encoding: 'utf8',
      env: childEnv
    });
    assert.strictEqual(proc.status, 1, `expected exit 1, got ${proc.status}\n${proc.stdout}`);
    assert.ok(proc.stdout.includes('[PASS] MAILBOX_AUTH_TOKEN is set (redacted).'), proc.stdout);
    assert.ok(proc.stdout.includes("[FAIL] Projects 'p1' and 'p2' share mutexName 'Global\\SharedMutex'."), proc.stdout);
    assert.ok(proc.stdout.includes("[WARN] Project 'p1' has duplicate message id MSG-001."), proc.stdout);
    assert.ok(!proc.stdout.includes(secret), 'token must never appear in stdout');
  });

  console.log('\n===================================================================');
  console.log(`DOCTOR SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('===================================================================');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
