#!/usr/bin/env node
/**
 * setup-agents.js  (npm run setup:agents)
 * Finds each desktop agent's MCP config file and adds/updates the MailSocket entry.
 *
 *   npm run setup:agents                      show what would change (nothing is written)
 *   npm run setup:agents -- --apply           write the entries (a backup copy is made first)
 *   npm run setup:agents -- --apply --agent codex
 *   npm run setup:agents -- --apply --agent antigravity --file "C:\path\to\mcp_config.json"
 *   npm run setup:agents -- --apply --project my-project     make this the agent's default project
 *
 * One entry per agent covers every project: tools take a `project` argument and new projects are
 * picked up without editing any file. Restart the agent app afterwards so it loads the server.
 */

const path = require('path');
const installer = require('../src/setup/AgentConfigInstaller');

function parseArgs(argv) {
  const out = { apply: false, agent: 'all', file: null, project: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--agent') out.agent = (argv[++i] || '').toLowerCase();
    else if (a === '--file') out.file = argv[++i] || null;
    else if (a === '--project') out.project = (argv[++i] || '').toLowerCase() || null;
    else { console.error(`Unknown option: ${a}`); out.help = true; out.bad = true; }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: npm run setup:agents -- [--apply] [--agent claude|codex|antigravity|all] [--file <path>] [--project <id>]');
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
  console.log(args.apply ? 'Mode: APPLY (a backup copy is made before each change)\n' : 'Mode: preview only. Add --apply to write the changes.\n');

  const detected = installer.detectAgentConfigs();
  let problems = 0;
  let changed = 0;

  for (const key of keys) {
    const info = detected.find(d => d.key === key);
    const agent = installer.AGENTS[key];
    console.log(`== ${info.label} ==`);

    const targets = args.file
      ? [path.resolve(args.file)]
      : info.files.filter(f => f.exists).map(f => f.path);

    if (targets.length === 0) {
      console.log('  No config file found on this machine. Is the app installed and has it been started once?');
      console.log('  Add this by hand to the app\'s MCP settings, or pass --file <path> to create the file:\n');
      console.log(installer.manualSnippet(key, { project: args.project }).split('\n').map(l => '    ' + l).join('\n') + '\n');
      continue;
    }

    for (const file of targets) {
      try {
        const result = installer.applyAgentConfig({ agentKey: key, file, project: args.project, dryRun: !args.apply });
        const verb = args.apply
          ? { added: 'added', updated: 'updated', unchanged: 'already up to date' }[result.action]
          : { added: 'would add', updated: 'would update', unchanged: 'already up to date' }[result.action];
        console.log(`  ${file}\n    -> ${verb} entry "${result.name}"${result.backup ? ` (backup: ${result.backup})` : ''}`);
        if (args.apply && result.action !== 'unchanged') changed++;
      } catch (err) {
        problems++;
        console.log(`  ${file}\n    -> SKIPPED: ${err.message}`);
      }
    }
    console.log('');
  }

  console.log('Claude Code (CLI) keeps its servers in its own store. To add MailSocket there, run:');
  console.log(`  ${installer.claudeCodeCommand()}\n`);

  if (args.apply && changed > 0) {
    console.log('Done. Restart the agent apps (quit and reopen) so they load the MailSocket server.');
  } else if (!args.apply) {
    console.log('Nothing was written. Re-run with --apply to make these changes.');
  }
  process.exit(problems > 0 ? 2 : 0);
}

main();
