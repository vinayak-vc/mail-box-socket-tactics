/**
 * AutoSetup.js
 * "Detect every installed agent app and configure it" as plain data, shared by the command line
 * (`npm run setup:agents -- --auto`, the Setup-Agents launchers) and the dashboard's
 * "Set up automatically" button, so both do exactly the same thing.
 *
 * For each agent app: config files that exist are updated; an installed app with no config file
 * yet gets one created where the app reads it (only where the location is certain); an app that
 * is not installed is skipped. Claude Code (CLI) is configured through its own `claude mcp add`.
 * Backups, "leave a working entry alone" and "never overwrite an invalid file" come from
 * AgentConfigInstaller.
 */

const path = require('path');
const { spawn } = require('child_process');
const installer = require('./AgentConfigInstaller');

/**
 * Runs the `claude` CLI with fixed arguments (no user input reaches the command line).
 * Resolves { found, status, output }; found=false when the CLI is not installed.
 */
function runClaudeCli(args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    // On Windows the CLI may be a .cmd shim, which needs a shell; paths are quoted for it
    const quote = (s) => (isWin && /[\s&()^]/.test(s) ? `"${s}"` : s);
    const child = isWin
      ? spawn(['claude', ...args.map(quote)].join(' '), { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('claude', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let spawnError = null;
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, timeoutMs);
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('error', (err) => { spawnError = err; });
    child.on('close', (status) => {
      clearTimeout(timer);
      const text = output.trim();
      const missing = (spawnError && spawnError.code === 'ENOENT') ||
        (isWin && status !== 0 && /is not recognized|not found/i.test(text));
      resolve({ found: !missing, status, output: text });
    });
  });
}

async function configureClaudeCode({ apply, run = runClaudeCli }) {
  const probe = await run(['--version']);
  if (!probe.found || probe.status !== 0) return { state: 'not-installed' };
  const existing = await run(['mcp', 'get', 'mailsocket-claude']);
  const packaged = installer.packagedMode();
  // packaged: the entry must run THIS app's binary through the stable launcher; dev: the repo's McpServer.js
  const expected = packaged ? [path.basename(installer.launcherPath()), process.execPath] : [path.basename(installer.MCP_SERVER_PATH)];
  if (existing.status === 0 && expected.every(x => existing.output.includes(x))) return { state: 'already' };
  if (!apply) return { state: 'needs-setup' };
  if (packaged) await run(['mcp', 'remove', 'mailsocket-claude', '--scope', 'user']); // an older entry may point at a moved app
  const added = await run(packaged
    ? ['mcp', 'add', 'mailsocket-claude', '--scope', 'user', '-e', 'ELECTRON_RUN_AS_NODE=1', '-e', `MAILSOCKET_HOME=${require('../config/Paths').home()}`, '--', process.execPath, installer.launcherPath(), '--agent', 'Claude']
    : ['mcp', 'add', 'mailsocket-claude', '--scope', 'user', '--', 'node', installer.MCP_SERVER_PATH, '--agent', 'Claude']);
  return added.status === 0
    ? { state: 'configured' }
    : { state: 'problem', detail: added.output.split('\n')[0] };
}

/**
 * @param {object} options
 * @param {boolean} [options.apply=true]       false = preview only
 * @param {boolean} [options.claudeCode=true]  also configure Claude Code (CLI)
 * @param {string|null} [options.project]      make this project the agents' default
 * @param {string[]} [options.agents]          limit to these agent keys
 * @param {object} [options.installerOptions]  { home, env, platform } (tests)
 * @param {Function} [options.runClaude]       replacement for the claude CLI runner (tests)
 */
async function runAutoSetup({ apply = true, claudeCode = true, project = null, agents = null, installerOptions = {}, runClaude } = {}) {
  const keys = agents && agents.length ? agents : Object.keys(installer.AGENTS);
  const detected = installer.detectAgentConfigs(installerOptions);
  const installed = installer.detectInstalledApps(installerOptions);
  const results = [];
  let changed = 0;
  let problems = 0;

  for (const key of keys) {
    const info = detected.find(d => d.key === key);
    const entry = { key, label: info.label, state: 'not-installed', files: [] };
    let targets = info.files.filter(f => f.exists).map(f => f.path);
    let created = false;

    if (targets.length === 0 && installed[key]) {
      targets = installer.creatableConfigPaths(key, installerOptions);
      created = targets.length > 0;
      if (!created) {
        // Installed, but where it keeps its MCP config is not certain: do not guess
        entry.state = 'needs-file';
        results.push(entry);
        continue;
      }
    }
    if (targets.length === 0) {
      results.push(entry);
      continue;
    }

    const actions = [];
    for (const file of targets) {
      try {
        const r = installer.applyAgentConfig({ agentKey: key, file, project, dryRun: !apply });
        entry.files.push({ path: file, action: r.action, name: r.name, backup: r.backup || null, created: created && r.action === 'added' });
        actions.push(r.action);
        if (apply && r.action !== 'unchanged') changed++;
      } catch (err) {
        problems++;
        entry.files.push({ path: file, action: 'error', error: err.message });
        actions.push('error');
      }
    }
    entry.state = actions.includes('error') ? 'problem'
      : actions.every(a => a === 'unchanged') ? 'already'
      : (apply ? 'configured' : 'needs-setup');
    results.push(entry);
  }

  let claude = null;
  if (claudeCode && keys.includes('claude')) {
    claude = await configureClaudeCode({ apply, run: runClaude });
    if (claude.state === 'configured') changed++;
    if (claude.state === 'problem') problems++;
  }

  return { apply, agents: results, claudeCode: claude, changed, problems };
}

module.exports = { runAutoSetup, configureClaudeCode, runClaudeCli };
