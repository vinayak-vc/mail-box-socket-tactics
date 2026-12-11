#!/usr/bin/env node
/**
 * setup.js  (npm run setup)
 * First-run setup on a new machine. Safe to re-run: it never overwrites what already exists.
 *
 *  1. Creates config/.env with a random MAILBOX_AUTH_TOKEN when it is missing or still a placeholder.
 *  2. Installs dependencies when node_modules is missing (the dashboard builds itself at broker start).
 *  3. Tells you the next steps (start, create a project, connect agents).
 *
 *   npm run setup                 normal
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const Paths = require('../src/config/Paths');
const { ensureEnv: ensureEnvFile } = require('../src/config/EnvBootstrap');

/** Creates <home>/config/.env (home = MAILSOCKET_HOME, else this repo). Returns a message without any token. */
function ensureEnv() {
  return ensureEnvFile().message;
}

function run(cmd, args, cwd) {
  // npm is npm.cmd on Windows; shell stays off, arguments are fixed strings
  const bin = process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd;
  const r = spawnSync(bin, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' && cmd === 'npm' });
  return r.status === 0;
}

function main() {
  const major = parseInt(process.versions.node.split('.')[0], 10);
  if (major < 18) {
    console.error(`Node.js 18 or newer is required (found ${process.versions.node}).`);
    process.exit(1);
  }

  console.log('MailSocket setup\n');
  console.log(`- home folder: ${Paths.home()} (${Paths.homeSource()})`);
  console.log(`- ${ensureEnv()}`);

  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    console.log('- installing dependencies (npm install)');
    if (!run('npm', ['install'], ROOT)) { console.error('npm install failed'); process.exit(1); }
  }

  console.log('- the dashboard builds itself when the broker starts (about a minute the first time; later only when its code changed)');

  console.log('\nNext steps');
  console.log('  1. npm start                      start the broker (builds the dashboard if needed), open http://127.0.0.1:8766');
  console.log('  2. "New project" in the top bar   creates a project (or: npm run project:add -- --name "My Project")');
  console.log('  3. npm run setup:agents           adds the MailSocket MCP server to Claude, Codex and Antigravity');
  console.log('     (preview first; add -- --apply to write), then restart those apps.');
}

main();
