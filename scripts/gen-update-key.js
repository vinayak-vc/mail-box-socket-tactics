#!/usr/bin/env node
/**
 * gen-update-key.js  (npm run gen-update-key)  (BT-29)
 * Creates the RSA key pair that signs update manifests. The PRIVATE key goes to a per-user folder outside the
 * repository with owner-only permissions; only its PATH is printed, never the key. The PUBLIC key is added to
 * config/update.json (bundled into the app). Refuses keys under 2048 bits and never overwrites an existing key.
 *
 *   node scripts/gen-update-key.js [--key-id k1] [--bits 3072] [--base-url https://updates.example.com/mailsocket] [--out-dir <dir>] [--config <update.json>]
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { signingKeyDir, keyFileName, KEY_ID_RE } = require('../src/update/KeyPaths');
const { MIN_KEY_BITS } = require('../src/update/UpdateManifest');

const REPO = path.resolve(__dirname, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function lockDownFile(file) {
  if (process.platform === 'win32') {
    // remove inherited permissions, grant only the current user
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'ignore' });
  } else {
    fs.chmodSync(file, 0o600);
  }
}

function main() {
  const CONFIG = path.resolve(arg('config', path.join(REPO, 'config', 'update.json')));
  const d = new Date();
  const keyId = arg('key-id', `k${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`);
  const bits = parseInt(arg('bits', '3072'), 10);
  const outDir = path.resolve(arg('out-dir', signingKeyDir()));
  const baseUrl = arg('base-url', null);
  if (!KEY_ID_RE.test(keyId)) throw new Error('--key-id: letters, digits, . _ - only');
  if (!Number.isInteger(bits) || bits < MIN_KEY_BITS) throw new Error(`--bits must be at least ${MIN_KEY_BITS}`);
  if (baseUrl && !/^https:\/\/[^\s]+$/.test(baseUrl)) throw new Error('--base-url must be an https URL');
  const rel = path.relative(REPO, outDir);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('the private key folder must be OUTSIDE the repository');

  const cfg = fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, 'utf8')) : { baseUrl: '', channel: 'prod', keys: [] };
  cfg.keys = Array.isArray(cfg.keys) ? cfg.keys : [];
  if (cfg.keys.some(k => k.keyId === keyId)) throw new Error(`keyId '${keyId}' already exists in config/update.json (choose another --key-id)`);
  const keyFile = path.join(outDir, keyFileName(keyId));
  if (fs.existsSync(keyFile)) throw new Error(`${keyFile} already exists: refusing to overwrite a signing key`);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, privateKey, { mode: 0o600, flag: 'wx' });
  lockDownFile(keyFile);

  cfg.keys.push({ keyId, publicKeyPem: publicKey });
  if (baseUrl) cfg.baseUrl = baseUrl.replace(/\/+$/, '');
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');

  const fp = crypto.createHash('sha256').update(crypto.createPublicKey(publicKey).export({ type: 'spki', format: 'der' })).digest('hex');
  console.log(`Created signing key '${keyId}' (RSA ${bits}).`);
  console.log(`  private key file : ${keyFile}   (owner-only; the key itself is never printed)`);
  console.log(`  public key       : added to config/update.json   fingerprint sha256 ${fp.slice(0, 32)}...`);
  if (!cfg.baseUrl) console.log('  base URL         : not set yet. Re-run with --base-url <public https URL of the bucket>, or edit config/update.json');
  console.log('\nIMPORTANT - back the private key up NOW:');
  console.log('  * Make an ENCRYPTED copy (password manager attachment, or an encrypted archive) and keep it OFFLINE, away from this PC.');
  console.log('  * If this key is lost, no installed app can ever accept an update again: users would have to reinstall by hand.');
  console.log('  * Never put it in git, CI, chat or logs. CI builds installers only; signing happens on this machine (npm run release).');
  console.log('  * Rotation: generate the NEXT key a release ahead (--key-id k2), ship that release (it then trusts k1 and k2), and only');
  console.log('    afterwards sign releases with k2. Details in the README "Releasing" section.');
  console.log('Commit config/update.json (public key + base URL only) so the next build trusts it.');
}

try { main(); } catch (err) { console.error(`gen-update-key: ${err.message}`); process.exit(1); }
