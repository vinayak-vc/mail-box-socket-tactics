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
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT, 'config', '.env');
const ENV_EXAMPLE = path.join(ROOT, 'config', '.env.example');
const PLACEHOLDERS = new Set(['', 'your-secure-random-token-here', 'mailbox-socket-secret-token']);

function tokenLine(text) {
  const m = /^\s*MAILBOX_AUTH_TOKEN\s*=\s*(.*)$/m.exec(text);
  return m ? m[1].trim() : null;
}

const AGENT_TOKEN_KEYS = ['MAILBOX_TOKEN_CLAUDE', 'MAILBOX_TOKEN_CODEX', 'MAILBOX_TOKEN_ANTIGRAVITY'];

function ensureAgentTokens(text) {
  let out = text;
  let added = 0;
  for (const key of AGENT_TOKEN_KEYS) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm').exec(out);
    const val = m ? m[1].trim() : null;
    if (val === null || PLACEHOLDERS.has(val) || !val) {
      const tok = crypto.randomBytes(32).toString('base64url');
      out = m === null
        ? `${out.endsWith('\n') ? out : out + '\n'}${key}=${tok}\n`
        : out.replace(new RegExp(`^\\s*${key}\\s*=.*$`, 'm'), `${key}=${tok}`);
      added++;
    }
  }
  return { text: out, added };
}

function ensureEnv() {
  const token = crypto.randomBytes(32).toString('base64url');
  if (!fs.existsSync(ENV_PATH)) {
    let base = fs.existsSync(ENV_EXAMPLE) ? fs.readFileSync(ENV_EXAMPLE, 'utf8') : '';
    // The example must not pin this machine's paths
    base = base.split(/\r?\n/).filter(l => !/^\s*MAILBOX_PATH\s*=/.test(l)).join('\n');
    let body = /^\s*MAILBOX_AUTH_TOKEN\s*=/m.test(base)
      ? base.replace(/^\s*MAILBOX_AUTH_TOKEN\s*=.*$/m, `MAILBOX_AUTH_TOKEN=${token}`)
      : `MAILBOX_AUTH_TOKEN=${token}\n${base}`;
    body = ensureAgentTokens(body).text;
    fs.writeFileSync(ENV_PATH, body.endsWith('\n') ? body : body + '\n', { encoding: 'utf8', mode: 0o600 });
    return 'created config/.env with a new random MAILBOX_AUTH_TOKEN and per-agent tokens';
  }
  const text = fs.readFileSync(ENV_PATH, 'utf8');
  const current = tokenLine(text);
  let next = text;
  let msg = 'config/.env already has a MAILBOX_AUTH_TOKEN (kept)';
  if (current === null || PLACEHOLDERS.has(current)) {
    next = current === null
      ? `MAILBOX_AUTH_TOKEN=${token}\n${text}`
      : text.replace(/^\s*MAILBOX_AUTH_TOKEN\s*=.*$/m, `MAILBOX_AUTH_TOKEN=${token}`);
    msg = 'replaced the placeholder MAILBOX_AUTH_TOKEN in config/.env with a random one';
  }
  const agentRes = ensureAgentTokens(next);
  if (agentRes.text !== text) {
    fs.writeFileSync(ENV_PATH, agentRes.text, { encoding: 'utf8', mode: 0o600 });
    if (agentRes.added > 0) msg += ` (+${agentRes.added} per-agent token(s))`;
  }
  return msg;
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
