/**
 * test_updater_suite.js  (BT-26)
 * Manifest signing/validation, the download + verify core with every negative case, and the install helpers
 * (Windows cmd script run for real on Windows; macOS sh script run with stubbed hdiutil/ditto/open).
 * NOT covered (needs the installed app / real macOS): the Electron dialogs and a real NSIS/dmg install.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough, Readable } = require('stream');
const { spawn, spawnSync } = require('child_process');
const M = require('../src/update/UpdateManifest');
const { Updater } = require('../src/update/Updater');
const S = require('../src/update/InstallScripts');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-upd-'));
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}
const gen = (bits = 3072) => crypto.generateKeyPairSync('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const BASE = 'https://updates.example.com/mailsocket';
const installer = crypto.randomBytes(5000);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
  console.log('RUNNING UPDATER SUITE (BT-26)\n');
  const good = gen(); const other = gen();
  const keys = [{ keyId: 'k1', publicKeyPem: good.publicKey }];
  const fields = (over = {}) => ({
    channel: 'prod', platform: 'windows', version: '1.0.1', mandatory: false, keyId: 'k1',
    installerUrl: `${BASE}/prod/windows/1.0.1/MailSocket-1.0.1-win-x64-setup.exe`,
    installerSizeBytes: installer.length, installerSha256: sha(installer), appFileName: 'MailSocket.exe',
    publishedUtc: '2026-12-11T10:00:00Z', releaseNotes: 'Fixes things.\nSecond line.', ...over
  });
  const ctx = (over = {}) => ({ channel: 'prod', platform: 'windows', currentVersion: '1.0.0', baseUrl: BASE, keys, ...over });
  const signed = (over = {}, key = good.privateKey) => M.signManifest(fields(over), key);

  // ── version compare + signature ───────────────────────────────────────
  await test('Version compare is numeric: 3.0.10 > 3.0.9, 1.0 == 1.0.0, 1.2.3 < 1.10', () => {
    assert.strictEqual(M.compareVersions('3.0.10', '3.0.9'), 1);
    assert.strictEqual(M.compareVersions('1.0', '1.0.0'), 0);
    assert.strictEqual(M.compareVersions('1.2.3', '1.10'), -1);
    assert.throws(() => M.compareVersions('1.0.0-beta', '1.0.0'));
  });

  await test('Signature: accepts a good manifest; rejects tampered url / flag / notes / version / hash / size, wrong key, unsigned', () => {
    const m = signed();
    assert.deepStrictEqual(M.validateManifest(m, ctx()), { ok: true });
    const tamper = (k, v) => M.validateManifest({ ...m, [k]: v }, ctx());
    for (const [k, v] of [['installerUrl', m.installerUrl.replace('1.0.1', '1.0.2')], ['mandatory', true], ['releaseNotes', 'evil'],
      ['version', '9.9.9'], ['installerSha256', '0'.repeat(64)], ['installerSizeBytes', m.installerSizeBytes + 1], ['appFileName', 'Other.exe'], ['publishedUtc', '2030-01-01T00:00:00Z']]) {
      const r = tamper(k, v);
      assert.strictEqual(r.ok, false, `${k} tamper accepted`);
      assert.strictEqual(r.code, 'signature', `${k}: ${r.code} ${r.error}`);
    }
    assert.strictEqual(M.validateManifest(signed({}, other.privateKey), ctx()).code, 'signature', 'signed by another key');
    const unsigned = { ...m }; delete unsigned.signature;
    assert.strictEqual(M.validateManifest(unsigned, ctx()).code, 'signature');
    assert.strictEqual(M.validateManifest({ ...m, keyId: 'nope' }, ctx()).code, 'signature');
  });

  await test('Signing refuses keys under 2048 bits and a newline in any non-notes field; notes may span lines', () => {
    assert.throws(() => M.signManifest(fields(), gen(1024).privateKey), /at least 2048/);
    assert.throws(() => M.signManifest(fields({ appFileName: 'a\nb.exe' }), good.privateKey), /newline/);
    assert.throws(() => M.signManifest(fields({ installerUrl: `${BASE}/x\nmandatory=true` }), good.privateKey), /newline/);
    assert.ok(M.signManifest(fields({ releaseNotes: 'a\nb\nmandatory=true' }), good.privateKey).signature);
    // a trusted key that is too short is refused on the client too
    const weak = gen(1024);
    const m = crypto.sign('sha256', Buffer.from(M.canonicalPayload({ ...fields(), schema: M.SCHEMA }), 'utf8'), weak.privateKey).toString('base64');
    assert.strictEqual(M.validateManifest({ ...fields(), schema: M.SCHEMA, signature: m }, ctx({ keys: [{ keyId: 'k1', publicKeyPem: weak.publicKey }] })).code, 'signature');
  });

  await test('Manifest validation: http url, outside base url, ../ in file names, bad hash, channel, platform, not newer, extension, freeze', () => {
    const v = (over, c) => M.validateManifest(signed(over), ctx(c));
    assert.strictEqual(v({ installerUrl: BASE.replace('https', 'http') + '/x.exe' }).code, 'url');
    assert.strictEqual(v({ installerUrl: 'https://evil.example.com/mailsocket/x.exe' }).code, 'url');
    assert.strictEqual(v({ installerUrl: 'https://updates.example.com/mailsocket-evil/x.exe' }).code, 'url', 'prefix trick');
    assert.strictEqual(v({ installerUrl: `${BASE}/../../evil.exe` }).code, 'url');
    assert.strictEqual(v({ installerUrl: 'https://user:pw@updates.example.com/mailsocket/x.exe' }).code, 'url');
    assert.strictEqual(v({ appFileName: '../MailSocket.exe' }).code, 'app-file');
    assert.strictEqual(v({ appFileName: 'a/b.exe' }).code, 'app-file');
    assert.strictEqual(v({ appFileName: 'Mail&Socket.exe' }).code, 'app-file');
    assert.strictEqual(v({ appFileName: 'MailSocket.bat' }).code, 'app-file');
    assert.strictEqual(v({ installerSha256: 'XYZ' }).code, 'shape');
    assert.strictEqual(v({ version: '1.0.0-rc1' }).code, 'shape');
    assert.strictEqual(v({}, { channel: 'staging' }).code, 'channel');
    assert.strictEqual(v({}, { platform: 'macos-arm64' }).code, 'platform');
    assert.strictEqual(v({}, { currentVersion: '1.0.1' }).code, 'not-newer');
    assert.strictEqual(v({}, { currentVersion: '2.0.0' }).code, 'not-newer');
    assert.strictEqual(v({}, { installedPublishedUtc: '2027-01-01T00:00:00Z' }).code, 'frozen');
    assert.strictEqual(M.validateManifest(signed({ platform: 'macos-arm64', appFileName: 'MailSocket.exe' }), ctx({ platform: 'macos-arm64' })).code, 'app-file', '.app required on macOS');
    assert.deepStrictEqual(M.validateManifest(signed({ platform: 'macos-arm64', appFileName: 'MailSocket.app', installerUrl: `${BASE}/prod/macos-arm64/1.0.1/MailSocket.dmg` }), ctx({ platform: 'macos-arm64' })), { ok: true });
  });

  // ── Updater core with an injected transport ───────────────────────────
  const home = path.join(TMP, 'home');
  const serve = (routes) => async (url) => {
    const r = routes[url];
    if (!r) return { status: 404, headers: {}, body: Readable.from([]) };
    if (r instanceof Error) throw r;
    return { status: r.status || 200, headers: {}, body: typeof r.body === 'function' ? r.body() : Readable.from([Buffer.from(r.body)]) };
  };
  const mkUpdater = (routes, extra = {}) => new Updater({ appVersion: '1.0.0', platform: 'windows', config: { baseUrl: BASE, channel: 'prod', keys }, home, httpGet: serve(routes), ...extra });
  const MURL = `${BASE}/prod/windows/latest.json`;
  const IURL = fields().installerUrl;
  const partFiles = () => { try { return fs.readdirSync(path.join(home, 'updates', '1.0.1')).filter(f => f.endsWith('.part')); } catch (_) { return []; } };

  await test('check(): available, none (404 / same version / postponed), offline (network error, HTTP 500), rejected (tampered), disabled', async () => {
    const m = signed();
    assert.strictEqual((await mkUpdater({ [MURL]: { body: JSON.stringify(m) } }).check()).status, 'available', 'available');
    assert.strictEqual((await mkUpdater({}).check()).status, 'none', 'HTTP 404');
    assert.strictEqual((await mkUpdater({ [MURL]: { body: JSON.stringify(m) } }, { appVersion: '1.0.1' }).check()).status, 'none', 'same version');
    assert.strictEqual((await mkUpdater({ [MURL]: { body: JSON.stringify(m) } }).check({ ignoreVersions: ['1.0.1'] })).status, 'none', 'postponed');
    const mandatory = signed({ mandatory: true });
    assert.strictEqual((await mkUpdater({ [MURL]: { body: JSON.stringify(mandatory) } }).check({ ignoreVersions: ['1.0.1'] })).status, 'available', 'mandatory ignores "Later"');
    assert.strictEqual((await mkUpdater({ [MURL]: new Error('ENOTFOUND') }).check()).status, 'offline', 'network error');
    assert.strictEqual((await mkUpdater({ [MURL]: { status: 500, body: 'x' } }).check()).status, 'offline', 'HTTP 500');
    const t = await mkUpdater({ [MURL]: { body: JSON.stringify({ ...m, installerUrl: m.installerUrl + '.evil' }) } }).check();
    assert.strictEqual(t.status, 'rejected', 'tampered: ' + JSON.stringify(t));
    assert.strictEqual((await mkUpdater({ [MURL]: { body: 'not json' } }).check()).status, 'rejected', 'not json');
    assert.strictEqual((await mkUpdater({ [MURL]: { body: JSON.stringify(m) } }, { config: { baseUrl: '', keys: [] } }).check()).status, 'disabled', 'disabled');
  });

  await test('download(): good file verified and stored; nothing else left behind', async () => {
    const u = mkUpdater({ [IURL]: { body: installer } });
    const file = await u.download(signed());
    assert.ok(fs.readFileSync(file).equals(installer));
    assert.deepStrictEqual(partFiles(), []);
    assert.deepStrictEqual(u.verifyInstaller(file, signed()), { ok: true });
    fs.appendFileSync(file, 'x');
    assert.strictEqual(u.verifyInstaller(file, signed()).ok, false, 're-verify before running catches a change');
  });

  await test('download(): one flipped byte, wrong size, larger than announced are rejected and leave no file', async () => {
    const flipped = Buffer.from(installer); flipped[100] ^= 1;
    await assert.rejects(() => mkUpdater({ [IURL]: { body: flipped } }).download(signed()), /SHA-256 mismatch/);
    await assert.rejects(() => mkUpdater({ [IURL]: { body: installer.subarray(0, 4000) } }).download(signed()), /size mismatch/);
    await assert.rejects(() => mkUpdater({ [IURL]: { body: Buffer.concat([installer, Buffer.alloc(10)]) } }).download(signed()), /larger than announced/);
    await assert.rejects(() => mkUpdater({ [IURL]: { status: 404, body: '' } }).download(signed()), /HTTP 404/);
    assert.deepStrictEqual(partFiles(), []);
    assert.ok(!fs.existsSync(path.join(home, 'updates', '1.0.1', 'installer.exe')), 'no installer left after failures');
  });

  await test('download(): a stalled transfer is aborted by the watchdog; a cancel mid-download leaves no partial file', async () => {
    const stalling = () => { const s = new PassThrough(); s.write(installer.subarray(0, 1000)); return s; }; // never ends
    await assert.rejects(() => mkUpdater({ [IURL]: { body: stalling } }, { stallMs: 300 }).download(signed()), /stalled/);
    assert.deepStrictEqual(partFiles(), []);
    const u = mkUpdater({ [IURL]: { body: stalling } }, { stallMs: 30000 });
    const p = u.download(signed());
    setTimeout(() => u.cancelDownload(), 200);
    await assert.rejects(() => p, /cancelled/);
    assert.deepStrictEqual(partFiles(), []);
  });

  // ── Windows helper, run for real ──────────────────────────────────────
  await test('Windows script: refuses quotes, percent signs, newlines and cmd metacharacters in paths', () => {
    const ok = { pid: 123, installerPath: 'C:\\u\\installer.exe', installDir: 'C:\\Users\\a b\\Programs\\MailSocket', newExe: 'C:\\x\\MailSocket.exe', oldExe: 'C:\\x\\MailSocket.exe', logPath: 'C:\\u\\log.txt' };
    assert.ok(S.buildWindowsScript(ok).includes('/S /D=C:\\Users\\a b\\Programs\\MailSocket'));
    assert.ok(S.buildWindowsScript(ok).trim().endsWith('endlocal'));
    for (const [k, v] of [['installerPath', 'C:\\a"b.exe'], ['installerPath', 'C:\\%TEMP%\\i.exe'], ['installDir', 'C:\\a&calc'], ['installDir', 'C:\\a\nb'], ['newExe', 'C:\\a"&calc&".exe'], ['logPath', 'C:\\%x%']]) {
      assert.throws(() => S.buildWindowsScript({ ...ok, [k]: v }), Error, `${k}=${v}`);
    }
    assert.throws(() => S.buildWindowsScript({ ...ok, pid: '12; calc' }));
  });

  if (process.platform === 'win32') {
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const runHelper = async (name, { installerExe, makeNew }) => {
      const dir = path.join(TMP, name); fs.mkdirSync(dir, { recursive: true });
      const installDir = path.join(dir, 'Mail Socket Dir'); fs.mkdirSync(installDir);
      const oldExe = path.join(installDir, 'MailSocket.exe');
      fs.copyFileSync(process.execPath, oldExe);                       // stands in for the running app (node.exe copy)
      fs.copyFileSync(installerExe, path.join(dir, 'installer.exe'));  // stands in for the NSIS installer
      // The helper script ends with `start "" "<newExe>"`. The "new version" must NOT be a node.exe copy: node without a script is an
      // interactive REPL, which opened a console window that never closed on every run of this suite. attrib.exe exits at once.
      const newExe = path.join(installDir, 'MailSocketNew.exe');
      fs.copyFileSync(path.join(sys32, 'attrib.exe'), newExe);
      const waiter = spawn(oldExe, ['-e', 'setTimeout(()=>{}, 1800)'], { stdio: 'ignore', windowsHide: true }); // holds the exe open for ~1.8 s
      const t0 = Date.now();
      const { logPath } = S.launchHelper({ platform: 'windows', workDir: path.join(dir, 'work'), pid: waiter.pid,
        installerPath: path.join(dir, 'installer.exe'), installDir, newExe, oldExe });
      for (let i = 0; i < 100 && !(fs.existsSync(logPath) && /starting|new version not found/.test(fs.readFileSync(logPath, 'utf8'))); i++) await new Promise(r => setTimeout(r, 200));
      return { log: fs.readFileSync(logPath, 'utf8'), waitedMs: Date.now() - t0, installDir };
    };
    await test('Windows helper (real run): waits for the app PID, runs the installer with /S, then starts the new version', async () => {
      // attrib.exe stands in for the installer: given /S /D=... it exits 0 right away
      const r = await runHelper('win_ok', { installerExe: path.join(sys32, 'attrib.exe') });
      assert.ok(r.waitedMs >= 1200, `did not wait for the app to exit (${r.waitedMs} ms)`);
      assert.match(r.log, /installer exit code 0/);
      assert.match(r.log, /starting new version/);
    });
    await test('Windows helper (real run): a failing installer still ends with the old/installed app being started', async () => {
      // node.exe given "/S" as a script path fails with a non-zero exit code
      const r = await runHelper('win_fail', { installerExe: process.execPath });
      assert.match(r.log, /installer exit code [1-9]\d*/);
      assert.match(r.log, /starting new version|new version not found/);
    });
  }

  // ── macOS helper, with stubbed macOS tools ───────────────────────────
  const sh = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' });
  const posix = (p) => p.replace(/\\/g, '/');
  if (sh.status === 0) {
    const stubs = path.join(TMP, 'stubs'); fs.mkdirSync(stubs, { recursive: true });
    const w = (n, body) => fs.writeFileSync(path.join(stubs, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    w('hdiutil', 'if [ "$1" = attach ]; then while [ "$1" != "-mountpoint" ]; do shift; done; cp -R "$STUB_FIXTURE"/. "$2"/ ; fi; exit 0');
    w('ditto', 'cp -R "$1" "$2"');
    w('xattr', 'exit 0');
    w('open', 'echo "open $*" >> "$STUB_LOG"');
    const runMac = (name, { fixtureHasApp = true, dieOnDitto = false }) => {
      const dir = path.join(TMP, name); fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, 'Apps With Space'); fs.mkdirSync(path.join(dest, 'MailSocket.app', 'Contents'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'MailSocket.app', 'Contents', 'version.txt'), 'old');
      const fixture = path.join(dir, 'dmg'); fs.mkdirSync(fixture, { recursive: true });
      if (fixtureHasApp) { fs.mkdirSync(path.join(fixture, 'MailSocket.app', 'Contents'), { recursive: true }); fs.writeFileSync(path.join(fixture, 'MailSocket.app', 'Contents', 'version.txt'), 'new'); }
      const logPath = path.join(dir, 'u.log'); const stubLog = path.join(dir, 'stub.log');
      const params = path.join(dir, 'p');
      fs.writeFileSync(params, S.buildMacParams({ pid: 99999999, dmgPath: posix(path.join(dir, 'x.dmg')), oldAppPath: posix(path.join(dest, 'MailSocket.app')), destDir: posix(dest), newAppName: 'MailSocket.app', logPath: posix(logPath) }));
      const script = path.join(dir, 'u.sh'); fs.writeFileSync(script, S.MAC_SCRIPT);
      if (dieOnDitto) w('ditto', 'exit 1'); else w('ditto', 'cp -R "$1" "$2"');
      const r = spawnSync('sh', [posix(script), posix(params)], { encoding: 'utf8', env: { ...process.env, PATH: `${posix(stubs)}:${process.env.PATH}`, STUB_FIXTURE: posix(fixture), STUB_LOG: posix(stubLog) } });
      const read = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      return { status: r.status, version: read(path.join(dest, 'MailSocket.app', 'Contents', 'version.txt')), hidden: fs.readdirSync(dest).filter(n => n.startsWith('.')), opened: read(stubLog), log: read(logPath), out: r.stderr };
    };
    await test('macOS helper (stubbed tools): swaps the app in a folder with spaces, removes the backup, opens the new app', () => {
      const r = runMac('mac_ok', {});
      assert.strictEqual(r.status, 0, r.out + r.log);
      assert.strictEqual(r.version, 'new');
      assert.deepStrictEqual(r.hidden, [], 'no staging or backup folder left');
      assert.match(r.opened, /open .*MailSocket\.app/);
    });
    await test('macOS helper (stubbed tools): a dmg without the app, or a failing copy, restores and reopens the OLD app', () => {
      for (const o of [{ fixtureHasApp: false }, { dieOnDitto: true }]) {
        const r = runMac(`mac_fail_${Object.keys(o)[0]}`, o);
        assert.strictEqual(r.status, 1, r.out + r.log);
        assert.strictEqual(r.version, 'old');
        assert.deepStrictEqual(r.hidden, [], 'staging cleaned up');
        assert.match(r.opened, /open .*MailSocket\.app/, 'old app reopened');
        assert.match(r.log, /FAILED/);
      }
    });
  } else {
    console.log('[SKIP] macOS helper tests: no sh available');
  }

  await test('macOS params: single-line values only, bare app name, running bundle detection, writable check', () => {
    assert.throws(() => S.buildMacParams({ pid: 1, dmgPath: 'a\nb', oldAppPath: 'x', destDir: 'y', newAppName: 'M.app', logPath: 'l' }));
    assert.throws(() => S.buildMacParams({ pid: 1, dmgPath: 'a', oldAppPath: 'x', destDir: 'y', newAppName: '../M.app', logPath: 'l' }));
    assert.strictEqual(S.runningAppBundle('/Applications/Mail Socket/MailSocket.app/Contents/MacOS/MailSocket'), '/Applications/Mail Socket/MailSocket.app');
    assert.strictEqual(S.runningAppBundle('/usr/bin/node'), null);
    assert.strictEqual(S.canWriteDir(TMP), true);
    assert.strictEqual(S.canWriteDir(path.join(TMP, 'nope')), false);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (_) { /* a started stand-in exe may still be closing */ }
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
