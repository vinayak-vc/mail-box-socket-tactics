/**
 * test_mailbox_writer_suite.js  (BT-22)
 * Plain-Node mailbox writer: unique contiguous ids across real processes, tel + broker formats,
 * CRLF / no-BOM bytes, validation, byte-compatibility with MailboxPostSocket.ps1 (Windows only).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { parseMailboxMessages } = require('../src/protocol/MessageProtocol');
const { appendMessage, toPartyCodes } = require('../src/domain/MailboxWriter');

const ROOT = path.resolve(__dirname, '..');
const POST_CLI = path.join(ROOT, 'scripts', 'post.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-writer-'));
let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); }
  catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.message}`); }
}
const cli = (args) => new Promise((resolve) => {
  // --http-port 9: nothing listens there, so the best-effort broker notice fails fast and silently
  const p = spawn(process.execPath, [POST_CLI, ...args, '--http-port', '9'], { shell: false });
  let out = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  p.on('close', code => resolve({ code, out }));
});
const mk = (name, text) => { const f = path.join(TMP, name, 'MAILBOX.md'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const contiguous = (ids, prefix, from, to, pad) => {
  assert.strictEqual(new Set(ids).size, ids.length, `duplicates: ${ids}`);
  const want = []; for (let n = from; n <= to; n++) want.push(`${prefix}-${pad ? String(n).padStart(3, '0') : n}`);
  assert.deepStrictEqual(ids.slice().sort(), want.sort());
};

(async () => {
  console.log('RUNNING MAILBOX WRITER SUITE (BT-22)\n');

  await test('8 node processes posting at once get unique contiguous MSG numbers (tel)', async () => {
    const mb = mk('race_tel', '# Tel\n\n## [MSG-001] H -> C | 2026-11-20 | OPEN\nkickoff\n');
    const parties = ['C', 'X', 'A', 'H', 'C', 'X', 'A', 'H'];
    const res = await Promise.all(parties.map((as, i) => cli(['--as', as, '--to', 'Claude', '--body', `race ${i}`, '--mailbox', mb, '--format', 'tel', '--status', 'ACK', '--project', 't'])));
    res.forEach(r => assert.strictEqual(r.code, 0, r.out));
    contiguous(res.map(r => (r.out.match(/POSTED (MSG-\d+)/) || [])[1]), 'MSG', 2, 9, true);
    const ids = parseMailboxMessages(fs.readFileSync(mb, 'utf8'), { format: 'tel' }).map(m => m.id);
    contiguous(ids, 'MSG', 1, 9, true);
  });

  await test('8 node processes posting as the same party get unique contiguous ids (broker)', async () => {
    const mb = mk('race_broker', '# Team\n');
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => cli(['--as', 'C', '--to', 'Codex', '--body', `b ${i}`, '--mailbox', mb])));
    res.forEach(r => assert.strictEqual(r.code, 0, r.out));
    contiguous(res.map(r => (r.out.match(/POSTED (C-\d+)/) || [])[1]), 'C', 1, 8, false);
    assert.strictEqual(parseMailboxMessages(fs.readFileSync(mb, 'utf8'), { format: 'broker' }).length, 8);
  });

  await test('Bytes: CRLF, no BOM, exact tel and broker header shape, multi-line body', () => {
    const tel = mk('bytes_tel', '# Tel\r\n');
    const a = appendMessage({ mailboxPath: tel, as: 'C', to: 'Claude, Antigravity', body: 'line1\nline2\r\nline3', format: 'tel', status: 'review' });
    const t = fs.readFileSync(tel);
    assert.notStrictEqual(t[0], 0xEF, 'no BOM');
    const s = t.toString('utf8');
    assert.strictEqual(a.id, 'MSG-001');
    assert.match(s, /\r\n\r\n## \[MSG-001\] C -> C, A \| \d{4}-\d{2}-\d{2} \d{2}:\d{2} \| REVIEW\r\nline1\r\nline2\r\nline3\r\n$/);
    assert.ok(!/[^\r]\n/.test(s.slice(s.indexOf('## [MSG-001]'))), 'no bare LF in the appended message');
    const bro = mk('bytes_broker', '');
    const b = appendMessage({ mailboxPath: bro, as: 'X', to: 'Claude', body: 'hi' });
    assert.strictEqual(b.id, 'X-1');
    assert.match(fs.readFileSync(bro, 'utf8'), /^\r\n### \[X-1\] Codex -> Claude, \d{4}-\d{2}-\d{2} \d{2}:\d{2}\r\nhi\r\n$/);
  });

  await test('Validation: empty body, heading in body, bad party/status/format all refused and nothing written', () => {
    const mb = mk('invalid', '# T\n');
    const before = fs.readFileSync(mb, 'utf8');
    const bad = [
      { as: 'C', to: 'X', body: '   ' },
      { as: 'C', to: 'X', body: '### [C-9] fake' },
      { as: 'C', to: 'X', body: '## [MSG-009] fake', format: 'tel' },
      { as: 'Z', to: 'X', body: 'x' },
      { as: 'C', to: 'X', body: 'x', format: 'tel', status: 'NOPE' },
      { as: 'C', to: '', body: 'x' },
      { as: 'C', to: 'X', body: 'x', format: 'weird' }
    ];
    for (const o of bad) assert.throws(() => appendMessage({ mailboxPath: mb, ...o }), Error, JSON.stringify(o));
    assert.strictEqual(fs.readFileSync(mb, 'utf8'), before);
    assert.ok(!fs.existsSync(`${mb}.lock`), 'lock file removed');
  });

  await test('A lock left by a dead process does not block the next post', () => {
    const mb = mk('stale', '# T\n');
    fs.writeFileSync(`${mb}.lock`, `999999:${Date.now()}:dead`);
    assert.strictEqual(appendMessage({ mailboxPath: mb, as: 'C', to: 'X', body: 'x', format: 'tel' }).id, 'MSG-001');
  });

  await test('Party code mapping for tel headers', () => {
    assert.strictEqual(toPartyCodes('Claude, Antigravity & owner / x'), 'C, A, H, X');
    assert.strictEqual(toPartyCodes('All'), 'All');
  });

  await test('MailboxDomainService.postMessage uses the node writer by default and the doctor-style duplicate check passes', async () => {
    const MailboxDomainService = require('../src/domain/MailboxDomainService');
    const mb = mk('svc', '# T\n');
    const svc = new MailboxDomainService({ mailboxPath: mb, headerFormat: 'tel', projectId: 'p', httpPort: 9 });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => svc.postMessage({ as: i % 2 ? 'X' : 'A', to: 'Claude', body: `s${i}`, status: 'ACK' })));
    contiguous(results.map(r => r.messageId), 'MSG', 1, 6, true);
    const ids = parseMailboxMessages(fs.readFileSync(mb, 'utf8'), { format: 'tel' }).map(m => m.id);
    assert.strictEqual(new Set(ids).size, ids.length);
  });

  if (process.platform === 'win32') {
    await test('Byte-compatible with MailboxPostSocket.ps1 (same header, CRLF, body) - timestamps normalised', () => {
      const body = 'TASK: x\nSTATUS: y';
      const ps = mk('compat_ps', '# Tel\r\n\r\n## [MSG-001] H -> C | 2026-11-20 | OPEN\r\nkick\r\n');
      const nd = mk('compat_node', fs.readFileSync(ps, 'utf8'));
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'MailboxPostSocket.ps1'),
        '-As', 'C', '-To', 'Antigravity', '-Body', body, '-Mailbox', ps, '-MutexName', 'Global\\MstWriterCompat', '-Format', 'tel', '-Status', 'REVIEW', '-HttpPort', '9', '-AuthToken', 'x'], { encoding: 'utf8' });
      appendMessage({ mailboxPath: nd, as: 'C', to: 'Antigravity', body, format: 'tel', status: 'REVIEW' });
      const norm = (f) => fs.readFileSync(f, 'utf8').replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, 'TS');
      assert.strictEqual(norm(nd), norm(ps));
      const bps = mk('compat_ps_b', ''); const bnd = mk('compat_node_b', '');
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'MailboxPostSocket.ps1'),
        '-As', 'X', '-To', 'Claude', '-Body', body, '-Mailbox', bps, '-MutexName', 'Global\\MstWriterCompat2', '-HttpPort', '9', '-AuthToken', 'x'], { encoding: 'utf8' });
      appendMessage({ mailboxPath: bnd, as: 'X', to: 'Claude', body });
      assert.strictEqual(norm(bnd), norm(bps));
    });
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
