/**
 * Phase 3: computer keys (AgentKeyStore).
 *  - create / verify / rotate / remove / list, and the file never holds a plaintext key
 *  - plain-language errors for duplicates, reserved and bad names
 *  - createMany is all or nothing
 *  - a corrupt file is moved aside; a read-only install throws and changes nothing
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AgentKeyStore = require('../src/broker/AgentKeyStore');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msk-agent-keys-'));
let n = 0;
function freshPath() { return path.join(root, `case${++n}`, 'agent_keys.json'); }

test('missing file is an empty store and creates no file', () => {
  const p = freshPath();
  const s = new AgentKeyStore({ filePath: p });
  assert.deepStrictEqual(s.list(), []);
  assert.strictEqual(s.problem, null);
  assert.ok(!fs.existsSync(p));
});

test('create returns a msk_ key that verifies; ids and case are canonical', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  const { entry, key } = s.create({ agent: 'claude', label: '  Office laptop ' });
  assert.ok(key.startsWith('msk_') && key.length > 40);
  assert.strictEqual(entry.id, 'Claude-Officelaptop');
  assert.strictEqual(entry.agent, 'Claude');
  assert.strictEqual(entry.label, 'Office laptop');
  assert.strictEqual(entry.rotatedAt, null);
  assert.ok(!('tokenHash' in entry));
  const v = s.verify(key);
  assert.strictEqual(v.id, 'Claude-Officelaptop');
  assert.ok(!('tokenHash' in v));
  assert.ok(s.isActive('claude-officelaptop'));
  assert.strictEqual(s.get('CLAUDE-OFFICELAPTOP').label, 'Office laptop');
});

test('file holds only hashes, and a new store reloads it', () => {
  const p = freshPath();
  const s = new AgentKeyStore({ filePath: p });
  const { key } = s.create({ agent: 'Codex', label: 'Home PC' });
  const text = fs.readFileSync(p, 'utf8');
  assert.ok(!text.includes(key), 'plaintext key must not be in the file');
  assert.ok(!text.includes(key.slice(4)), 'key body must not be in the file');
  const data = JSON.parse(text);
  assert.strictEqual(data.version, 1);
  assert.ok(/^[0-9a-f]{64}$/.test(data.keys['codex-homepc'].tokenHash));
  const again = new AgentKeyStore({ filePath: p });
  assert.strictEqual(again.verify(key).id, 'Codex-Homepc');
});

test('list never includes tokenHash', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  s.create({ agent: 'Claude', label: 'A1' });
  s.create({ agent: 'Antigravity', label: 'B2' });
  const l = s.list();
  assert.strictEqual(l.length, 2);
  for (const e of l) {
    assert.ok(!('tokenHash' in e));
    assert.deepStrictEqual(Object.keys(e).sort(), ['agent', 'createdAt', 'id', 'label', 'lastSeenAt', 'rotatedAt']);
  }
});

test('touch sets lastSeenAt in memory only', () => {
  const p = freshPath();
  const s = new AgentKeyStore({ filePath: p });
  s.create({ agent: 'Claude', label: 'Lap' });
  s.touch('claude-lap');
  assert.ok(s.get('Claude-Lap').lastSeenAt);
  assert.ok(!fs.readFileSync(p, 'utf8').includes('lastSeenAt'));
});

test('rotate replaces the key at once; unknown id is a plain error', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  const { key: oldKey } = s.create({ agent: 'Claude', label: 'Lap' });
  const { entry, key } = s.rotate('claude-lap');
  assert.notStrictEqual(key, oldKey);
  assert.ok(entry.rotatedAt);
  assert.strictEqual(s.verify(oldKey), null);
  assert.strictEqual(s.verify(key).id, 'Claude-Lap');
  assert.throws(() => s.rotate('Claude-Nope'), /There is no computer key called Claude-Nope\./);
});

test('remove revokes the key', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  const { key } = s.create({ agent: 'Claude', label: 'Lap' });
  assert.strictEqual(s.remove('CLAUDE-LAP'), true);
  assert.strictEqual(s.verify(key), null);
  assert.strictEqual(s.isActive('Claude-Lap'), false);
  assert.strictEqual(s.remove('Claude-Lap'), false);
});

test('duplicate, reserved and bad names give plain errors', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  s.create({ agent: 'Claude', label: 'Office laptop' });
  assert.throws(() => s.create({ agent: 'CLAUDE', label: 'office-LAPTOP' }), /^Error: You already have Claude on Office laptop\.$/);
  assert.throws(() => s.create({ agent: 'Claude', label: 'host' }), /That name is reserved\./);
  // a name that starts with a number gets "Pc" in front instead of an error ("1st PC" -> Claude-Pc1stpc)
  assert.strictEqual(s.create({ agent: 'Claude', label: '1st PC' }).entry.id, 'Claude-Pc1stpc');
  assert.throws(() => s.create({ agent: 'Claude', label: '!!!' }), /Use letters and numbers only/);
  assert.throws(() => s.create({ agent: 'Claude', label: 'A'.repeat(21) }), /Use letters and numbers only/);
  assert.throws(() => s.create({ agent: 'Claude', label: '' }), /1 to 40 characters/);
  assert.throws(() => s.create({ agent: 'Gemini', label: 'Lap' }), /Pick Claude, Codex or Antigravity/);
  assert.strictEqual(s.list().length, 2, 'Office laptop and 1st PC; none of the refused names was saved');
});

test('slugFor and instanceIdFor helpers', () => {
  assert.strictEqual(AgentKeyStore.slugFor('office LAPTOP 2'), 'Officelaptop2');
  assert.strictEqual(AgentKeyStore.slugFor('2nd'), 'Pc2nd');
  assert.strictEqual(AgentKeyStore.instanceIdFor('codex', 'Home PC'), 'Codex-Homepc');
  assert.strictEqual(AgentKeyStore.instanceIdFor('nobody', 'Home PC'), null);
});

test('createMany makes one key per agent, and is all or nothing', () => {
  const p = freshPath();
  const s = new AgentKeyStore({ filePath: p });
  const out = s.createMany({ label: 'Studio', agents: ['claude', 'Codex'] });
  assert.strictEqual(out.computer, 'Studio');
  assert.deepStrictEqual(out.keys.map(k => k.id), ['Claude-Studio', 'Codex-Studio']);
  for (const k of out.keys) assert.strictEqual(s.verify(k.key).id, k.id);

  // Antigravity is new, Claude already exists -> nothing saved.
  const before = fs.readFileSync(p, 'utf8');
  assert.throws(() => s.createMany({ label: 'Studio', agents: ['Antigravity', 'Claude'] }), /You already have Claude on Studio\./);
  assert.strictEqual(s.isActive('Antigravity-Studio'), false);
  assert.strictEqual(fs.readFileSync(p, 'utf8'), before);
  // Same agent twice in one request is refused too.
  assert.throws(() => s.createMany({ label: 'Den', agents: ['Codex', 'codex'] }), /You already have Codex on Den\./);
  assert.strictEqual(s.isActive('Codex-Den'), false);
  assert.throws(() => s.createMany({ label: 'Den', agents: [] }), /Tick at least one agent/);
});

test('corrupt file is moved aside, store starts empty and logs an error', () => {
  const p = freshPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '{ not json');
  const logs = [];
  const s = new AgentKeyStore({ filePath: p, logger: { log: e => logs.push(e) } });
  assert.deepStrictEqual(s.list(), []);
  assert.strictEqual(s.problem, 'Computer keys could not be read. Add the computers again.');
  assert.ok(!fs.existsSync(p));
  const aside = fs.readdirSync(path.dirname(p)).filter(f => f.startsWith('agent_keys.json.bad-'));
  assert.strictEqual(aside.length, 1);
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0].level, 'ERROR');
  assert.strictEqual(logs[0].type, 'AGENT_KEYS_CORRUPT');
  // A store with a problem can still add keys again.
  s.create({ agent: 'Claude', label: 'Lap' });
  assert.ok(fs.existsSync(p));
});

test('wrong-shape file is treated as corrupt', () => {
  const p = freshPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, keys: { x: { id: 'Claude-X', agent: 'Claude' } } }));
  const s = new AgentKeyStore({ filePath: p });
  assert.strictEqual(s.list().length, 0);
  assert.ok(s.problem);
});

test('read-only install: create/rotate throw and memory is unchanged', () => {
  const okPath = freshPath();
  const s = new AgentKeyStore({ filePath: okPath });
  const { key } = s.create({ agent: 'Claude', label: 'Lap' });
  // Point the store at a path whose parent is a file, so every save fails.
  const blocker = path.join(root, `blocker${++n}`);
  fs.writeFileSync(blocker, 'x');
  s.filePath = path.join(blocker, 'agent_keys.json');
  const msg = /^Error: MailSocket can't save computer keys on this install \(the data folder is read-only\)\.$/;
  assert.throws(() => s.create({ agent: 'Codex', label: 'Lap' }), msg);
  assert.strictEqual(s.isActive('Codex-Lap'), false);
  assert.throws(() => s.rotate('Claude-Lap'), msg);
  assert.strictEqual(s.verify(key).id, 'Claude-Lap', 'old key still works after a failed rotate');
  assert.strictEqual(s.get('Claude-Lap').rotatedAt, null);
  assert.throws(() => s.createMany({ label: 'Den', agents: ['Claude'] }), msg);
  assert.strictEqual(s.list().length, 1);

  const fresh = new AgentKeyStore({ filePath: path.join(blocker, 'other.json') });
  assert.throws(() => fresh.create({ agent: 'Claude', label: 'Lap' }), msg);
  assert.deepStrictEqual(fresh.list(), []);
});

test('verify rejects non-msk, too-long, non-string and unknown tokens', () => {
  const s = new AgentKeyStore({ filePath: freshPath() });
  const { key } = s.create({ agent: 'Claude', label: 'Lap' });
  assert.strictEqual(s.verify(key.slice(4)), null);
  assert.strictEqual(s.verify('MSK_' + key.slice(4)), null);
  assert.strictEqual(s.verify('msk_' + 'a'.repeat(97)), null);
  assert.strictEqual(s.verify(key + 'x'.repeat(100)), null);
  assert.strictEqual(s.verify(null), null);
  assert.strictEqual(s.verify(12345), null);
  assert.strictEqual(s.verify({ toString: () => key }), null);
  assert.strictEqual(s.verify('msk_unknown'), null);
});

try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
console.log(`AGENT KEYS SUMMARY: ${passed} PASSED, ${failed} FAILED`);
process.exit(failed ? 1 : 0);
