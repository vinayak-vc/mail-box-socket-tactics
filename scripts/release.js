#!/usr/bin/env node
/**
 * release.js  (npm run release)  (BT-29)
 * Publishes one finished installer: signs the manifest, uploads installer -> manifest.json -> latest.json (last),
 * verifies through the public URL. Builds nothing. The signing key never leaves this machine.
 *
 *   npm run release -- --channel prod|staging --platform windows|macos-arm64|macos-x64 --installer <file> \
 *                      --notes "text" | --notes-file <file> [--mandatory] [--dry-run] [--key <pem>] [--key-id <id>]
 *
 * R2 (env only): R2_ENDPOINT, R2_BUCKET, optional R2_PREFIX; credentials: AWS_PROFILE or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY.
 * Optional release email (never fails the release): BREVO_API_KEY, SENDER_EMAIL, RECEIVER_EMAIL.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { release, redact } = require('../src/update/ReleaseTool');
const { signingKeyDir, keyFileName, KEY_ID_RE } = require('../src/update/KeyPaths');
const { createS3Storage } = require('../src/update/S3Storage');

const ROOT = path.resolve(__dirname, '..');
const has = (n) => process.argv.includes(`--${n}`);
const arg = (n, f = null) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : f; };
const out = (s) => console.log(redact(s));

async function sendReleaseEmail({ manifest, channel, platform }) {
  const { BREVO_API_KEY, SENDER_EMAIL, RECEIVER_EMAIL } = process.env;
  if (!BREVO_API_KEY || !SENDER_EMAIL || !RECEIVER_EMAIL) return;
  const payload = JSON.stringify({
    sender: { email: SENDER_EMAIL }, to: RECEIVER_EMAIL.split(',').map(e => ({ email: e.trim() })).filter(e => e.email),
    subject: `MailSocket ${manifest.version} published (${channel}/${platform})`,
    textContent: `MailSocket ${manifest.version} is live on ${channel}/${platform}.\n\n${manifest.releaseNotes || ''}`
  });
  await new Promise((resolve, reject) => {
    const req = https.request('https://api.brevo.com/v3/smtp/email', { method: 'POST', timeout: 10000,
      headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
      (res) => { res.resume(); res.on('end', () => (res.statusCode < 300 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`)))); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function main() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; // never from a file name
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'update.json'), 'utf8'));
  const keyId = arg('key-id', (config.keys && config.keys.length ? config.keys[config.keys.length - 1].keyId : null));
  if (!keyId || !KEY_ID_RE.test(keyId)) throw new Error('no signing key configured: run npm run gen-update-key first');
  const keyPath = path.resolve(arg('key', process.env.MAILSOCKET_SIGNING_KEY || path.join(signingKeyDir(), keyFileName(keyId))));
  if (!fs.existsSync(keyPath)) throw new Error(`signing key file not found: ${keyPath} (restore it from your encrypted backup)`);
  const rel = path.relative(ROOT, keyPath);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('refusing to use a signing key stored inside the repository');
  const privateKeyPem = fs.readFileSync(keyPath, 'utf8');

  const notes = arg('notes-file') ? fs.readFileSync(arg('notes-file'), 'utf8') : (arg('notes', '') || '');
  const dryRun = has('dry-run');
  const storage = dryRun ? null : createS3Storage({ endpoint: process.env.R2_ENDPOINT, bucket: process.env.R2_BUCKET, prefix: process.env.R2_PREFIX || '' });

  const fetchPublic = async (url, { method = 'GET' } = {}) => {
    const r = await fetch(url, { method, headers: { 'Cache-Control': 'no-cache' }, redirect: 'error' });
    return { status: r.status, headers: { 'content-length': r.headers.get('content-length') }, text: () => r.text() };
  };

  const result = await release({
    args: { channel: arg('channel'), platform: arg('platform'), installer: arg('installer'), notes, mandatory: has('mandatory'), dryRun, version },
    config, privateKeyPem, keyId, storage, fetchPublic, log: out
  });
  if (!result.dryRun) {
    try { await sendReleaseEmail({ manifest: result.manifest, channel: arg('channel'), platform: arg('platform') }); }
    catch (err) { out(`  (release email not sent: ${err.message}; the release itself succeeded)`); }
    out('Done. Rollback = publish a higher version.');
  }
}

main().catch((err) => { console.error(redact(`release: ${err.message}`)); process.exit(1); });
