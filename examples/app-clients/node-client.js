#!/usr/bin/env node
/**
 * Minimal Node client for the MailSocket app gateway.
 *
 *   npm install ws            (once, in this folder or your project)
 *   MAILSOCKET_APP=twinarchitect MAILSOCKET_TOKEN=<token from the Apps tab> node node-client.js "How tall may a building be here?"
 *
 * Optional: MAILSOCKET_URL (default ws://127.0.0.1:8765), MAILSOCKET_TIMEOUT_MS (default 150000).
 * Exit code 0 = answer printed, 1 = the broker returned an error (code and message printed), 2 = could not connect.
 */
const WebSocket = require('ws');

const url = process.env.MAILSOCKET_URL || 'ws://127.0.0.1:8765';
const app = process.env.MAILSOCKET_APP;
const token = process.env.MAILSOCKET_TOKEN;
const question = process.argv.slice(2).join(' ') || 'Hello, are you there?';
const timeoutMs = Number(process.env.MAILSOCKET_TIMEOUT_MS || 150000);
if (!app || !token) {
  console.error('Set MAILSOCKET_APP and MAILSOCKET_TOKEN (create the app in the dashboard Apps tab).');
  process.exit(2);
}

// Keep the same requestId when you retry after a reconnect: the broker then answers from its registry
// instead of asking the AI twice.
const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const ws = new WebSocket(url);
const timer = setTimeout(() => { console.error('No answer in time (client side timeout)'); process.exit(1); }, timeoutMs);

ws.on('open', () => ws.send(JSON.stringify({ type: 'APP_AUTH', app, token })));
ws.on('message', (raw) => {
  const f = JSON.parse(raw.toString());
  if (f.type === 'APP_AUTH_OK') {
    ws.send(JSON.stringify({ type: 'APP_REQUEST', requestId, requestType: 'chat', payload: question }));
  } else if (f.type === 'APP_ACK') {
    console.error(`queued (${f.requestId}), waiting for an AI...`);
  } else if (f.type === 'APP_RESPONSE' && f.requestId === requestId) {
    console.log(typeof f.payload === 'string' ? f.payload : JSON.stringify(f.payload, null, 2));
    clearTimeout(timer);
    ws.close();
    process.exit(0);
  } else if (f.type === 'APP_ERROR') {
    console.error(`error ${f.code}: ${f.message}`);
    clearTimeout(timer);
    process.exit(1);
  }
});
ws.on('error', (err) => { console.error(`cannot connect to ${url}: ${err.message}`); process.exit(2); });
