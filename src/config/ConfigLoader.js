/**
 * ConfigLoader.js
 * Layered configuration so the repository stays portable between machines:
 *
 *   config/default.json  tracked in git: generic defaults (ports, timeouts, agent identities).
 *                        Must NOT contain machine paths, projects or secrets.
 *   config/local.json    NOT tracked (see .gitignore): this machine's projects, tool paths and
 *                        overrides. Deep-merged over default.json. Projects created from the
 *                        dashboard or `npm run project:add` are saved here.
 *   config/.env          NOT tracked: secrets (MAILBOX_AUTH_TOKEN, API keys).
 *
 * Merge rules: plain objects merge key by key, anything else (arrays, scalars) in local.json
 * replaces the default.
 */

const fs = require('fs');
const path = require('path');
const { withFileLockSync, writeJsonAtomicSync } = require('../domain/FileLock');

const Paths = require('./Paths');

// Read-only assets (default.json) come from the code; writable state (local.json) from the home folder (MAILSOCKET_HOME).
const PROJECT_ROOT = Paths.codeRoot();
const DEFAULT_CONFIG_PATH = Paths.defaultConfigPath();
const LOCAL_CONFIG_PATH = Paths.localConfigPath();

// Keys that must never be copied from a parsed file into an object (prototype pollution)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge recursively, everything else in `over` replaces `base`. */
function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = Object.prototype.hasOwnProperty.call(base, key) ? deepMerge(base[key], value) : value;
  }
  return out;
}

/** Reads a JSON object file. Missing or empty file gives {}. Invalid JSON throws a clear error. */
function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, 'utf8');
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${filePath} must contain a JSON object.`);
  return parsed;
}

/** default.json merged with local.json (when present). */
function loadMergedConfig({ defaultPath = DEFAULT_CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  return deepMerge(readJsonFile(defaultPath), readJsonFile(localPath));
}

/**
 * Atomic read-modify-write of local.json under a cross-process lock (the broker, the CLI and
 * several MCP servers may all touch it). mutator(config) edits the object in place or returns a
 * replacement. Returns the saved object.
 */
function updateLocalConfig(mutator, { localPath = LOCAL_CONFIG_PATH } = {}) {
  return withFileLockSync(localPath, () => {
    let current = readJsonFile(localPath);
    const result = mutator(current);
    if (isPlainObject(result)) current = result;
    writeJsonAtomicSync(localPath, current);
    return current;
  });
}

module.exports = {
  PROJECT_ROOT,
  DEFAULT_CONFIG_PATH,
  LOCAL_CONFIG_PATH,
  deepMerge,
  readJsonFile,
  loadMergedConfig,
  updateLocalConfig
};
