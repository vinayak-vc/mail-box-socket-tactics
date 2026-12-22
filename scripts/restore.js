const path = require('path');
const { loadMergedConfig } = require('../src/config/ConfigLoader');
const { normalizeProjects } = require('../src/config/ProjectConfig');
const { restoreProject } = require('../src/ops/BackupManager');

function argVal(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

const projectId = argVal('--project');
const at = argVal('--at');
const confirm = process.argv.includes('--confirm');

if (!projectId) {
  console.error('Usage: npm run restore -- --project <id> [--at <timestamp>] [--confirm]');
  process.exit(1);
}

const rootDir = require('../src/config/Paths').home();
const merged = loadMergedConfig();
const { projects } = normalizeProjects(merged, { root: rootDir });
const def = projects.find(p => p.id === projectId);
if (!def) {
  console.error(`Unknown project '${projectId}'`);
  process.exit(1);
}

try {
  const res = restoreProject(def, { rootDir, at, confirm });
  console.log(JSON.stringify(res, null, 2));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
