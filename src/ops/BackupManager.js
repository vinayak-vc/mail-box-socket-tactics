const fs = require('fs');
const path = require('path');
const { withFileLockSync } = require('../domain/FileLock');

// Note: agent_keys.json is never part of a project backup. Restoring it would bring back removed keys.

const MANIFEST = 'manifest.json';
const PARTIAL = '.partial';

function formatTimestamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-');
}

function getBackupBase(rootDir, projectId) {
  return path.join(rootDir, 'data', 'backups', projectId);
}

/**
 * Runs fn() while holding the mailbox, state and board locks of one project, so a backup or a restore
 * sees (or writes) all three files at one consistent moment.
 *
 * Order is mailbox -> state -> board. Any code that nests these locks must use the same order.
 * (Today MailboxWriter, StateStore and BoardDomainService each take exactly one of these locks,
 * so this nesting cannot deadlock with them.)
 *
 * FileLock is NOT re-entrant: never call backupProject / withProjectLocks from inside fn.
 * A path that is not configured, or whose folder does not exist (so no file can be there), is skipped.
 */
function withProjectLocks(def, fn) {
  const paths = [def.mailboxPath, def.statePath, def.boardPath]
    .filter(p => p && fs.existsSync(path.dirname(p)));
  // Wrap from the inside out so the first path in the list is locked first
  const run = paths.reduceRight((inner, p) => () => withFileLockSync(p, inner), fn);
  return run();
}

function backupProject(projectDef, { rootDir, keep = 14, timestamp = formatTimestamp() } = {}) {
  const base = getBackupBase(rootDir, projectDef.id);
  fs.mkdirSync(base, { recursive: true });

  // Never overwrite an existing snapshot (two backups in the same millisecond): add a counter
  let name = timestamp;
  for (let n = 1; fs.existsSync(path.join(base, name)); n++) name = `${timestamp}-${n}`;
  const dest = path.join(base, name);
  const partial = `${dest}${PARTIAL}`;

  const files = [
    { src: projectDef.mailboxPath, name: 'MAILBOX.md' },
    { src: projectDef.boardPath, name: 'board.json' },
    { src: projectDef.statePath, name: 'mailbox_state.json' }
  ];

  const copied = [];
  try {
    // Copy into "<dest>.partial" first: a half-finished snapshot is never listed or restored
    fs.rmSync(partial, { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true });
    withProjectLocks(projectDef, () => {
      for (const f of files) {
        if (f.src && fs.existsSync(f.src)) {
          fs.copyFileSync(f.src, path.join(partial, f.name));
          copied.push(f.name);
        }
      }
    });
    // The manifest records which project this snapshot belongs to (uuid survives renames, catches same-name copies)
    const manifest = {
      projectId: projectDef.id,
      projectUuid: projectDef.uuid || null,
      name: projectDef.name || projectDef.id,
      createdAt: new Date().toISOString(),
      files: copied
    };
    fs.writeFileSync(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(partial, dest);
  } catch (err) {
    // Leave nothing half-done behind
    try { fs.rmSync(partial, { recursive: true, force: true }); } catch (_) {}
    throw err;
  }

  // Rotate: keep only the latest `keep` snapshots
  const all = listBackups(projectDef.id, { rootDir });
  if (all.length > keep) {
    for (const oldTs of all.slice(keep)) {
      fs.rmSync(path.join(base, oldTs), { recursive: true, force: true });
    }
  }

  return { projectId: projectDef.id, timestamp: name, path: dest, files: copied };
}

function listBackups(projectId, { rootDir } = {}) {
  const base = getBackupBase(rootDir, projectId);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.endsWith(PARTIAL)) // unfinished snapshots are not backups
    .map(e => e.name)
    .sort()
    .reverse();
}

// Returns the snapshot's manifest, or null for older snapshots made before manifests existed
function readManifest(srcDir) {
  const p = path.join(srcDir, MANIFEST);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    throw new Error('This backup is damaged (its manifest.json cannot be read). Nothing was changed.');
  }
}

function restoreProject(projectDef, { rootDir, at = null, confirm = false } = {}) {
  if (!at) {
    return { listed: true, projectId: projectDef.id, snapshots: listBackups(projectDef.id, { rootDir }) };
  }
  if (!confirm) {
    throw new Error('Restore requires --confirm flag to overwrite existing project files.');
  }

  if (typeof at !== 'string' || !at || at.includes('..') || at.includes('/') || at.includes('\\') || path.basename(at) !== at || at.endsWith(PARTIAL)) {
    throw new Error(`Invalid backup timestamp '${at}'.`);
  }

  const base = path.resolve(getBackupBase(rootDir, projectDef.id));
  const srcDir = path.resolve(base, at);
  if (!srcDir.startsWith(base + path.sep) || !fs.existsSync(srcDir)) {
    throw new Error(`Backup snapshot '${at}' not found for project '${projectDef.id}'.`);
  }

  // Refuse a snapshot that belongs to another project that happened to have the same id/name
  const manifest = readManifest(srcDir);
  if (manifest && manifest.projectUuid && projectDef.uuid && manifest.projectUuid !== projectDef.uuid) {
    throw new Error('This backup belongs to a different project with the same name (it was deleted or copied). Nothing was changed.');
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

  if (staged.length === 0) {
    throw new Error(`No files were restored from snapshot '${at}' for project '${projectDef.id}'.`);
  }

  // Snapshot current state before overwriting. This must run BEFORE we take the locks below:
  // backupProject takes the same locks and FileLock is not re-entrant (it would wait on itself).
  const preBackup = backupProject(projectDef, { rootDir });

  // Write all files under one set of locks so nobody sees a half-restored project
  for (const item of staged) fs.mkdirSync(path.dirname(item.dest), { recursive: true });
  const restored = [];
  withProjectLocks(projectDef, () => {
    for (const item of staged) {
      fs.writeFileSync(item.dest, item.data);
      restored.push(item.name);
    }
  });

  console.log(`[BackupManager] Restored ${restored.length} file(s) for '${projectDef.id}' from '${at}'. Restart the broker to reload state.`);
  return { restored: true, projectId: projectDef.id, at, preBackupTimestamp: preBackup.timestamp, files: restored, note: 'Restart the broker to reload state.' };
}

module.exports = { backupProject, listBackups, restoreProject, withProjectLocks };
