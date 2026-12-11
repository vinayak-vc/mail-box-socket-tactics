#!/usr/bin/env node
/**
 * post.js - post ONE message to a project mailbox with plain Node (no PowerShell). Windows, macOS, Linux.
 *
 *   node scripts/post.js --as C --to Antigravity --body-file msg.txt --mailbox <path> --format tel --project my-proj --status REVIEW
 *   node scripts/post.js --as X --to Claude --body "TASK: ..."
 *
 * Prints "POSTED <id>" on success (same as the old MailboxPostSocket.ps1), exit 1 with a message otherwise.
 * The broker auth token is read from MAILBOX_TOKEN_<AGENT> / MAILBOX_AUTH_TOKEN / config/.env, never from argv logs.
 */
const fs = require('fs');
const path = require('path');
const { postMessage } = require('../src/domain/MailboxWriter');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; } else { out[key] = next; i++; }
  }
  return out;
}

(async () => {
  const a = parseArgs(process.argv.slice(2));
  try {
    const as = String(a.as || '').toUpperCase();
    let body = a.body || '';
    if (a['body-file']) body = fs.readFileSync(a['body-file'], 'utf8');
    const mailboxPath = a.mailbox
      ? path.resolve(a.mailbox)
      : require('../src/config/Paths').defaultMailboxPath();
    const posted = await postMessage({
      mailboxPath, as, to: a.to, body,
      format: a.format || 'broker',
      status: a.status || 'OPEN',
      projectId: a.project || '',
      httpPort: a['http-port'] ? Number(a['http-port']) : null, // null = the running broker's port (Ports.js)
      authToken: a['auth-token'] || ''
    });
    process.stdout.write(`POSTED ${posted.id}\n`);
  } catch (err) {
    process.stdout.write(`post.js: failed: ${err.message}\n`);
    process.exit(1);
  }
})();
