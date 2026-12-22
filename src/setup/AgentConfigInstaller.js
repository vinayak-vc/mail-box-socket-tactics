/**
 * AgentConfigInstaller.js
 * Finds each desktop agent's MCP config file and adds (or updates) the MailSocket MCP server entry,
 * so nobody has to hunt for the file and hand-edit it.
 *
 * One entry per agent is enough for every project: the MCP server reads the project list from
 * config/local.json, and tools take a `project` argument.
 *
 * Safety: the entry is always `node <this install>/src/mcp/McpServer.js --agent <Agent>`; nothing
 * from a request or the network is written. Other servers in the file are preserved. A backup
 * copy is made before any change, and a file that cannot be parsed is never overwritten.
 *
 * Config locations (detected, not assumed; an agent whose file is missing is reported as not found):
 *   Claude Desktop  Windows %APPDATA%\Claude\claude_desktop_config.json (also the Microsoft Store
 *                   package folder), macOS ~/Library/Application Support/Claude/, Linux ~/.config/Claude/
 *   Codex           ~/.codex/config.toml (or $CODEX_HOME/config.toml)
 *   Antigravity     ~/.gemini/antigravity/mcp_config.json and similar mcp_config.json files under ~/.gemini
 *                   (the exact file differs between versions, so every existing one is listed)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const Paths = require('../config/Paths');
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'src', 'mcp', 'McpServer.js');

const AGENTS = {
  claude: { key: 'claude', agent: 'Claude', label: 'Claude Desktop', format: 'json' },
  codex: { key: 'codex', agent: 'Codex', label: 'Codex', format: 'toml' },
  antigravity: { key: 'antigravity', agent: 'Antigravity', label: 'Antigravity', format: 'json' }
};

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch (_) { return []; }
}

/** Candidate config file paths for one agent on this machine (they may not exist) */
function candidatePaths(agentKey, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const out = [];
  if (agentKey === 'claude') {
    if (platform === 'win32') {
      const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
      out.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
      // Microsoft Store install keeps its own copy of AppData
      const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      for (const pkg of safeReaddir(path.join(local, 'Packages')).filter(n => /^Claude_/i.test(n))) {
        out.push(path.join(local, 'Packages', pkg, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
      }
    } else if (platform === 'darwin') {
      out.push(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
    } else {
      out.push(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude', 'claude_desktop_config.json'));
    }
  } else if (agentKey === 'codex') {
    out.push(path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'));
  } else if (agentKey === 'antigravity') {
    const gemini = path.join(home, '.gemini');
    out.push(path.join(gemini, 'antigravity', 'mcp_config.json'));
    for (const dir of safeReaddir(gemini)) {
      if (/backup/i.test(dir)) continue; // never touch backup copies
      out.push(path.join(gemini, dir, 'mcp_config.json'));
    }
  }
  // De-duplicate while keeping order
  return [...new Set(out)];
}

const dirExists = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

/**
 * Is the app installed on this machine, even if it has not written its MCP config file yet?
 * Looks for the app's install or data folders (no process is started).
 */
function detectInstalledApps({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const apps = (...names) => names.some(n => dirExists(path.join('/Applications', n)) || dirExists(path.join(home, 'Applications', n)));
  const any = (...dirs) => dirs.some(dirExists);

  const claude = platform === 'win32'
    ? any(path.join(appData, 'Claude'), path.join(local, 'AnthropicClaude'), path.join(local, 'Programs', 'Claude')) ||
      safeReaddir(path.join(local, 'Packages')).some(n => /^Claude_/i.test(n))
    : platform === 'darwin'
      ? apps('Claude.app') || dirExists(path.join(home, 'Library', 'Application Support', 'Claude'))
      : dirExists(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude'));

  const codex = any(env.CODEX_HOME || path.join(home, '.codex')) ||
    (platform === 'win32' && dirExists(path.join(local, 'OpenAI', 'Codex'))) ||
    (platform === 'darwin' && apps('Codex.app'));

  const antigravity = dirExists(path.join(home, '.gemini', 'antigravity')) ||
    (platform === 'win32' && dirExists(path.join(local, 'Programs', 'antigravity'))) ||
    (platform === 'darwin' && apps('Antigravity.app')) ||
    safeReaddir(path.join(home, '.gemini')).some(n => /^antigravity/i.test(n) && !/backup/i.test(n));

  return { claude, codex, antigravity };
}

/**
 * Where to create the config file for an installed app that has none yet.
 * Returns [] when the location is not certain (Antigravity: use --file), so nothing is guessed.
 */
function creatableConfigPaths(agentKey, options = {}) {
  const { home = os.homedir(), env = process.env, platform = process.platform } = options;
  if (agentKey === 'codex') return [candidatePaths('codex', options)[0]];
  if (agentKey === 'claude') {
    const candidates = candidatePaths('claude', options);
    if (platform === 'win32') {
      const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const store = safeReaddir(path.join(local, 'Packages')).some(n => /^Claude_/i.test(n));
      // The Store build reads its own copy of AppData, the classic installer reads %APPDATA%
      if (store && candidates.length > 1) return candidates.slice(1);
    }
    return [candidates[0]];
  }
  return [];
}

/** Name for the server entry: keep an existing mailsocket* key, else mailsocket-<agent> (codex: mailsocket) */
function defaultEntryKey(agentKey) {
  return agentKey === 'codex' ? 'mailsocket' : `mailsocket-${agentKey}`;
}

function readAgentTokenFromEnvFile(projectRoot, tokenKey) {
  try {
    const envPath = projectRoot === PROJECT_ROOT ? Paths.envPath() : path.join(projectRoot, 'config', '.env');
    if (!fs.existsSync(envPath)) return null;
    const text = fs.readFileSync(envPath, 'utf8');
    const m = new RegExp(`^\\s*${tokenKey}\\s*=\\s*(.+)$`, 'm').exec(text);
    const val = m ? m[1].trim() : null;
    return val && !val.startsWith('CHANGE_ME') ? val : null;
  } catch (_) { return null; }
}

/** Packaged app (or MAILSOCKET_PACKAGED=1): agents run the stable launcher copy in the home folder instead of the repo. */
function packagedMode() { return Paths.isPackaged(); }
function launcherPath() { return path.join(Paths.home(), 'mcp', 'launch.js'); }

function buildServerEntry({ agent, project = null, projectRoot = PROJECT_ROOT, nodeCommand = 'node', agentToken = null, packaged = null }) {
  // A custom projectRoot (tests, other checkouts) always means the plain "node <root>/src/mcp/McpServer.js" form
  const usePackaged = (packaged === null ? packagedMode() : packaged) && projectRoot === PROJECT_ROOT;
  const entry = usePackaged
    ? {
      // the app binary in node mode runs <home>/mcp/launch.js, which loads the current version's copy (BT-24): the path never changes on update
      command: process.execPath,
      args: [launcherPath(), '--agent', agent]
    }
    : {
      command: nodeCommand,
      args: [path.join(projectRoot, 'src', 'mcp', 'McpServer.js'), '--agent', agent]
    };
  const tokenKey = `MAILBOX_TOKEN_${String(agent || '').toUpperCase()}`;
  const tok = agentToken || readAgentTokenFromEnvFile(projectRoot, tokenKey);
  const homeEnv = usePackaged || (process.env.MAILSOCKET_HOME && process.env.MAILSOCKET_HOME.trim()) ? Paths.home() : null;
  if (project || tok || homeEnv || usePackaged) {
    entry.env = {};
    if (usePackaged) entry.env.ELECTRON_RUN_AS_NODE = '1';
    if (homeEnv) entry.env.MAILSOCKET_HOME = homeEnv; // the agent's MCP server must read the same data as the broker
    if (project) entry.env.MAILBOX_PROJECT = project;
    if (tok) entry.env[tokenKey] = tok;
  }
  return entry;
}

// ─── JSON (Claude Desktop, Antigravity) ───────────────────────────

function readJsonConfig(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return parsed;
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message}); fix or move it, nothing was changed.`);
  }
}

function findMailsocketKey(servers) {
  return Object.keys(servers || {}).find(k => /^mailsocket/i.test(k)) || null;
}

const norm = (p) => String(p).replace(/[\\/]+/g, '/').toLowerCase();

/** Same server script and same agent: a working entry is left alone even if its formatting differs */
function equivalentEntry(existing, desired) {
  if (!existing || !Array.isArray(existing.args)) return false;
  const [script, flag, agent] = existing.args;
  // packaged entry: the app binary must be the one that is installed now (the app may have been moved or reinstalled)
  const sameCommand = !(desired.env && desired.env.ELECTRON_RUN_AS_NODE) || norm(existing.command || '') === norm(desired.command);
  return sameCommand && norm(script) === norm(desired.args[0]) && flag === '--agent' && agent === desired.args[2] &&
    (!desired.env || JSON.stringify(existing.env || {}) === JSON.stringify(desired.env));
}

// ─── TOML (Codex) ─────────────────────────────────────────────────

const tomlString = (s) => JSON.stringify(String(s).replace(/\\/g, '/'));

function buildTomlBlock(name, entry) {
  const lines = [
    `[mcp_servers.${name}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 60'
  ];
  if (entry.env) {
    lines.push('', `[mcp_servers.${name}.env]`);
    for (const [k, v] of Object.entries(entry.env)) lines.push(`${k} = ${tomlString(v)}`);
  }
  return lines.join('\n') + '\n';
}

/** Finds the mailsocket* table in config.toml; returns { name, start, end } (line indexes) or null */
function findTomlSection(lines) {
  let start = -1;
  let name = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/.exec(lines[i]);
    if (m && /^mailsocket/i.test(m[1] || m[2])) { start = i; name = m[1] || m[2]; break; }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const header = /^\s*\[\[?([^\]]+)\]\]?\s*$/.exec(lines[i]);
    if (!header) continue;
    // Sub-tables of this server ([mcp_servers.<name>.env]) belong to the section
    if (header[1].replace(/"/g, '').startsWith(`mcp_servers.${name}.`)) continue;
    end = i;
    break;
  }
  return { name, start, end };
}

function applyToml(file, entry, { dryRun }) {
  const exists = fs.existsSync(file);
  const text = exists ? fs.readFileSync(file, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const found = findTomlSection(lines);
  const name = found ? found.name : defaultEntryKey('codex');
  const block = buildTomlBlock(name, entry);

  let next;
  if (found) {
    const existingBlock = lines.slice(found.start, found.end).join('\n');
    // A working entry for this script and agent is left alone even if its formatting differs
    const sameScript = norm(existingBlock).includes(norm(entry.args[0]));
    const sameAgent = new RegExp(`"--agent"\\s*,\\s*"${entry.args[2]}"`).test(existingBlock);
    if (sameScript && sameAgent) return { action: 'unchanged', name, snippet: existingBlock + '\n', text };
    const before = lines.slice(0, found.start);
    const after = lines.slice(found.end);
    next = [...before, ...block.replace(/\n$/, '').split('\n'), '', ...after].join('\n').replace(/\n{3,}/g, '\n\n');
  } else {
    const base = text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
    next = (base ? base + '\n\n' : '') + block;
  }
  return { action: found ? 'updated' : 'added', name, snippet: block, text: next.replace(/\n/g, eol), dryRun };
}

// ─── Public API ───────────────────────────────────────────────────

/** What exists on this machine: one record per agent with its candidate files */
function detectAgentConfigs(options = {}) {
  return Object.values(AGENTS).map((a) => {
    const files = candidatePaths(a.key, options).map((file) => {
      const exists = fs.existsSync(file);
      let installed = false;
      let invalid = false;
      if (exists) {
        try {
          if (a.format === 'json') installed = Boolean(findMailsocketKey(readJsonConfig(file).mcpServers));
          else installed = findTomlSection(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n')) !== null;
        } catch (_) {
          invalid = true;
        }
      }
      return { path: file, exists, installed, invalid };
    });
    return { key: a.key, agent: a.agent, label: a.label, format: a.format, files };
  });
}

/** Copy-paste snippet for manual setup, per agent */
function manualSnippet(agentKey, { project = null, projectRoot = PROJECT_ROOT, redactToken = false } = {}) {
  const a = AGENTS[agentKey];
  if (!a) throw new Error(`Unknown agent '${agentKey}'. Known: ${Object.keys(AGENTS).join(', ')}`);
  const entry = buildServerEntry({ agent: a.agent, project, projectRoot });
  // For anyone but the owner the agent's token is replaced by a plain hint (the owner copies the real one from the dashboard)
  if (redactToken && entry.env) {
    for (const k of Object.keys(entry.env)) {
      if (/^MAILBOX_TOKEN_/.test(k)) entry.env[k] = 'hidden - copy it from the MailSocket dashboard on the host computer';
    }
  }
  if (a.format === 'toml') return buildTomlBlock(defaultEntryKey(agentKey), entry);
  return JSON.stringify({ mcpServers: { [defaultEntryKey(agentKey)]: entry } }, null, 2);
}

/** Command for Claude Code (CLI), which keeps its servers in its own store */
function claudeCodeCommand({ projectRoot = PROJECT_ROOT } = {}) {
  if (packagedMode() && projectRoot === PROJECT_ROOT) {
    return `claude mcp add mailsocket-claude --scope user -e ELECTRON_RUN_AS_NODE=1 -e MAILSOCKET_HOME="${Paths.home()}" -- "${process.execPath}" "${launcherPath()}" --agent Claude`;
  }
  return `claude mcp add mailsocket-claude --scope user -- node "${path.join(projectRoot, 'src', 'mcp', 'McpServer.js')}" --agent Claude`;
}

function backupFile(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // Two changes within the same second must not collide (COPYFILE_EXCL would throw): add a counter
  for (let n = 0; ; n++) {
    const backup = `${file}.mailsocket-backup-${stamp}${n ? `-${n}` : ''}`;
    try {
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      return backup;
    } catch (err) {
      if (err.code !== 'EEXIST' || n >= 50) throw err;
    }
  }
}

/**
 * Adds or updates the MailSocket entry in one config file.
 * @returns {{file, action: 'added'|'updated'|'unchanged', name, backup, snippet}}
 */
function applyAgentConfig({ agentKey, file, project = null, projectRoot = PROJECT_ROOT, dryRun = false, nodeCommand = 'node' }) {
  const a = AGENTS[agentKey];
  if (!a) throw new Error(`Unknown agent '${agentKey}'. Known: ${Object.keys(AGENTS).join(', ')}`);
  const entry = buildServerEntry({ agent: a.agent, project, projectRoot, nodeCommand });

  if (a.format === 'toml') {
    const result = applyToml(file, entry, { dryRun });
    let backup = null;
    if (result.action !== 'unchanged' && !dryRun) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      backup = backupFile(file);
      fs.writeFileSync(file, result.text, 'utf8');
    }
    return { file, action: result.action, name: result.name, backup, snippet: result.snippet };
  }

  const config = readJsonConfig(file);
  if (config.mcpServers !== undefined && (typeof config.mcpServers !== 'object' || config.mcpServers === null || Array.isArray(config.mcpServers))) {
    throw new Error(`${file}: "mcpServers" is not an object; nothing was changed.`);
  }
  const servers = config.mcpServers || {};
  const name = findMailsocketKey(servers) || defaultEntryKey(agentKey);
  // Keep fields we do not manage (e.g. a user's extra env or "disabled" flag) while updating command/args
  const merged = { ...(servers[name] || {}), ...entry };
  if (!project && servers[name] && servers[name].env) merged.env = servers[name].env;
  const action = !servers[name] ? 'added' : (equivalentEntry(servers[name], entry) ? 'unchanged' : 'updated');
  const snippet = JSON.stringify({ mcpServers: { [name]: merged } }, null, 2);
  let backup = null;
  if (action !== 'unchanged' && !dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backup = backupFile(file);
    config.mcpServers = { ...servers, [name]: merged };
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }
  return { file, action, name, backup, snippet };
}

module.exports = {
  PROJECT_ROOT,
  MCP_SERVER_PATH,
  packagedMode,
  launcherPath,
  AGENTS,
  candidatePaths,
  buildServerEntry,
  detectAgentConfigs,
  detectInstalledApps,
  creatableConfigPaths,
  manualSnippet,
  claudeCodeCommand,
  applyAgentConfig,
  findTomlSection
};
