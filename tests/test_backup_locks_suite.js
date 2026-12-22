/**
 * test_backup_locks_suite.js
 * Backups take the project locks (mailbox -> state -> board), are written atomically via "<dest>.partial",
 * carry a manifest with the project uuid, and a restore refuses a snapshot of a different project.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { backupProject, listBackups, restoreProject } = require('../src/ops/BackupManager');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-backup-'));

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

// Creates a small project with all three files under its own temp folder
function makeProject(id, extra = {}) {
  const dir = path.join(TMP, id);
  fs.mkdirSync(dir, { recursive: true });
  const def = {
    id,
    name: id.toUpperCase(),
    mailboxPath: path.join(dir, 'MAILBOX.md'),
    statePath: path.join(dir, 'mailbox_state.json'),
    boardPath: path.join(dir, 'board.json'),
    ...extra
  };
  fs.writeFileSync(def.mailboxPath, 'mailbox-v1');
  fs.writeFileSync(def.statePath, '{"v":1}');
  fs.writeFileSync(def.boardPath, '{"tasks":[]}');
  return { def, rootDir: dir };
}

(async () => {
  await test('A writer holding the state lock makes the backup wait, and the snapshot is consistent', async () => {
    const { def, rootDir } = makeProject('lockwait');
    const ready = path.join(rootDir, 'writer.ready');
    // Child process: hold the state lock, write a half-done state, wait, then finish the write
    const script = `
      const fs = require('fs');
      const { withFileLockSync } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'domain', 'FileLock'))});
      const [statePath, ready] = process.argv.slice(1);
      withFileLockSync(statePath, () => {
        fs.writeFileSync(statePath, 'HALF-WRITTEN');
        fs.writeFileSync(ready, '1');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
        fs.writeFileSync(statePath, '{"v":2}');
      });
    `;
    const child = spawn(process.execPath, ['-e', script, def.statePath, ready], { stdio: 'inherit' });
    const exited = new Promise(r => child.on('exit', r));
    // Wait until the writer holds the lock
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) throw new Error('writer did not start');
      await new Promise(r => setTimeout(r, 10));
    }
    const t0 = Date.now();
    const res = backupProject(def, { rootDir });
    const waited = Date.now() - t0;
    await exited;
    assert.ok(waited >= 300, `backup should wait for the writer (waited ${waited} ms)`);
    assert.strictEqual(fs.readFileSync(path.join(res.path, 'mailbox_state.json'), 'utf8'), '{"v":2}', 'snapshot must hold the finished write');
  });

  await test('A failed backup leaves nothing listed and no .partial folder', () => {
    const { def, rootDir } = makeProject('failing');
    // Make the board path a folder so copying it fails half-way through the backup
    fs.rmSync(def.boardPath);
    fs.mkdirSync(def.boardPath);
    assert.throws(() => backupProject(def, { rootDir, timestamp: '2026-12-01T00-00-00-000Z' }));
    assert.deepStrictEqual(listBackups(def.id, { rootDir }), []);
    const base = path.join(rootDir, 'data', 'backups', def.id);
    const leftovers = fs.existsSync(base) ? fs.readdirSync(base) : [];
    assert.deepStrictEqual(leftovers, [], `nothing should be left behind, found: ${leftovers.join(', ')}`);
  });

  await test('Manifest records project id, uuid, name and files; .partial folders are not listed', () => {
    const { def, rootDir } = makeProject('manifest', { uuid: 'uuid-aaa' });
    const res = backupProject(def, { rootDir, timestamp: '2026-12-02T00-00-00-000Z' });
    const m = JSON.parse(fs.readFileSync(path.join(res.path, 'manifest.json'), 'utf8'));
    assert.strictEqual(m.projectId, 'manifest');
    assert.strictEqual(m.projectUuid, 'uuid-aaa');
    assert.strictEqual(m.name, 'MANIFEST');
    assert.ok(m.createdAt);
    assert.deepStrictEqual(m.files.sort(), ['MAILBOX.md', 'board.json', 'mailbox_state.json']);
    fs.mkdirSync(path.join(rootDir, 'data', 'backups', def.id, '2026-12-03T00-00-00-000Z.partial'));
    assert.deepStrictEqual(listBackups(def.id, { rootDir }), ['2026-12-02T00-00-00-000Z']);
    // A project without a uuid writes null
    const { def: d2, rootDir: r2 } = makeProject('nouuid');
    const res2 = backupProject(d2, { rootDir: r2 });
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(res2.path, 'manifest.json'), 'utf8')).projectUuid, null);
  });

  await test('Restore refuses a backup of a different project with the same name, and changes nothing', () => {
    const { def, rootDir } = makeProject('mismatch', { uuid: 'uuid-old' });
    backupProject(def, { rootDir, timestamp: '2026-12-04T00-00-00-000Z' });
    // The project was deleted and re-created with the same id: new uuid, new content
    const newDef = { ...def, uuid: 'uuid-new' };
    fs.writeFileSync(def.mailboxPath, 'mailbox-new');
    const before = listBackups(def.id, { rootDir });
    assert.throws(
      () => restoreProject(newDef, { rootDir, at: '2026-12-04T00-00-00-000Z', confirm: true }),
      /different project with the same name.*Nothing was changed/
    );
    assert.strictEqual(fs.readFileSync(def.mailboxPath, 'utf8'), 'mailbox-new');
    assert.deepStrictEqual(listBackups(def.id, { rootDir }), before, 'no pre-restore backup should be taken');
  });

  await test('An old snapshot without a manifest still restores (and takes a pre-restore backup)', () => {
    const { def, rootDir } = makeProject('legacy', { uuid: 'uuid-x' });
    const snap = path.join(rootDir, 'data', 'backups', def.id, '2025-01-01T00-00-00-000Z');
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'MAILBOX.md'), 'mailbox-old');
    fs.writeFileSync(path.join(snap, 'mailbox_state.json'), '{"v":0}');
    const res = restoreProject(def, { rootDir, at: '2025-01-01T00-00-00-000Z', confirm: true });
    assert.strictEqual(res.restored, true);
    assert.strictEqual(fs.readFileSync(def.mailboxPath, 'utf8'), 'mailbox-old');
    assert.strictEqual(fs.readFileSync(def.statePath, 'utf8'), '{"v":0}');
    assert.strictEqual(fs.readFileSync(def.boardPath, 'utf8'), '{"tasks":[]}', 'files missing from the snapshot are left alone');
    assert.ok(listBackups(def.id, { rootDir }).includes(res.preBackupTimestamp));
    // No lock files are left behind
    const locks = fs.readdirSync(path.dirname(def.mailboxPath)).filter(n => n.endsWith('.lock'));
    assert.deepStrictEqual(locks, []);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
