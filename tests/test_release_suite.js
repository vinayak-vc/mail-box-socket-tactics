/**
 * test_release_suite.js  (BT-29)
 * Release tool against FAKE storage and a FAKE public endpoint (no real R2 was used): upload order with latest.json
 * last, every refusal, public verification, dry run, secrets never printed, key generation CLI.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { release, redact } = require('../src/update/ReleaseTool');
const M = require('../src/update/UpdateManifest');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-rel-'));
const ROOT = path.resolve(__dirname, '..');
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}
const gen = (bits = 3072) => crypto.generateKeyPairSync('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

(async () => {
  console.log('RUNNING RELEASE TOOL SUITE (BT-29)\n');
  const kp = gen(); const other = gen();
  const BASE = 'https://updates.example.com/ms';
  const config = { baseUrl: BASE, channel: 'prod', keys: [{ keyId: 'k1', publicKeyPem: kp.publicKey }] };
  const installerFile = path.join(TMP, 'MailSocket-1.0.1-win-x64-setup.exe');
  fs.writeFileSync(installerFile, crypto.randomBytes(4096));
  const SECRET = 'AKIA-SUPER-SECRET-VALUE-123456';
  process.env.AWS_SECRET_ACCESS_KEY = SECRET;

  /** Fake bucket + fake public endpoint backed by the same Map (what is "uploaded" is what the public URL serves). */
  const mkWorld = (live = null) => {
    const store = new Map(); const order = [];
    if (live) store.set('prod/windows/latest.json', Buffer.from(JSON.stringify(live)));
    return {
      order, store,
      storage: { async put(key, { file, body }) { order.push(key); store.set(key, file ? fs.readFileSync(file) : Buffer.from(body)); } },
      fetchPublic: async (url, { method }) => {
        const key = url.replace(BASE + '/', '');
        const buf = store.get(key);
        if (!buf) return { status: 404, headers: {}, text: async () => '' };
        return { status: 200, headers: { 'content-length': String(buf.length) }, text: async () => buf.toString('utf8') };
      }
    };
  };
  const run = (w, over = {}, logs = []) => release({
    args: { channel: 'prod', platform: 'windows', installer: installerFile, notes: 'Notes\nline 2', mandatory: false, dryRun: false, version: '1.0.1', ...(over.args || {}) },
    config: over.config || config, privateKeyPem: over.key || kp.privateKey, keyId: over.keyId || 'k1',
    storage: w.storage, fetchPublic: over.fetchPublic || w.fetchPublic, log: (s) => logs.push(s)
  });

  await test('Uploads installer, then manifest.json, then latest.json LAST; clients can verify what was published', async () => {
    const w = mkWorld(); const logs = [];
    const r = await run(w, {}, logs);
    assert.deepStrictEqual(w.order, ['prod/windows/1.0.1/MailSocket-1.0.1-win-x64-setup.exe', 'prod/windows/1.0.1/manifest.json', 'prod/windows/latest.json']);
    assert.strictEqual(r.verified, true);
    const live = JSON.parse(w.store.get('prod/windows/latest.json').toString());
    assert.deepStrictEqual(M.validateManifest(live, { channel: 'prod', platform: 'windows', currentVersion: '1.0.0', baseUrl: BASE, keys: config.keys }), { ok: true });
    assert.strictEqual(live.version, '1.0.1');
    assert.strictEqual(live.installerSizeBytes, 4096);
    assert.strictEqual(live.releaseNotes, 'Notes\nline 2');
    assert.ok(w.store.get('prod/windows/1.0.1/manifest.json').equals(w.store.get('prod/windows/latest.json')));
  });

  await test('Dry run uploads nothing and shows the order with latest.json last', async () => {
    const w = mkWorld(); const logs = [];
    const r = await run(w, { args: { dryRun: true } }, logs);
    assert.strictEqual(r.dryRun, true);
    assert.deepStrictEqual(w.order, []);
    const lines = logs.filter(l => l.includes('[dry run]'));
    assert.strictEqual(lines.length, 3);
    assert.ok(lines[2].includes('latest.json') && lines[0].includes('.exe'));
  });

  await test('Refuses a version equal to / lower than the live one, a non dotted-numeric one, and a file name without the version', async () => {
    const live = (v) => ({ ...M.signManifest({ channel: 'prod', platform: 'windows', version: v, mandatory: false, keyId: 'k1', installerUrl: `${BASE}/x.exe`, installerSizeBytes: 1, installerSha256: '0'.repeat(64), appFileName: 'MailSocket.exe', publishedUtc: '2026-01-01T00:00:00Z' }, kp.privateKey) });
    for (const v of ['1.0.1', '1.0.2', '2.0.0']) {
      const w = mkWorld(live(v));
      await assert.rejects(() => run(w), /not higher than the live/);
      assert.deepStrictEqual(w.order, [], 'nothing uploaded');
    }
    const w = mkWorld();
    await assert.rejects(() => run(w, { args: { version: '1.0.1-beta' } }), /dotted numeric/);
    await assert.rejects(() => run(w, { args: { version: '1.0.2' } }), /does not carry version/);
    await assert.rejects(() => run(w, { args: { channel: 'dev' } }), /--channel/);
    await assert.rejects(() => run(w, { args: { platform: 'linux' } }), /--platform/);
    await assert.rejects(() => run(w, { args: { installer: path.join(TMP, 'nope.exe') } }), /not found/);
    const dmg = path.join(TMP, 'MailSocket-1.0.1-mac-arm64.dmg'); fs.writeFileSync(dmg, 'x');
    await assert.rejects(() => run(w, { args: { installer: dmg } }), /must be a \.exe/);
    assert.deepStrictEqual(w.order, []);
  });

  await test('Refuses the wrong signing key, an unknown keyId, and a non-https base URL', async () => {
    const w = mkWorld();
    await assert.rejects(() => run(w, { key: other.privateKey }), /does not match the public key/);
    await assert.rejects(() => run(w, { keyId: 'k9' }), /not in config\/update\.json/);
    await assert.rejects(() => run(w, { config: { ...config, baseUrl: 'http://x.example.com' } }), /https/);
    await assert.rejects(() => run(w, { config: { ...config, baseUrl: '' } }), /https/);
    assert.deepStrictEqual(w.order, []);
  });

  await test('A newline cannot be smuggled into a signed field (notes may span lines, the file name may not)', async () => {
    const w = mkWorld();
    const bad = path.join(TMP, 'MailSocket-1.0.1-a\nb.exe');
    // such a file name is refused before signing (unsafe characters), on platforms that allow it at all
    try { fs.writeFileSync(bad, 'x'); await assert.rejects(() => run(w, { args: { installer: bad } }), /unsafe characters/); } catch (e) { if (e.code !== 'EINVAL' && e.code !== 'ENOENT') throw e; }
    assert.throws(() => M.signManifest({ channel: 'prod', platform: 'windows', version: '1.0.1', mandatory: false, keyId: 'k1', installerUrl: `${BASE}/x`, installerSizeBytes: 1, installerSha256: '0'.repeat(64), appFileName: 'a\nb.exe', publishedUtc: 'x' }, kp.privateKey), /newline/);
  });

  await test('Does not publish blind: unreadable live latest.json (HTTP 500 / not JSON) stops the release', async () => {
    const w = mkWorld();
    await assert.rejects(() => run(w, { fetchPublic: async () => ({ status: 500, headers: {}, text: async () => '' }) }), /not publishing blind/);
    const w2 = mkWorld(); w2.store.set('prod/windows/latest.json', Buffer.from('<html>'));
    await assert.rejects(() => run(w2), /not valid JSON/);
    assert.deepStrictEqual([...w.order, ...w2.order], []);
  });

  await test('Public verification catches a bad upload (wrong size served) and reports it', async () => {
    const w = mkWorld();
    const lying = async (url, o) => { const r = await w.fetchPublic(url, o); return url.endsWith('.exe') ? { ...r, headers: { 'content-length': '1' } } : r; };
    await assert.rejects(() => run(w, { fetchPublic: lying }), /public check failed/);
    assert.strictEqual(w.order[w.order.length - 1], 'prod/windows/latest.json', 'order unchanged');
  });

  await test('No secret is printed: PEM blocks and secret env values are redacted, also inside error text', async () => {
    const w = mkWorld(); const logs = [];
    await run(w, {}, logs);
    const all = logs.join('\n');
    assert.ok(!all.includes('PRIVATE KEY') && !all.includes(SECRET));
    const keyBody = kp.privateKey.split('\n').slice(1, 3).join('');
    assert.ok(!all.includes(keyBody));
    const r = redact(`boom ${SECRET} and ${kp.privateKey}`);
    assert.ok(!r.includes(SECRET) && !r.includes('BEGIN') && !r.includes(keyBody), r);
    assert.ok(r.includes('[REDACTED]') && r.includes('[PRIVATE KEY REDACTED]'));
  });

  await test('gen-update-key: writes the private key outside the repo with owner-only access, prints no key, adds the public key, never overwrites', () => {
    const cfg = path.join(TMP, 'update.json'); fs.writeFileSync(cfg, JSON.stringify({ baseUrl: '', channel: 'prod', keys: [] }));
    const outDir = path.join(TMP, 'keys');
    const run1 = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'gen-update-key.js'), '--config', cfg, '--out-dir', outDir, ...a], { encoding: 'utf8' });
    const r = run1('--key-id', 'ktest', '--bits', '2048', '--base-url', 'https://updates.example.com/ms/');
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const keyFile = path.join(outDir, 'update-signing-ktest.pem');
    const pem = fs.readFileSync(keyFile, 'utf8');
    assert.match(pem, /BEGIN PRIVATE KEY/);
    const out = r.stdout + r.stderr;
    assert.ok(!out.includes('PRIVATE KEY') && !out.includes(pem.split('\n')[1]), 'key material printed');
    assert.ok(out.includes(keyFile) && /back the private key up/i.test(out));
    const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    assert.strictEqual(saved.baseUrl, 'https://updates.example.com/ms');
    assert.strictEqual(saved.keys[0].keyId, 'ktest');
    assert.ok(!JSON.stringify(saved).includes('PRIVATE'));
    assert.strictEqual(M.keyBits(saved.keys[0].publicKeyPem), 2048);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.notStrictEqual(run1('--key-id', 'ktest').status, 0, 'second run with the same id refused');
    assert.strictEqual(fs.readFileSync(keyFile, 'utf8'), pem, 'key untouched');
    assert.notStrictEqual(run1('--key-id', 'kweak', '--bits', '1024').status, 0, 'weak key refused');
    assert.notStrictEqual(run1('--key-id', 'khttp', '--base-url', 'http://x.example.com').status, 0, 'http base url refused');
    const inRepo = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'gen-update-key.js'), '--config', cfg, '--out-dir', path.join(ROOT, 'keys-oops'), '--key-id', 'krepo'], { encoding: 'utf8' });
    assert.notStrictEqual(inRepo.status, 0); assert.match(inRepo.stderr, /OUTSIDE the repository/);
    assert.ok(!fs.existsSync(path.join(ROOT, 'keys-oops')));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
