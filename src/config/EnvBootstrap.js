/**
 * EnvBootstrap.js  (BT-23)
 * Creates / repairs <home>/config/.env with random broker tokens. Safe to call on every start:
 * it never overwrites a real value. Shared by `npm run setup` (scripts/setup.js) and the packaged app's first run.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Paths = require('./Paths');
const Ports = require('./Ports');

const PLACEHOLDERS = new Set(['', 'your-secure-random-token-here', 'mailbox-socket-secret-token']);
const AGENT_TOKEN_KEYS = ['MAILBOX_TOKEN_CLAUDE', 'MAILBOX_TOKEN_CODEX', 'MAILBOX_TOKEN_ANTIGRAVITY'];
const newToken = () => crypto.randomBytes(32).toString('base64url');

function tokenLine(text) {
  const m = /^\s*MAILBOX_AUTH_TOKEN\s*=\s*(.*)$/m.exec(text);
  return m ? m[1].trim() : null;
}

function ensureAgentTokens(text) {
  let out = text;
  let added = 0;
  for (const key of AGENT_TOKEN_KEYS) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm').exec(out);
    const val = m ? m[1].trim() : null;
    if (val === null || PLACEHOLDERS.has(val) || !val) {
      const tok = newToken();
      out = m === null
        ? `${out.endsWith('\n') ? out : out + '\n'}${key}=${tok}\n`
        : out.replace(new RegExp(`^\\s*${key}\\s*=.*$`, 'm'), `${key}=${tok}`);
      added++;
    }
  }
  return { text: out, added };
}

/**
 * @param {{ envPath?: string, examplePath?: string }} opts  defaults: <home>/config/.env, <code>/config/.env.example
 * @returns {{ message: string, created: boolean, envPath: string }}  (never contains a token)
 */
function ensureEnv({ envPath = Paths.envPath(), examplePath = Paths.codePath('config', '.env.example') } = {}) {
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  if (!fs.existsSync(envPath)) {
    let base = fs.existsSync(examplePath) ? fs.readFileSync(examplePath, 'utf8') : '';
    // The example must not pin this machine's paths
    base = base.split(/\r?\n/).filter(l => !/^\s*MAILBOX_PATH\s*=/.test(l)).join('\n');
    let body = /^\s*MAILBOX_AUTH_TOKEN\s*=/m.test(base)
      ? base.replace(/^\s*MAILBOX_AUTH_TOKEN\s*=.*$/m, `MAILBOX_AUTH_TOKEN=${newToken()}`)
      : `MAILBOX_AUTH_TOKEN=${newToken()}\n${base}`;
    body = ensureAgentTokens(body).text;
    fs.writeFileSync(envPath, body.endsWith('\n') ? body : body + '\n', { encoding: 'utf8', mode: 0o600 });
    return { created: true, envPath, message: 'created config/.env with a new random MAILBOX_AUTH_TOKEN and per-agent tokens' };
  }
  const text = fs.readFileSync(envPath, 'utf8');
  const current = tokenLine(text);
  let next = text;
  let message = 'config/.env already has a MAILBOX_AUTH_TOKEN (kept)';
  if (current === null || PLACEHOLDERS.has(current)) {
    next = current === null
      ? `MAILBOX_AUTH_TOKEN=${newToken()}\n${text}`
      : text.replace(/^\s*MAILBOX_AUTH_TOKEN\s*=.*$/m, `MAILBOX_AUTH_TOKEN=${newToken()}`);
    message = 'replaced the placeholder MAILBOX_AUTH_TOKEN in config/.env with a random one';
  }
  const agentRes = ensureAgentTokens(next);
  // Homes created from the old template pin the default ports without anyone choosing that: free them (see Ports.filePort)
  const finalText = Ports.unpinDefaultsInEnvText(agentRes.text);
  if (finalText !== text) {
    fs.writeFileSync(envPath, finalText, { encoding: 'utf8', mode: 0o600 });
    if (agentRes.added > 0) message += ` (+${agentRes.added} per-agent token(s))`;
    if (finalText !== agentRes.text) message += ' (default port lines in config/.env no longer pin the ports)';
  }
  return { created: false, envPath, message };
}

/** Creates the home folder skeleton (data/, config/) and a first .env. Returns the ensureEnv result. */
function ensureHome(opts = {}) {
  const home = Paths.home();
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  return ensureEnv(opts);
}

module.exports = { ensureEnv, ensureHome, ensureAgentTokens, PLACEHOLDERS, AGENT_TOKEN_KEYS };
