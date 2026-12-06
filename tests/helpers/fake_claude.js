#!/usr/bin/env node
// Stand-in for the `claude` executable, used by the headless responder tests (never the real CLI).
// Records how it was started (arguments, working folder, whether secrets were in its environment) in
// FAKE_CLAUDE_LOG (one JSON line per run) and answers according to the prompt:
//   SLOW -> waits 3 s (the caller's timeout must kill it), LIMIT -> usage-limit error, BROKEN -> garbage + exit 1,
//   RESUMEFAIL -> fails only when started with --resume, anything else -> a normal JSON result.
const fs = require('fs');
const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const prompt = val('-p') || '';
const resume = val('--resume');
const startedAt = Date.now();

function record(extra) {
  if (!process.env.FAKE_CLAUDE_LOG) return;
  const entry = {
    args, cwd: process.cwd(), startedAt, endedAt: Date.now(),
    sawApiKey: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    sawMailboxToken: Object.keys(process.env).some(k => /^MAILBOX_/.test(k)),
    ...extra
  };
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(entry) + '\n');
}

const finish = (code, out, extra) => { record(extra || {}); if (out) process.stdout.write(out + '\n'); process.exit(code); };

if (prompt.includes('SLOW')) {
  setTimeout(() => finish(0, JSON.stringify({ type: 'result', is_error: false, result: 'too late', session_id: 'sess-slow' })), 3000);
} else if (prompt.includes('LIMIT')) {
  finish(1, JSON.stringify({ type: 'result', is_error: true, result: "You've reached your usage limit for this period" }));
} else if (prompt.includes('NOTSIGNED')) {
  // what the real CLI prints (exit 0, is_error true) when its login expired
  finish(0, JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' }));
} else if (prompt.includes('BROKEN')) {
  process.stderr.write('secret path C:\\Users\\someone\\.claude\\token.txt exploded\n');
  finish(1, 'not json at all');
} else if (prompt.includes('RESUMEFAIL') && resume) {
  finish(1, JSON.stringify({ type: 'result', is_error: true, result: 'No conversation found with that session id' }));
} else {
  const body = (/<app_request[^>]*>\n([\s\S]*?)\n<\/app_request>/.exec(prompt) || [])[1] || '';
  const session = resume || `sess-${Math.random().toString(36).slice(2, 8)}`;
  setTimeout(() => finish(0, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: `echo: ${body.slice(0, 60)}`, session_id: session })), prompt.includes('PAUSE') ? 400 : 20);
}
