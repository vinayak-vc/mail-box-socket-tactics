/**
 * UpdateManifest.js  (BT-26 / BT-29)
 * The signed update manifest shared by the app's updater (verify) and the release tool (build + sign).
 * Spec: Documentation/SELF_UPDATE_DESIGN.md sections 2 and 3. Plain Node `crypto`, no dependencies.
 *
 * Signature: RSA (>= 2048 bits, we generate 3072) + SHA-256, PKCS#1 v1.5, over a canonical text payload:
 *   line 1 "APP-UPDATE-1", then one "name=value" line per field in FIELD_ORDER, then "releaseNotes=" + the notes LAST
 *   (notes may contain newlines; no other field may, so a newline can never fake a field boundary).
 */
const crypto = require('crypto');
const path = require('path');

const SCHEMA = 'APP-UPDATE-1';
const FIELD_ORDER = ['schema', 'channel', 'platform', 'version', 'mandatory', 'keyId', 'installerUrl',
  'installerSizeBytes', 'installerSha256', 'appFileName', 'publishedUtc'];
const CHANNELS = ['prod', 'staging'];
const PLATFORMS = ['windows', 'macos-arm64', 'macos-x64'];
const MIN_KEY_BITS = 2048;
const MAX_NOTES = 1500;
const VERSION_RE = /^\d+(\.\d+){1,3}$/;
const SAFE_APP_FILE_RE = /^[A-Za-z0-9 ._()-]{1,100}$/;

/** Numeric dotted compare: 3.0.10 > 3.0.9. Returns -1, 0, 1. Throws on a non-dotted-numeric input. */
function compareVersions(a, b) {
  if (!VERSION_RE.test(String(a)) || !VERSION_RE.test(String(b))) throw new Error(`bad version: '${a}' / '${b}'`);
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function canonicalPayload(m) {
  const lines = [SCHEMA];
  for (const f of FIELD_ORDER) {
    const v = m[f];
    if (v === undefined || v === null) throw new Error(`manifest field '${f}' is missing`);
    const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
    if (/[\r\n]/.test(s)) throw new Error(`manifest field '${f}' must not contain a newline`);
    lines.push(`${f}=${s}`);
  }
  const notes = m.releaseNotes === undefined || m.releaseNotes === null ? '' : String(m.releaseNotes);
  lines.push(`releaseNotes=${notes}`);
  return lines.join('\n');
}

function keyBits(pem) {
  const k = crypto.createPublicKey(pem);
  if (k.asymmetricKeyType !== 'rsa') throw new Error('not an RSA key');
  return k.asymmetricKeyDetails.modulusLength;
}

/** Builds the signed manifest object (release tool). `fields` has everything except schema and signature. */
function signManifest(fields, privateKeyPem) {
  const m = { ...fields, schema: SCHEMA };
  m.releaseNotes = m.releaseNotes === undefined ? '' : String(m.releaseNotes);
  const bits = crypto.createPrivateKey(privateKeyPem).asymmetricKeyDetails.modulusLength;
  if (bits < MIN_KEY_BITS) throw new Error(`signing key has ${bits} bits; at least ${MIN_KEY_BITS} required`);
  m.signature = crypto.sign('sha256', Buffer.from(canonicalPayload(m), 'utf8'), privateKeyPem).toString('base64');
  return m;
}

/** Signature check only. `keys` = [{ keyId, publicKeyPem }]. */
function verifySignature(m, keys) {
  try {
    if (!m || typeof m.signature !== 'string' || !m.signature) return { ok: false, error: 'unsigned manifest' };
    const key = (keys || []).find(k => k.keyId === m.keyId);
    if (!key) return { ok: false, error: `unknown keyId '${m.keyId}'` };
    if (keyBits(key.publicKeyPem) < MIN_KEY_BITS) return { ok: false, error: 'trusted key is too short' };
    const good = crypto.verify('sha256', Buffer.from(canonicalPayload(m), 'utf8'), key.publicKeyPem, Buffer.from(m.signature, 'base64'));
    return good ? { ok: true } : { ok: false, error: 'bad signature' };
  } catch (err) {
    return { ok: false, error: `signature check failed: ${err.message}` };
  }
}

/**
 * Full client-side validation, in the order of the design doc: shape, signature, channel + platform, version
 * strictly newer, https + same base URL, safe appFileName, optional freeze protection.
 * @returns {{ ok: true } | { ok: false, error: string, code: string }}
 */
function validateManifest(m, { channel, platform, currentVersion, baseUrl, keys, installedPublishedUtc = null }) {
  const bad = (code, error) => ({ ok: false, code, error });
  try {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return bad('shape', 'manifest is not an object');
    if (m.schema !== SCHEMA) return bad('shape', `unknown schema '${m.schema}'`);
    if (!CHANNELS.includes(m.channel) || !PLATFORMS.includes(m.platform)) return bad('shape', 'bad channel or platform');
    if (!VERSION_RE.test(String(m.version))) return bad('shape', 'version is not dotted numeric');
    if (typeof m.mandatory !== 'boolean') return bad('shape', 'mandatory must be a boolean');
    if (typeof m.keyId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(m.keyId)) return bad('shape', 'bad keyId');
    if (typeof m.installerUrl !== 'string') return bad('shape', 'installerUrl missing');
    if (!Number.isInteger(m.installerSizeBytes) || m.installerSizeBytes <= 0) return bad('shape', 'bad installerSizeBytes');
    if (typeof m.installerSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.installerSha256)) return bad('shape', 'bad installerSha256');
    if (typeof m.appFileName !== 'string') return bad('shape', 'appFileName missing');
    if (typeof m.publishedUtc !== 'string' || Number.isNaN(Date.parse(m.publishedUtc))) return bad('shape', 'bad publishedUtc');
    if (m.releaseNotes !== undefined && (typeof m.releaseNotes !== 'string' || m.releaseNotes.length > MAX_NOTES)) return bad('shape', 'bad releaseNotes');

    const sig = verifySignature(m, keys);
    if (!sig.ok) return bad('signature', sig.error);

    if (m.channel !== channel) return bad('channel', `manifest is for channel '${m.channel}'`);
    if (m.platform !== platform) return bad('platform', `manifest is for platform '${m.platform}'`);
    if (compareVersions(m.version, currentVersion) <= 0) return bad('not-newer', `version ${m.version} is not newer than ${currentVersion}`);

    let u;
    try { u = new URL(m.installerUrl); } catch (_) { return bad('url', 'installerUrl is not a URL'); }
    if (u.protocol !== 'https:') return bad('url', 'installerUrl must be https');
    if (u.username || u.password) return bad('url', 'installerUrl must not carry credentials');
    const base = String(baseUrl || '').replace(/\/+$/, '') + '/';
    if (!baseUrl || !u.href.startsWith(base)) return bad('url', 'installerUrl is outside the trusted base URL');
    if (u.pathname.split('/').some(seg => seg === '..' || seg === '.')) return bad('url', 'installerUrl contains dot segments');

    if (!SAFE_APP_FILE_RE.test(m.appFileName) || m.appFileName !== path.basename(m.appFileName) || /^\.+$/.test(m.appFileName)) return bad('app-file', 'unsafe appFileName');
    const ext = platform === 'windows' ? '.exe' : '.app';
    if (!m.appFileName.toLowerCase().endsWith(ext)) return bad('app-file', `appFileName must end with ${ext}`);

    if (installedPublishedUtc && Date.parse(m.publishedUtc) < Date.parse(installedPublishedUtc)) return bad('frozen', 'manifest is older than the installed release (freeze protection)');
    return { ok: true };
  } catch (err) {
    return bad('error', err.message);
  }
}

module.exports = { SCHEMA, FIELD_ORDER, CHANNELS, PLATFORMS, MIN_KEY_BITS, MAX_NOTES,
  compareVersions, canonicalPayload, signManifest, verifySignature, validateManifest, keyBits };
