const path = require('path');
const { loadMergedConfig } = require('../src/config/ConfigLoader');
const { normalizeProjects } = require('../src/config/ProjectConfig');
const { backupProject } = require('../src/ops/BackupManager');

const rootDir = require('../src/config/Paths').home();
const merged = loadMergedConfig();
const { projects } = normalizeProjects(merged, rootDir);

for (const def of projects) {
  const res = backupProject(def, { rootDir });
  console.log(`[Backup] ${res.projectId} -> ${res.timestamp} (${res.files.length} files)`);
}
