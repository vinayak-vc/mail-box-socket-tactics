/**
 * ConfigInjection.js
 * The inline <script> the broker adds to the dashboard HTML for local viewers.
 * Kept in one place so the Electron shell can compute the SHA-256 of the exact
 * same text and allow just that script in its Content-Security-Policy,
 * without needing 'unsafe-inline' for scripts.
 */
const crypto = require('crypto');

/** Script element text (including tags) carrying the dashboard auth token. */
function buildInjection(authToken) {
  return `<script>${scriptBody(authToken)}</script>`;
}

function scriptBody(authToken) {
  return `window.__MST_CONFIG__ = Object.assign(window.__MST_CONFIG__ || {}, { authToken: ${JSON.stringify(authToken)} });`;
}

/** CSP source expression ('sha256-...') matching the injected script body. */
function injectionCspHash(authToken) {
  return `'sha256-${crypto.createHash('sha256').update(scriptBody(authToken), 'utf8').digest('base64')}'`;
}

module.exports = { buildInjection, injectionCspHash };
