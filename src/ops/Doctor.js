const fs = require('fs');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { loadMergedConfig } = require('../config/ConfigLoader');
const Paths = require('../config/Paths');
const Ports = require('../config/Ports');
const { normalizeProjects } = require('../config/ProjectConfig');
const { parseMailboxMessages } = require('../protocol/MessageProtocol');
const { detectAgentConfigs, detectInstalledApps } = require('../setup/AgentConfigInstaller');

const PLACEHOLDER_TOKENS = new Set([
  '',
  'mailbox-socket-secret-token',
  'your-secret-token-here',
  'changeme',
  'replace-me'
]);

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function checkPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function findLockFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findLockFiles(full, results);
    } else if (entry.name.endsWith('.lock')) {
      results.push(full);
    }
  }
  return results;
}

function detectMcpProcesses() {
  try {
    let out = '';
    if (process.platform === 'win32') {
      out = execFileSync('powershell', [
        '-NoProfile', '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*McpServer.js*' } | Select-Object -ExpandProperty CommandLine"
      ], { encoding: 'utf8', timeout: 5000 });
    } else {
      out = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8', timeout: 5000 });
    }
    const agents = [];
    for (const line of out.split(/\r?\n/)) {
      if (!/McpServer\.js/i.test(line)) continue;
      const m = line.match(/--agent\s+([^\s"']+)/i);
      agents.push(m ? m[1] : 'unknown');
    }
    return agents;
  } catch (_) {
    return null;
  }
}

function dryCheckPostScript(psScript) {
  try {
    if (process.platform !== 'win32') return true;
    const escaped = psScript.replace(/'/g, "''");
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$null, [ref]$e); if ($e.Count -gt 0) { exit 1 }`
    ], { encoding: 'utf8', timeout: 5000 });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Packaged vs development, app version, update channel and the last update check, and (packaged) whether the
 * MCP launcher copy for this version is in place. Informational: warnings never fail the doctor on their own.
 */
function appChecks({ rootDir, homeDir, channelOverride }) {
  const out = [];
  const packaged = Paths.isPackaged();
  let version = null;
  try { version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version; } catch (_) { /* no package.json */ }
  let cfg = channelOverride || null;
  if (!cfg) { try { cfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'update.json'), 'utf8')); } catch (_) { cfg = null; } }
  const channel = (cfg && cfg.channel) || 'prod';
  const configured = Boolean(cfg && cfg.baseUrl && Array.isArray(cfg.keys) && cfg.keys.length);
  out.push({ id: 'app', status: 'pass', message: `${packaged ? 'Packaged app' : 'Development (source) mode'}${version ? `, version ${version}` : ''}; update channel '${channel}' (${configured ? 'updater configured' : 'updater not configured: no signing key / base URL yet'}).` });
  let last = null;
  try { last = JSON.parse(fs.readFileSync(path.join(homeDir, 'updates', 'last-check.json'), 'utf8')); } catch (_) { /* never checked */ }
  if (last) {
    const bad = last.status === 'rejected';
    out.push({ id: 'update_check', status: bad ? 'warn' : 'pass', message: `Last update check ${last.at}: ${last.status}${last.reason ? ` (${last.reason})` : ''}.`, ...(bad ? { fix: 'The published manifest failed verification: check the release (signature, URL, key id) with the release tool.' } : {}) });
  } else {
    out.push({ id: 'update_check', status: 'pass', message: 'No update check has run yet.' });
  }
  if (packaged) {
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(path.join(homeDir, 'mcp', 'current.json'), 'utf8')); } catch (_) { /* missing */ }
    const launcherOk = cur && fs.existsSync(path.join(homeDir, 'mcp', 'launch.js'));
    out.push(launcherOk && (!version || cur.version === version)
      ? { id: 'mcp_launcher', status: 'pass', message: `MCP launcher copy for version ${cur.version} is in place (${path.join(homeDir, 'mcp', 'launch.js')}).` }
      : { id: 'mcp_launcher', status: 'warn', message: `MCP launcher copy is ${launcherOk ? `for version ${cur.version}, not ${version}` : 'missing'}.`, fix: 'Start the MailSocket app once: it installs the launcher copy for its version.' });
  }
  return out;
}

/**
 * Team checks: only run when <configDir>/remote.json exists (this computer has joined another computer's team).
 * "team" says whether the saved team settings are readable; "team_host" asks the host computer if it answers.
 * Messages carry the host name (host:port) and agent names only: never a computer key or the full URL.
 * options.teamProbe(data) can be injected (tests); the default is TeamConfig.testTeam with a 5 s timeout.
 */
async function teamChecks(configDir, options = {}) {
  const out = [];
  // Loaded lazily so the Doctor still works on its own if the team module cannot be loaded.
  let TeamConfig = null;
  let read;
  try {
    TeamConfig = require('../setup/TeamConfig');
    read = TeamConfig.readTeamFile(configDir);
  } catch (err) {
    read = { exists: true, data: null, error: 'could not read the team settings.' };
  }
  const fixTeam = 'Open Settings > Team and paste the join text again, or click Leave team.';
  if (!read || read.error || !read.data) {
    const why = (read && read.error) || 'the file is empty.';
    out.push({ id: 'team', status: 'fail', message: `This computer's team settings are damaged or incomplete: ${why}`, fix: fixTeam });
    return out;
  }
  const data = read.data;
  const agentNames = Object.keys(data.tokens || {});
  // A file without any computer key cannot connect to anything: treat it as incomplete.
  if (agentNames.length === 0) {
    out.push({ id: 'team', status: 'fail', message: "This computer's team settings are damaged or incomplete: it has no computer key.", fix: fixTeam });
    return out;
  }
  const host = TeamConfig.hostOf(data.url) || 'the host';
  out.push({ id: 'team', status: 'pass', message: `Part of ${host}'s team (${agentNames.join(', ')}).` });

  // Ask the host. A probe that throws counts as "could not check", never as a crash of the whole Doctor.
  const probe = options.teamProbe || ((d) => TeamConfig.testTeam(d, { timeoutMs: 5000 }));
  let res = null;
  try { res = await probe(data); } catch (_) { res = null; }
  const h = (res && res.host) || host;
  const state = res && res.state;
  if (state === 'connected') {
    out.push({ id: 'team_host', status: 'pass', message: `Host ${h} answered${res.version ? ` (MailSocket ${res.version})` : ''}.` });
  } else if (state === 'unreachable') {
    out.push({ id: 'team_host', status: 'warn', message: `Can't reach the host computer (${h}) right now.`, fix: 'Check that the host is on and MailSocket is running there.' });
  } else if (state === 'key_refused') {
    // Name the agent(s) whose key was refused; fall back to all agents if the probe did not say.
    const refused = (Array.isArray(res.agents) ? res.agents.filter(a => !a.ok).map(a => a.agent) : []);
    const who = (refused.length ? refused : agentNames).join(', ');
    out.push({ id: 'team_host', status: 'fail', message: `The host refused this computer's key for ${who}.`, fix: 'Ask the host owner for a New key, then paste it in Settings > Team.' });
  } else if (state === 'project_replaced') {
    const names = (Array.isArray(res.replaced) ? res.replaced : []).join(', ');
    out.push({ id: 'team_host', status: 'warn', message: `The host replaced or removed: ${names}.`, fix: 'Ask the host owner for a new join text.' });
  } else if (state === 'host_too_old') {
    out.push({ id: 'team_host', status: 'warn', message: `The host computer (${h}) runs an older MailSocket.`, fix: 'Update MailSocket on the host, then try again.' });
  } else {
    out.push({ id: 'team_host', status: 'warn', message: `Could not check the host computer (${h}).`, fix: 'Open Settings > Team and click Test connection.' });
  }
  return out;
}

async function runDoctor(options = {}) {
  // rootDir given (tests, --root): code and home are the same folder. Otherwise code = this install, home = MAILSOCKET_HOME / user data / repo.
  const rootDir = options.rootDir || Paths.codeRoot();
  const homeDir = options.rootDir ? options.rootDir : Paths.home();
  let env = options.env;
  if (!env) {
    env = { ...process.env };
    const envPath = path.join(homeDir, 'config', '.env');
    if (fs.existsSync(envPath)) {
      for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim();
          const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (!env[k]) env[k] = v;
        }
      }
    }
  }
  const checks = [];
  const homeSource = options.rootDir ? 'root option' : Paths.homeSource();
  checks.push({ id: 'home', status: 'pass', message: `Home folder: ${homeDir} (${homeSource}${Paths.isPackaged() ? ', packaged app' : ''}).` });
  checks.push(...appChecks({ rootDir, homeDir, channelOverride: options.updateConfig }));
  // Team checks run only on a computer that has joined another computer's team (remote.json exists).
  const configDir = path.join(homeDir, 'config');
  const joinedTeam = fs.existsSync(path.join(configDir, 'remote.json'));
  if (joinedTeam) checks.push(...await teamChecks(configDir, options));

  // 1. MAILBOX_AUTH_TOKEN
  const token = String(env.MAILBOX_AUTH_TOKEN || '').trim();
  if (!token || PLACEHOLDER_TOKENS.has(token.toLowerCase())) {
    // On a joined computer the AI helpers use the host's board, so the local token only matters for this
    // computer's own board: a warning, not a failure.
    checks.push({
      id: 'auth_token',
      status: joinedTeam ? 'warn' : 'fail',
      message: `MAILBOX_AUTH_TOKEN is missing or using a placeholder value${joinedTeam ? " (this computer's own board only)" : ''}.`,
      fix: 'Run "npm run setup" or set a strong MAILBOX_AUTH_TOKEN in config/.env.'
    });
  } else {
    checks.push({ id: 'auth_token', status: 'pass', message: 'MAILBOX_AUTH_TOKEN is set (redacted).' });
  }

  // 2. Node version
  const nodeMajor = parseInt((options.nodeVersion || process.versions.node).split('.')[0], 10);
  if (nodeMajor < 18) {
    checks.push({
      id: 'node_version',
      status: 'fail',
      message: `Node.js ${options.nodeVersion || process.versions.node} is below v18.`,
      fix: 'Upgrade Node.js to v18 or newer.'
    });
  } else {
    checks.push({ id: 'node_version', status: 'pass', message: `Node.js v${options.nodeVersion || process.versions.node} supported.` });
  }

  // 3. Ports. They are PREFERRED ports (default 8765 / 8766): a busy one is skipped for the next free one at start-up,
  //    and a running broker publishes the ports it really got in <home>/data/runtime.json.
  const portCheckFn = options.checkPort || checkPortFree;
  const wsPort = options.wsPort || 8765;
  const httpPort = options.httpPort || 8766;
  const live = options.wsPort || options.httpPort || options.checkPort ? null : Ports.readRuntime({ dataDir: path.join(homeDir, 'data') });
  if (live) {
    const moved = live.wsPort !== wsPort || live.httpPort !== httpPort;
    checks.push({
      id: 'ports', status: 'pass',
      message: `MailSocket is running on WebSocket ${live.wsPort} and HTTP ${live.httpPort}${moved ? ` (the preferred ${wsPort} / ${httpPort} were busy when it started)` : ''}.`
    });
  } else {
    const wsFree = await portCheckFn(wsPort);
    const httpFree = await portCheckFn(httpPort);
    if (wsFree && httpFree) {
      checks.push({ id: 'ports', status: 'pass', message: `Ports ${wsPort} and ${httpPort} are free.` });
    } else {
      checks.push({
        id: 'ports',
        status: 'warn',
        message: `Port(s) in use: ${[!wsFree && wsPort, !httpFree && httpPort].filter(Boolean).join(', ')}. MailSocket will use the next free port(s) automatically unless the port is fixed in config/.env (MAILBOX_WS_PORT / MAILBOX_HTTP_PORT).`,
        fix: 'Nothing to do unless the port is fixed: then stop the program that uses it, or remove the fixed port.'
      });
    }
  }

  // 4-6. Projects: mailbox exists, unique mutexes, no duplicate message numbers
  let projectDefs = [];
  try {
    if (options.projectConfig) {
      projectDefs = normalizeProjects(options.projectConfig, homeDir).projects;
    } else {
      const merged = loadMergedConfig({
        defaultPath: path.join(rootDir, 'config', 'default.json'),
        localPath: path.join(homeDir, 'config', 'local.json')
      });
      projectDefs = normalizeProjects(merged, homeDir).projects;
    }
  } catch (err) {
    checks.push({
      id: 'project_config',
      status: 'fail',
      message: `Failed to load project config: ${err.message}`,
      fix: 'Fix config/local.json or config/default.json.'
    });
  }

  const mutexMap = new Map();
  let missingMailboxes = 0;
  let duplicateNumbers = 0;

  for (const def of projectDefs) {
    const id = def.id;
    if (def.mutexName) {
      const prev = mutexMap.get(def.mutexName);
      if (prev) {
        checks.push({
          id: `mutex_${id}`,
          status: 'fail',
          message: `Projects '${prev}' and '${id}' share mutexName '${def.mutexName}'.`,
          fix: `Give project '${id}' a unique mutexName in config/local.json.`
        });
      } else {
        mutexMap.set(def.mutexName, id);
      }
    }

    if (!def.mailboxPath || !fs.existsSync(def.mailboxPath)) {
      missingMailboxes++;
      checks.push({
        id: `mailbox_${id}`,
        status: 'fail',
        message: `Project '${id}' mailbox file missing: ${def.mailboxPath || '(unset)'}`,
        fix: `Create the mailbox file or update mailbox.path for '${id}'.`
      });
    } else {
      const content = fs.readFileSync(def.mailboxPath, 'utf8');
      const msgs = parseMailboxMessages(content, { format: def.headerFormat || 'broker' });
      const seen = new Set();
      for (const m of msgs) {
        if (seen.has(m.id)) {
          duplicateNumbers++;
          checks.push({
            id: `dup_${id}_${m.id}`,
            status: 'warn',
            message: `Project '${id}' has duplicate message id ${m.id}.`,
            fix: `Review ${def.mailboxPath} and remove or renumber duplicate ${m.id}.`
          });
        }
        seen.add(m.id);
      }
    }
  }

  if (projectDefs.length > 0 && missingMailboxes === 0) {
    checks.push({ id: 'projects_mailbox', status: 'pass', message: `All ${projectDefs.length} project mailbox(es) exist.` });
  }
  if (duplicateNumbers === 0 && projectDefs.length > 0) {
    checks.push({ id: 'projects_duplicates', status: 'pass', message: 'No duplicate message IDs in project mailboxes.' });
  }

  // 7. Agent MCP configs
  try {
    const detected = options.agentConfigs || detectAgentConfigs({ rootDir });
    const installedApps = options.installedApps || (options.agentConfigs ? {} : detectInstalledApps());
    const missingAgents = [];
    const invalidFiles = [];

    for (const entry of detected) {
      const files = Array.isArray(entry.files) ? entry.files : [];
      for (const f of files) {
        if (f.invalid) invalidFiles.push(f.path);
      }
      const hasInstalled = files.some(f => f.installed);
      const isAppInstalled = Array.isArray(installedApps)
        ? installedApps.some(a => a.key === entry.key && a.installed)
        : Boolean(installedApps[entry.key]);
      if (isAppInstalled && !hasInstalled) {
        missingAgents.push(entry.label || entry.key);
      }
    }

    if (invalidFiles.length > 0) {
      checks.push({
        id: 'agent_configs_invalid',
        status: 'warn',
        message: `Invalid agent config file(s): ${invalidFiles.join(', ')}.`,
        fix: 'Fix the JSON/TOML syntax in the listed config file(s).'
      });
    }
    if (missingAgents.length > 0) {
      checks.push({
        id: 'agent_configs',
        status: 'warn',
        message: `Installed agent(s) missing MailSocket MCP entry: ${missingAgents.join(', ')}.`,
        fix: 'Run "npm run setup:agents -- --auto" to configure them.'
      });
    } else if (invalidFiles.length === 0) {
      checks.push({ id: 'agent_configs', status: 'pass', message: 'All installed agent apps have MailSocket MCP configured.' });
    }
  } catch (err) {
    checks.push({ id: 'agent_configs', status: 'warn', message: `Could not inspect agent configs: ${err.message}` });
  }

  // 8. Stale *.lock files
  const dataDir = path.join(homeDir, 'data');
  const locks = findLockFiles(dataDir);
  const staleLocks = [];
  for (const lockPath of locks) {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8').trim();
      const pid = parseInt(raw, 10);
      if (Number.isInteger(pid) && !isPidAlive(pid)) {
        staleLocks.push(lockPath);
      }
    } catch (_) {}
  }
  if (staleLocks.length > 0) {
    checks.push({
      id: 'stale_locks',
      status: 'warn',
      message: `Found ${staleLocks.length} stale lock file(s): ${staleLocks.map(p => path.basename(p)).join(', ')}.`,
      fix: 'Delete the stale *.lock file(s) if no MailSocket process is running.'
    });
  } else {
    checks.push({ id: 'stale_locks', status: 'pass', message: 'No stale lock files found.' });
  }

  // 9. Duplicate MCP server processes for the same agent
  const procs = options.mcpProcesses !== undefined ? options.mcpProcesses : detectMcpProcesses();
  if (Array.isArray(procs)) {
    const counts = new Map();
    for (const agent of procs) {
      counts.set(agent, (counts.get(agent) || 0) + 1);
    }
    const dupes = Array.from(counts.entries()).filter(([, c]) => c > 1).map(([a, c]) => `${a} (${c})`);
    if (dupes.length > 0) {
      checks.push({
        id: 'duplicate_mcp',
        status: 'warn',
        message: `Multiple MCP server processes detected for: ${dupes.join(', ')}.`,
        fix: 'Close duplicate agent sessions to avoid connect/disconnect loops.'
      });
    } else {
      checks.push({ id: 'duplicate_mcp', status: 'pass', message: 'No duplicate MCP server processes detected.' });
    }
  } else {
    checks.push({ id: 'duplicate_mcp', status: 'warn', message: 'MCP process check skipped (could not inspect processes).' });
  }

  // 10. MailboxPostSocket.ps1 dry check
  const psScript = path.join(rootDir, 'scripts', 'MailboxPostSocket.ps1');
  if (!fs.existsSync(psScript)) {
    checks.push({
      id: 'post_script',
      status: 'fail',
      message: 'scripts/MailboxPostSocket.ps1 is missing.',
      fix: 'Restore scripts/MailboxPostSocket.ps1 from the repository.'
    });
  } else {
    const ok = options.psCheck ? await options.psCheck(psScript) : dryCheckPostScript(psScript);
    checks.push(ok
      ? { id: 'post_script', status: 'pass', message: 'MailboxPostSocket.ps1 is present and runnable.' }
      : { id: 'post_script', status: 'warn', message: 'MailboxPostSocket.ps1 dry check failed.', fix: 'Verify PowerShell syntax.' }
    );
  }

  const ok = !checks.some(c => c.status === 'fail');
  return { ok, checks, home: homeDir };
}

function formatDoctorReport(result) {
  const lines = ['MailSocket Doctor Report', '========================'];
  for (const c of result.checks) {
    const tag = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`${tag} ${c.message}`);
    if (c.fix && c.status !== 'pass') {
      lines.push(`       Fix: ${c.fix}`);
    }
  }
  lines.push(result.ok ? 'Result: HEALTHY (exit 0)' : 'Result: UNHEALTHY (exit 1)');
  return lines.join('\n');
}

module.exports = { runDoctor, formatDoctorReport, teamChecks };
