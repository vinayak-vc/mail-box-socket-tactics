#!/usr/bin/env node
/**
 * setup-agents.js  (npm run setup:agents)
 * Finds each desktop agent's MCP config file and adds/updates the MailSocket entry.
 *
 *   npm run setup:agents                      show what would change (nothing is written)
 *   npm run setup:agents -- --apply           write the entries (a backup copy is made first)
 *   npm run setup:agents -- --auto            one step for everything installed: write the entries, create the
 *                                             config file for an installed app that has none yet, and add
 *                                             MailSocket to Claude Code (CLI) when it is installed.
 *                                             This is what scripts/Setup-Agents.bat and .command run.
 *   npm run setup:agents -- --apply --agent codex
 *   npm run setup:agents -- --apply --agent antigravity --file "C:\path\to\mcp_config.json"
 *   npm run setup:agents -- --apply --project my-project     make this the agent's default project
 *   --no-claude-code                          with --auto: leave Claude Code (CLI) alone
 *
 * One entry per agent covers every project: tools take a `project` argument and new projects are
 * picked up without editing any file. Restart the agent app afterwards so it loads the server.
 */

const path = require('path');
const { spawnSync } = require('child_process');
const installer = require('../src/setup/AgentConfigInstaller');
const { runAutoSetup } = require('../src/setup/AutoSetup');

function parseArgs(argv) {
  const out = { apply: false, auto: false, claudeCode: true, agent: 'all', file: null, project: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--auto') { out.auto = true; out.apply = true; }
    else if (a === '--no-claude-code') out.claudeCode = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--agent') out.agent = (argv[++i] || '').toLowerCase();
    else if (a === '--file') out.file = argv[++i] || null;
    else if (a === '--project') out.project = (argv[++i] || '').toLowerCase() || null;
    else { console.error(`Unknown option: ${a}`); out.help = true; out.bad = true; }
  }
  return out;
}

/**
 * Runs the `claude` CLI with fixed arguments (no user input reaches the command line).
 * Returns { found, status, output }. found=false when the CLI is not installed.
 */
function runClaudeCli(args) {
  const isWin = process.platform === 'win32';
  // On Windows the CLI may be a .cmd shim, which needs a shell; paths are quoted for it
  const quote = (s) => (isWin && /[\s&()^]/.test(s) ? `"${s}"` : s);
  const result = isWin
    ? spawnSync(['claude', ...args.map(quote)].join(' '), { shell: true, encoding: 'utf8', timeout: 60000 })
    : spawnSync('claude', args, { shell: false, encoding: 'utf8', timeout: 60000 });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const missing = (result.error && result.error.code === 'ENOENT') ||
    (isWin && result.status !== 0 && /is not recognized|not found/i.test(output));
  return { found: !missing, status: result.status, output };
}

function configureClaudeCode(apply) {
  const probe = runClaudeCli(['--version']);
  if (!probe.found || probe.status !== 0) return { state: 'not-installed' };
  const existing = runClaudeCli(['mcp', 'get', 'mailsocket-claude']);
  if (existing.status === 0 && existing.output.includes(path.basename(installer.MCP_SERVER_PATH))) return { state: 'already' };
  if (!apply) return { state: 'would-add' };
  const added = runClaudeCli(['mcp', 'add', 'mailsocket-claude', '--scope', 'user', '--', 'node', installer.MCP_SERVER_PATH, '--agent', 'Claude']);
  return added.status === 0 ? { state: 'added' } : { state: 'failed', detail: added.output.split('\n')[0] };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: npm run setup:agents -- [--auto] [--apply] [--agent claude|codex|antigravity|all] [--file <path>] [--project <id>] [--no-claude-code]');
    process.exit(args.bad ? 1 : 0);
  }
  const keys = args.agent === 'all' ? Object.keys(installer.AGENTS) : [args.agent];
  for (const k of keys) {
    if (!installer.AGENTS[k]) {
      console.error(`Unknown agent '${k}'. Use one of: ${Object.keys(installer.AGENTS).join(', ')}, all`);
      process.exit(1);
    }
  }
  if (args.file && keys.length !== 1) {
    console.error('--file needs a single --agent (claude, codex or antigravity).');
    process.exit(1);
  }

  console.log(`MailSocket MCP server: ${installer.MCP_SERVER_PATH}`);
  const Paths = require('../src/config/Paths');
  console.log(`MailSocket home folder: ${Paths.home()} (${Paths.homeSource()})`);
  console.log(args.apply ? 'Mode: APPLY (a backup copy is made before each change)\n' : 'Mode: preview only. Add --apply to write the changes.\n');

  const summary = [];
  let problems = 0;
  let changed = 0;

  if (args.auto && !args.file) {
    const auto = await runAutoSetup({
      apply: args.apply,
      claudeCode: args.claudeCode,
      project: args.project,
      agents: keys
    });
    changed = auto.changed;
    problems = auto.problems;
    for (const entry of auto.agents) {
      console.log(`== ${entry.label} ==`);
      if (entry.state === 'not-installed') {
        console.log('  not installed\n');
        summary.push([entry.label, 'not installed']);
        continue;
      }
      if (entry.state === 'needs-file') {
        console.log('  installed, but its config file is not at a known location.');
        console.log(`  Pass --file <path> (e.g. npm run setup:agents -- --apply --agent ${entry.key} --file <path>).\n`);
        summary.push([entry.label, 'installed, config file not found']);
        continue;
      }
      for (const f of entry.files) {
        if (f.action === 'error') {
          console.error(`  ${f.path} -> PROBLEM: ${f.error}`);
        } else {
          const note = f.created ? ' (created)' : '';
          const bak = f.backup ? ` (backup: ${path.basename(f.backup)})` : '';
          console.log(`  ${f.path}${note} -> ${f.action}${bak}`);
        }
      }
      console.log('');
      const stateLabel = {
        configured: 'configured',
        already: 'already set up',
        problem: 'problem (see above)'
      }[entry.state] || entry.state;
      summary.push([entry.label, stateLabel]);
    }
    if (auto.claudeCode) {
      console.log('== Claude Code (CLI) ==');
      const text = {
        'not-installed': 'not installed',
        already: 'already set up',
        configured: 'added mailsocket-claude (user scope)',
        'would-add': 'would run: ' + installer.claudeCodeCommand(),
        problem: `could not add automatically (${auto.claudeCode.detail || 'see above'}). Run manually: ${installer.claudeCodeCommand()}`
      }[auto.claudeCode.state];
      console.log(`  ${text}\n`);
      summary.push(['Claude Code (CLI)', { 'not-installed': 'not installed', already: 'already set up', configured: 'configured', problem: 'problem (see above)' }[auto.claudeCode.state]]);
    }
  } else {
  const detected = installer.detectAgentConfigs();
  const installed = installer.detectInstalledApps();

  for (const key of keys) {
    const info = detected.find(d => d.key === key);
    console.log(`== ${info.label} ==`);

    let targets = args.file
      ? [path.resolve(args.file)]
      : info.files.filter(f => f.exists).map(f => f.path);

    let created = false;
    if (targets.length === 0 && args.auto && installed[key]) {
      // Installed but it has not written its MCP config yet: create it where the app reads it
      targets = installer.creatableConfigPaths(key);
      created = targets.length > 0;
      if (!created) {
        console.log('  Installed, but its MCP config file was not found and its location differs between versions.');
        console.log('  Open the app\'s MCP settings ("raw config"), then run: npm run setup:agents -- --apply --agent ' + key + ' --file "<path to its mcp_config.json>"\n');
        summary.push([info.label, 'installed, config file not found (needs --file)']);
        continue;
      }
    }

    if (targets.length === 0) {
      if (args.auto) {
        console.log('  Not installed on this machine: skipped.\n');
        summary.push([info.label, 'not installed']);
      } else {
        console.log('  No config file found on this machine. Is the app installed and has it been started once?');
        console.log('  Add this by hand to the app\'s MCP settings, or pass --file <path> to create the file:\n');
        console.log(installer.manualSnippet(key, { project: args.project }).split('\n').map(l => '    ' + l).join('\n') + '\n');
      }
      continue;
    }

    const results = [];
    for (const file of targets) {
      try {
        const result = installer.applyAgentConfig({ agentKey: key, file, project: args.project, dryRun: !args.apply });
        const verb = args.apply
          ? { added: created ? 'created the config file and added' : 'added', updated: 'updated', unchanged: 'already up to date' }[result.action]
          : { added: 'would add', updated: 'would update', unchanged: 'already up to date' }[result.action];
        console.log(`  ${file}\n    -> ${verb} entry "${result.name}"${result.backup ? ` (backup: ${result.backup})` : ''}`);
        if (args.apply && result.action !== 'unchanged') changed++;
        results.push(result.action);
      } catch (err) {
        problems++;
        console.log(`  ${file}\n    -> SKIPPED: ${err.message}`);
        results.push('error');
      }
    }
    console.log('');
    const state = results.includes('error') ? 'problem (see above)'
      : results.every(r => r === 'unchanged') ? 'already set up'
      : (args.apply ? 'configured' : 'needs setup');
    summary.push([info.label, state]);
  }

  // Claude Code (CLI) keeps its servers in its own store: use its own command
  if (args.auto && args.claudeCode && (args.agent === 'all' || args.agent === 'claude')) {
    console.log('== Claude Code (CLI) ==');
    const r = configureClaudeCode(args.apply);
    const text = {
      'not-installed': 'Not installed (no `claude` command found): skipped.',
      already: 'Already set up.',
      added: 'Added the MailSocket server (user scope).',
      failed: `Could not add it${r.detail ? `: ${r.detail}` : ''}. Run by hand: ${installer.claudeCodeCommand()}`
    }[r.state];
    console.log(`  ${text}\n`);
    if (r.state === 'added') changed++;
    if (r.state === 'failed') problems++;
    summary.push(['Claude Code (CLI)', { 'not-installed': 'not installed', already: 'already set up', added: 'configured', failed: 'problem (see above)' }[r.state]]);
  } else if (!args.auto) {
    console.log('Claude Code (CLI) keeps its servers in its own store. To add MailSocket there, run:');
    console.log(`  ${installer.claudeCodeCommand()}\n`);
  }
  }

  if (summary.length > 0) {
    console.log('Summary');
    const width = Math.max(...summary.map(s => s[0].length));
    for (const [label, state] of summary) console.log(`  ${label.padEnd(width)}  ${state}`);
    console.log('');
  }

  if (problems > 0) {
    console.log('Some items need attention: see the messages above.');
    if (args.apply && changed > 0) console.log('The rest is done. Quit and reopen those agent apps so they load the MailSocket server.');
  } else if (args.apply && changed > 0) {
    console.log('Done. Quit and reopen the agent apps (Claude Desktop, Codex, Antigravity) so they load the MailSocket server.');
  } else if (args.apply) {
    console.log('Nothing needed changing. Everything found is already set up.');
  } else {
    console.log('Nothing was written. Re-run with --apply to make these changes.');
  }
  process.exit(problems > 0 ? 2 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
