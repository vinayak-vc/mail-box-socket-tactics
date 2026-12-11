#!/usr/bin/env node
/**
 * add-project.js  (npm run project:add)
 * Creates a MailSocket project from the command line (agents can run this too).
 *
 *   npm run project:add -- --name "Media Tambola"
 *   npm run project:add -- --name "Media Tambola" --format tel --path "D:\work\tambola\docs\MAILBOX.md"
 *
 * Options: --name <text> (required), --id <slug>, --format tel|broker (default tel),
 *          --path <mailbox .md file in an existing folder>, --docs <folder>, --workdir <folder>,
 *          --no-welcome (do not post the welcome message to the agents)
 *
 * If the broker is running the project appears in the dashboard immediately; otherwise it is saved
 * and picked up at the next start. Saved to config/local.json (never committed).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const ProjectCreator = require('../src/config/ProjectCreator');
const { loadMergedConfig } = require('../src/config/ConfigLoader');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { welcome: true };
  const take = (i) => argv[i + 1];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name') out.name = take(i++);
    else if (a === '--id') out.id = take(i++);
    else if (a === '--format') out.headerFormat = take(i++);
    else if (a === '--path') out.mailboxPath = take(i++);
    else if (a === '--docs') out.docsDir = take(i++);
    else if (a === '--workdir') out.workingDir = take(i++);
    else if (a === '--no-welcome') out.welcome = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else { console.error(`Unknown option: ${a}`); out.help = true; out.bad = true; }
  }
  return out;
}

/** MAILBOX_AUTH_TOKEN from the environment or config/.env (never printed) */
function readToken() {
  if (process.env.MAILBOX_AUTH_TOKEN) return process.env.MAILBOX_AUTH_TOKEN;
  try {
    const m = /^\s*MAILBOX_AUTH_TOKEN\s*=\s*(.+)$/m.exec(fs.readFileSync(require('../src/config/Paths').envPath(), 'utf8'));
    return m ? m[1].trim() : '';
  } catch (_) {
    return '';
  }
}

function postToBroker(port, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/projects', method: 'POST', timeout: 20000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${token}` }
    }, (res) => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(buf); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('broker did not answer')); });
    req.write(data);
    req.end();
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.name) {
    console.log('Usage: npm run project:add -- --name "<project name>" [--id <slug>] [--format tel|broker] [--path <mailbox.md>] [--docs <folder>] [--workdir <folder>] [--no-welcome]');
    process.exit(args.help && !args.bad && args.name ? 0 : 1);
  }

  const input = { name: args.name, id: args.id, headerFormat: args.headerFormat, mailboxPath: args.mailboxPath, docsDir: args.docsDir, workingDir: args.workingDir, welcome: args.welcome };
  const config = loadMergedConfig();
  // The running broker's port (it moves off busy ports), else the configured one
  const httpPort = require('../src/config/Ports').resolvePorts({ config: config.broker }).httpPort;
  const token = readToken();

  // Prefer the running broker: the project shows up in the dashboard at once
  if (token) {
    try {
      const res = await postToBroker(httpPort, token, input);
      if (res.status === 201) {
        const p = res.body.project;
        console.log(`Project "${p.name}" created (id: ${p.id}) and added to the running broker.`);
        console.log(`Mailbox: ${p.mailboxPath}${res.body.createdMailbox ? ' (new file)' : ' (existing file)'}`);
        console.log(res.body.welcomePosted ? 'Welcome message posted for the agents.' : `Welcome message not posted${res.body.welcomeError ? `: ${res.body.welcomeError}` : ''}.`);
        console.log('\nPaste this into any agent chat to bring it in:\n');
        console.log(res.body.brief);
        console.log('\nAgents without the MailSocket MCP server: run  npm run setup:agents');
        return;
      }
      console.error(`Broker refused: ${(res.body && res.body.error) || `HTTP ${res.status}`}`);
      process.exit(1);
    } catch (err) {
      if (err.code !== 'ECONNREFUSED') {
        console.error(`Could not use the running broker: ${err.message}`);
        process.exit(1);
      }
      // Broker not running: save directly below
    }
  }

  const existing = Object.keys(config.projects || {});
  const created = ProjectCreator.createProject({ ...input, welcome: undefined }, { existingIds: existing, allowExternal: true });
  console.log(`Project "${created.def.name}" saved (id: ${created.id}) in config/local.json.`);
  console.log(`Mailbox: ${created.def.mailboxPath}${created.createdMailbox ? ' (new file)' : ' (existing file)'}`);
  console.log('The broker is not running: start it with "npm start" and the project will appear.');
  console.log('\nPaste this into any agent chat to bring it in:\n');
  console.log(ProjectCreator.buildAgentBrief(created.def));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
