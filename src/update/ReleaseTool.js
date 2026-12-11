/**
 * ReleaseTool.js  (BT-29)
 * Publishes ONE installer: builds + signs the manifest, uploads installer -> manifest.json -> latest.json (LAST),
 * then verifies through the PUBLIC URL exactly as a client would. Spec: Documentation/SELF_UPDATE_DESIGN.md sections 4-5.
 * All I/O is injected (storage, public fetch, key, clock) so the order and every refusal are unit-tested without R2.
 * Nothing here ever prints key material or credentials; output passes through redact().
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const M = require('./UpdateManifest');

const APP_FILE = { windows: 'MailSocket.exe', 'macos-arm64': 'MailSocket.app', 'macos-x64': 'MailSocket.app' };
const INSTALLER_EXT = { windows: '.exe', 'macos-arm64': '.dmg', 'macos-x64': '.dmg' };

/** Masks anything that looks like a secret: PEM blocks and the values of known secret environment variables. */
function redact(text, env = process.env) {
  let out = String(text).replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]');
  for (const k of Object.keys(env)) {
    if (/SECRET|TOKEN|PASSWORD|API_KEY|ACCESS_KEY|SESSION/i.test(k) && env[k] && String(env[k]).length >= 6) out = out.split(String(env[k])).join('[REDACTED]');
  }
  return out;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); let size = 0;
    fs.createReadStream(file).on('data', (c) => { h.update(c); size += c.length; }).on('error', reject).on('end', () => resolve({ sha256: h.digest('hex'), size }));
  });
}

/** Relative object keys for one release (no bucket prefix). */
function releaseKeys({ channel, platform, version, installerName }) {
  const dir = `${channel}/${platform}`;
  return { installer: `${dir}/${version}/${installerName}`, manifest: `${dir}/${version}/manifest.json`, latest: `${dir}/latest.json` };
}

/**
 * @param {object} o
 * @param {{channel:string, platform:string, installer:string, notes?:string, mandatory?:boolean, dryRun?:boolean, version:string}} o.args  version comes from package.json, never from the file name
 * @param {{baseUrl:string, keys:Array}} o.config   the bundled updater config (public keys + public base URL)
 * @param {string} o.privateKeyPem
 * @param {string} o.keyId
 * @param {{put:Function}} o.storage                put(relKey, {file?|body?, contentType, cacheControl, size})
 * @param {Function} o.fetchPublic                  (url, {method}) -> { status, headers, text: ()=>Promise<string> }
 * @param {Function} [o.now]
 * @param {Function} [o.log]
 */
async function release(o) {
  const { args, config, privateKeyPem, keyId, storage, fetchPublic, now = () => new Date(), log = () => {} } = o;
  const say = (s) => log(redact(s));

  if (!M.CHANNELS.includes(args.channel)) throw new Error(`--channel must be one of ${M.CHANNELS.join(', ')}`);
  if (!M.PLATFORMS.includes(args.platform)) throw new Error(`--platform must be one of ${M.PLATFORMS.join(', ')}`);
  if (!/^\d+(\.\d+){1,3}$/.test(String(args.version))) throw new Error(`version '${args.version}' (package.json) is not dotted numeric`);
  if (!config.baseUrl || !/^https:\/\//.test(config.baseUrl)) throw new Error('config/update.json baseUrl must be an https URL (run gen-update-key --base-url)');
  const baseUrl = config.baseUrl.replace(/\/+$/, '');

  const file = path.resolve(args.installer);
  if (!fs.existsSync(file)) throw new Error(`installer not found: ${file}`);
  if (path.extname(file).toLowerCase() !== INSTALLER_EXT[args.platform]) throw new Error(`installer for ${args.platform} must be a ${INSTALLER_EXT[args.platform]} file`);
  const installerName = path.basename(file);
  if (!/^[A-Za-z0-9 ._()-]{1,150}$/.test(installerName)) throw new Error(`installer file name has unsafe characters: ${installerName}`);
  if (!installerName.includes(args.version)) throw new Error(`installer file name '${installerName}' does not carry version ${args.version}: wrong file or package.json not bumped`);

  // The signing key must be one the app trusts (public half bundled in config/update.json)
  const derivedPublic = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' });
  const bundled = (config.keys || []).find(k => k.keyId === keyId);
  if (!bundled) throw new Error(`keyId '${keyId}' is not in config/update.json: apps would reject the release`);
  const norm = (pem) => crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
  if (norm(bundled.publicKeyPem) !== norm(derivedPublic)) throw new Error(`the signing key does not match the public key '${keyId}' bundled in config/update.json`);

  // Refuse a version that is not strictly higher than what clients can see right now
  const latestUrl = `${baseUrl}/${args.channel}/${args.platform}/latest.json`;
  let live = null;
  const liveRes = await fetchPublic(latestUrl, { method: 'GET' });
  if (liveRes.status === 200) {
    try { live = JSON.parse(await liveRes.text()); } catch (_) { throw new Error('the live latest.json is not valid JSON: fix it before releasing'); }
    if (M.compareVersions(args.version, live.version) <= 0) throw new Error(`version ${args.version} is not higher than the live ${live.version} (${args.channel}/${args.platform})`);
  } else if (liveRes.status !== 404) {
    throw new Error(`could not read the live latest.json (HTTP ${liveRes.status}); not publishing blind`);
  }

  const { sha256, size } = await sha256File(file);
  const keys = releaseKeys({ channel: args.channel, platform: args.platform, version: args.version, installerName });
  const manifest = M.signManifest({
    channel: args.channel, platform: args.platform, version: args.version, mandatory: !!args.mandatory, keyId,
    installerUrl: `${baseUrl}/${keys.installer}`, installerSizeBytes: size, installerSha256: sha256,
    appFileName: APP_FILE[args.platform], publishedUtc: now().toISOString().replace(/\.\d+Z$/, 'Z'),
    releaseNotes: String(args.notes || '').slice(0, M.MAX_NOTES)
  }, privateKeyPem);

  // Self-verify exactly like a client would (current version just below this one)
  const self = M.validateManifest(manifest, { channel: args.channel, platform: args.platform, currentVersion: '0.0.0', baseUrl, keys: config.keys });
  if (!self.ok) throw new Error(`self-verification failed: ${self.error}`);

  const plan = [
    { step: 1, key: keys.installer, what: 'installer', cacheControl: 'public, max-age=31536000, immutable' },
    { step: 2, key: keys.manifest, what: 'manifest copy', cacheControl: 'public, max-age=31536000, immutable' },
    { step: 3, key: keys.latest, what: 'latest.json (LAST)', cacheControl: 'no-cache, max-age=0' }
  ];
  say(`Release ${args.version} ${args.channel}/${args.platform}: ${installerName} ${size} bytes sha256 ${sha256.slice(0, 16)}... signed with key '${keyId}'${live ? `, replaces live ${live.version}` : ' (first release on this channel)'}`);
  if (args.dryRun) {
    for (const p of plan) say(`  [dry run] would upload ${p.step}. ${p.key} (${p.what})`);
    return { dryRun: true, plan, manifest };
  }

  const manifestJson = JSON.stringify(manifest, null, 2);
  await storage.put(keys.installer, { file, size, contentType: 'application/octet-stream', cacheControl: plan[0].cacheControl });
  say(`  uploaded ${keys.installer}`);
  await storage.put(keys.manifest, { body: manifestJson, contentType: 'application/json', cacheControl: plan[1].cacheControl });
  say(`  uploaded ${keys.manifest}`);
  await storage.put(keys.latest, { body: manifestJson, contentType: 'application/json', cacheControl: plan[2].cacheControl });
  say(`  uploaded ${keys.latest}`);

  // Verify what clients will see, through the public URL
  const head = await fetchPublic(manifest.installerUrl, { method: 'HEAD' });
  const len = Number(head.headers && (head.headers['content-length'] || head.headers.get && head.headers.get('content-length')));
  if (head.status !== 200 || len !== size) throw new Error(`public check failed: installer HEAD ${head.status}, content-length ${len} (expected ${size}). latest.json is already live: fix or publish a higher version`);
  const got = await fetchPublic(latestUrl, { method: 'GET' });
  if (got.status !== 200) throw new Error(`public check failed: latest.json HTTP ${got.status}`);
  const seen = JSON.parse(await got.text());
  const clientView = M.validateManifest(seen, { channel: args.channel, platform: args.platform, currentVersion: '0.0.0', baseUrl, keys: config.keys });
  if (!clientView.ok || seen.version !== args.version || seen.installerSha256 !== sha256) throw new Error(`public check failed: what clients see does not verify (${clientView.error || 'content differs'})`);
  say(`  verified through ${baseUrl}: installer ${size} bytes, latest.json signature OK, version ${seen.version}`);
  return { dryRun: false, plan, manifest, verified: true };
}

module.exports = { release, redact, sha256File, releaseKeys, APP_FILE, INSTALLER_EXT };
