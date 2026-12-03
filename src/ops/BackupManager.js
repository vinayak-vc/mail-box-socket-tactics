const fs = require('fs');
const path = require('path');
const { withFileLockSync } = require('../domain/FileLock');

function formatTimestamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-');
}

function getBackupBase(rootDir, projectId) {
  return path.join(rootDir, 'data', 'backups', projectId);
}

function backupProject(projectDef, { rootDir, keep = 14, timestamp = formatTimestamp() } = {}) {
  const base = getBackupBase(rootDir, projectDef.id);
  const dest = path.join(base, timestamp);
  fs.mkdirSync(dest, { recursive: true });

  const files = [
    { src: projectDef.mailboxPath, name: 'MAILBOX.md' },
    { src: projectDef.boardPath, name: 'board.json' },
    { src: projectDef.statePath, name: 'mailbox_state.json' }
  ];

  const copied = [];
  for (const f of files) {
    if (f.src && fs.existsSync(f.src)) {
      withFileLockSync(f.src, () => {
        fs.copyFileSync(f.src, path.join(dest, f.name));
      });
      copied.push(f.name);
    }
  }

  // Rotate: keep only the latest `keep` snapshots
  const all = listBackups(projectDef.id, { rootDir });
  if (all.length > keep) {
    for (const oldTs of all.slice(keep)) {
      fs.rmSync(path.join(base, oldTs), { recursive: true, force: true });
    }
  }

  return { projectId: projectDef.id, timestamp, path: dest, files: copied };
}

function listBackups(projectId, { rootDir } = {}) {
  const base = getBackupBase(rootDir, projectId);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort()
    .reverse();
}

function restoreProject(projectDef, { rootDir, at = null, confirm = false } = {}) {
  if (!at) {
    return { listed: true, projectId: projectDef.id, snapshots: listBackups(projectDef.id, { rootDir }) };
  }
  if (!confirm) {
    throw new Error('Restore requires --confirm flag to overwrite existing project files.');
  }

  if (typeof at !== 'string' || !at || at.includes('..') || at.includes('/') || at.includes('\\') || path.basename(at) !== at) {
    throw new Error(`Invalid backup timestamp '${at}'.`);
  }

  const base = path.resolve(getBackupBase(rootDir, projectDef.id));
  const srcDir = path.resolve(base, at);
  if (!srcDir.startsWith(base + path.sep) || !fs.existsSync(srcDir)) {
    throw new Error(`Backup snapshot '${at}' not found for project '${projectDef.id}'.`);
  }

  const files = [
    { dest: projectDef.mailboxPath, name: 'MAILBOX.md' },
    { dest: projectDef.boardPath, name: 'board.json' },
    { dest: projectDef.statePath, name: 'mailbox_state.json' }
  ];

  // Read snapshot contents before pre-restore backup (which may rotate out the oldest snapshot)
  const staged = [];
  for (const f of files) {
    const src = path.join(srcDir, f.name);
    if (f.dest && fs.existsSync(src)) {
      staged.push({ dest: f.dest, name: f.name, data: fs.readFileSync(src) });
    }
  }

  // Snapshot current state before overwriting
  const preBackup = backupProject(projectDef, { rootDir });

  const restored = [];
  for (const item of staged) {
    fs.mkdirSync(path.dirname(item.dest), { recursive: true });
    withFileLockSync(item.dest, () => {
      fs.writeFileSync(item.dest, item.data);
    });
    restored.push(item.name);
  }

  if (restored.length === 0) {
    throw new Error(`No files were restored from snapshot '${at}' for project '${projectDef.id}'.`);
  }

  console.log(`[BackupManager] Restored ${restored.length} file(s) for '${projectDef.id}' from '${at}'. Restart the broker to reload state.`);
  return { restored: true, projectId: projectDef.id, at, preBackupTimestamp: preBackup.timestamp, files: restored, note: 'Restart the broker to reload state.' };
}

module.exports = { backupProject, listBackups, restoreProject };
