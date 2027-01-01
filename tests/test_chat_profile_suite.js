/**
 * House + character profile, crest pictures, Room chat and one-to-one chat (Hogwarts theme).
 * Two brokers in one process: the HOST and a JOINED computer (config/remote.json pointing at the host).
 *  - profile: default character per house, the next free one when it is taken, validation, owner / this-computer guards
 *  - crest pictures from <home>/crests, only for the four houses
 *  - Room messages for everyone, one-to-one only for the two people in it (host <-> computer, computer <-> computer)
 *  - text limits, rate limit, AI helper and owner keys refused on /api/v1/chat
 *  - a joined computer's dashboard chats through its own broker (passed on to the host with its key)
 *  - the chat survives a host restart; no answer ever contains a computer key
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const EventBroker = require('../src/broker/EventBroker');
const ChatStore = require('../src/broker/ChatStore');
const TeamConfig = require('../src/setup/TeamConfig');
const { HOUSES, CAST } = require('../src/config/HogwartsCast');
const { getFreePorts } = require('./free_port');

const HOST_OWNER = 'host-owner-token-for-chat-tests-0123456789';
const JOIN_OWNER = 'join-owner-token-for-chat-tests-0123456789';
const AGENT_TYPE_TOKEN = 'claude-type-token-for-chat-tests-0123456789';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

// every answer (except the owner's own "Add a computer" answer, which hands out the key once by design) is checked for keys
const answers = [];

function request(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const out = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(out); } catch (_) {}
        if (!urlPath.startsWith('/api/agent-keys')) answers.push(`${method} ${urlPath}: ${out}`);
        resolve({ status: res.statusCode, json, raw: out, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function makeBroker(root, name, ports, authToken, extra = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  if (!fs.existsSync(mailboxPath)) fs.writeFileSync(mailboxPath, `# ${name}\n`);
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: `Global\\MailSocket-chat-${name}`,
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  return {
    dir,
    configDir: path.join(dir, 'config'),
    broker: new EventBroker({
      port: ports[0], httpPort: ports[1], authToken, projectList: [def], defaultProject: 'alpha',
      registryPath: path.join(dir, 'reg.json'), logFilePath: path.join(dir, 'log.jsonl'), appsPath: path.join(dir, 'apps.json'),
      appRequestsPath: path.join(dir, 'req.json'), usageStoragePath: path.join(dir, 'usage.json'),
      localConfigPath: path.join(dir, 'config', 'local.json'), agentKeysPath: path.join(dir, 'agent_keys.json'),
      chatPath: path.join(dir, 'chat.json'), backup: { enabled: false }, agentTokens: {}, ...extra
    })
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-chat-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const [hw, hh, jw, jh, rw, rh] = await getFreePorts(6);
  let host = makeBroker(tmp, 'host', [hw, hh], HOST_OWNER, { agentTokens: { Claude: AGENT_TYPE_TOKEN } });
  const joiner = makeBroker(tmp, 'joiner', [jw, jh], JOIN_OWNER);
  let restore = silence();
  try { await host.broker.start(); await joiner.broker.start(); } finally { restore(); }
  let hostPort = hh;
  const hostUrl = `http://127.0.0.1:${hh}`;
  const hostOrigin = () => ({ Origin: `http://127.0.0.1:${hostPort}` });
  const joinOrigin = { Origin: `http://127.0.0.1:${jh}` };
  const keys = {}; // computer label -> its computer key (test only; never printed)

  const addComputer = async (label) => {
    const r = await request(hostPort, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label, agents: ['Claude'] }, headers: hostOrigin() });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    keys[label] = JSON.parse(r.json.joinFile).tokens.Claude;
    assert.ok(/^msk_/.test(keys[label]));
  };
  const v1 = (label, method, urlPath, body) => request(hostPort, method, urlPath, { token: keys[label], body });
  const hostChat = (since = 0) => request(hostPort, 'GET', `/api/chat?since=${since}`, { token: HOST_OWNER });
  const hostSend = (body) => request(hostPort, 'POST', '/api/chat', { token: HOST_OWNER, body, headers: hostOrigin() });
  const texts = (r) => r.json.messages.map(m => m.text);

  try {
    await test('Cast: four houses, real names, the first of each house is its default', () => {
      assert.deepStrictEqual(HOUSES.map(h => h.id), ['gryffindor', 'slytherin', 'ravenclaw', 'hufflepuff']);
      assert.deepStrictEqual(HOUSES.map(h => CAST[h.id][0].name), ['Harry Potter', 'Severus Snape', 'Luna Lovegood', 'Cedric Diggory']);
      for (const h of HOUSES) {
        assert.ok(CAST[h.id].length >= 12 && CAST[h.id].length <= 18, `${h.id} has ${CAST[h.id].length}`);
        for (const c of CAST[h.id]) assert.ok(['Student', 'Professor', 'Founder', 'Ghost', 'Alumnus'].includes(c.role), c.name);
        assert.ok(CAST[h.id].some(c => c.role === 'Founder') && CAST[h.id].some(c => c.role === 'Ghost'));
      }
      const all = HOUSES.flatMap(h => CAST[h.id].map(c => c.name));
      assert.strictEqual(new Set(all).size, all.length, 'every name is in one house only');
    });

    await test('No profile yet: GET /api/profile and the snapshot say null (the dashboard then asks "Which house?")', async () => {
      const r = await request(hostPort, 'GET', '/api/profile', { token: HOST_OWNER });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.json.profile, null);
      assert.strictEqual(r.json.houses.length, 4);
      assert.strictEqual(r.json.cast.gryffindor[0].name, 'Harry Potter');
      assert.deepStrictEqual(r.json.taken, []);
      assert.deepStrictEqual(r.json.crests, { gryffindor: false, slytherin: false, ravenclaw: false, hufflepuff: false });
      const snap = await request(hostPort, 'GET', '/api/snapshot', { token: HOST_OWNER });
      assert.strictEqual(snap.status, 200);
      assert.ok('profile' in snap.json && snap.json.profile === null);
    });

    await test('Profile is for the owner; changes only in MailSocket on this computer', async () => {
      assert.strictEqual((await request(hostPort, 'GET', '/api/profile')).status, 401);
      assert.strictEqual((await request(hostPort, 'PUT', '/api/profile', { body: { house: 'gryffindor' }, headers: hostOrigin() })).status, 401);
      assert.strictEqual((await request(hostPort, 'PUT', '/api/profile', { token: AGENT_TYPE_TOKEN, body: { house: 'gryffindor' }, headers: hostOrigin() })).status, 403);
      const noOrigin = await request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body: { house: 'gryffindor' } });
      assert.strictEqual(noOrigin.status, 403);
      assert.ok(/on this computer/.test(noOrigin.json.error));
      const remote = await request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body: { house: 'gryffindor' }, headers: { ...hostOrigin(), 'X-Forwarded-For': '203.0.113.5' } });
      assert.strictEqual(remote.status, 403, 'a request through a tunnel is not "this computer"');
    });

    await test('Pick a house: the house default character is given; the look stays Default', async () => {
      const r = await request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body: { house: 'gryffindor' }, headers: hostOrigin() });
      assert.strictEqual(r.status, 200, r.raw);
      assert.deepStrictEqual(r.json.profile, { house: 'gryffindor', character: 'Harry Potter', theme: 'default' });
      const saved = JSON.parse(fs.readFileSync(path.join(host.configDir, 'local.json'), 'utf8'));
      assert.deepStrictEqual(saved.profile, r.json.profile);
      const snap = await request(hostPort, 'GET', '/api/snapshot', { token: HOST_OWNER });
      assert.deepStrictEqual(snap.json.profile, r.json.profile);
    });

    await test('Profile checks: house, character of that house, look default|hogwarts', async () => {
      const put = (body) => request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body, headers: hostOrigin() });
      let r = await put({ house: 'hogsmeade' });
      assert.strictEqual(r.status, 400); assert.ok(/four houses/.test(r.json.error));
      r = await put({ character: 'Draco Malfoy' });
      assert.strictEqual(r.status, 400); assert.ok(/not one of the Gryffindor characters/.test(r.json.error), r.json.error);
      r = await put({ theme: 'dark' });
      assert.strictEqual(r.status, 400); assert.ok(/default|hogwarts/.test(r.json.error));
      r = await put({ character: 42 });
      assert.strictEqual(r.status, 400);
      r = await put('{not json');
      assert.strictEqual(r.status, 400);
      r = await put({ character: '  hermione   granger ' });
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.profile.character, 'Hermione Granger', 'case and spaces forgiven');
      r = await put({ theme: 'hogwarts' });
      assert.deepStrictEqual(r.json.profile, { house: 'gryffindor', character: 'Hermione Granger', theme: 'hogwarts' });
      r = await put({ house: 'gryffindor' });
      assert.strictEqual(r.json.profile.character, 'Hermione Granger', 'same house: the character stays');
      r = await put({ house: 'hufflepuff', character: 'Newt Scamander' });
      assert.deepStrictEqual(r.json.profile, { house: 'hufflepuff', character: 'Newt Scamander', theme: 'hogwarts' });
      r = await put({ house: 'gryffindor', theme: 'default' });
      assert.deepStrictEqual(r.json.profile, { house: 'gryffindor', character: 'Harry Potter', theme: 'default' });
    });

    await test('Crest pictures from <home>/crests: listed and served for the four houses only', async () => {
      fs.mkdirSync(path.join(host.dir, 'crests'), { recursive: true });
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#0e1a40"/></svg>';
      fs.writeFileSync(path.join(host.dir, 'crests', 'ravenclaw.svg'), svg);
      fs.writeFileSync(path.join(host.dir, 'crests', 'gryffindor.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      fs.writeFileSync(path.join(host.configDir, 'secret.svg'), '<svg/>');
      const p = await request(hostPort, 'GET', '/api/profile', { token: HOST_OWNER });
      assert.deepStrictEqual(p.json.crests, { gryffindor: true, slytherin: false, ravenclaw: true, hufflepuff: false });
      const r = await request(hostPort, 'GET', '/api/theme/crest/ravenclaw');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.headers['content-type'], 'image/svg+xml');
      assert.strictEqual(r.raw, svg);
      assert.ok(/sandbox/.test(r.headers['content-security-policy']));
      const png = await request(hostPort, 'GET', '/api/theme/crest/gryffindor');
      assert.strictEqual(png.headers['content-type'], 'image/png');
      assert.strictEqual((await request(hostPort, 'GET', '/api/theme/crest/slytherin')).status, 404, 'no picture for that house');
      for (const bad of ['dragon', 'Ravenclaw', '..%2Fconfig%2Fsecret', '..%5Cconfig%5Csecret', 'ravenclaw.svg']) {
        assert.strictEqual((await request(hostPort, 'GET', `/api/theme/crest/${bad}`)).status, 404, bad);
      }
      // "/api/theme/crest/%2e%2e" is read as "/api/theme/" by the address parser: it never reaches the crest route
      const dots = await request(hostPort, 'GET', '/api/theme/crest/%2e%2e');
      assert.ok(!/^image\//.test(String(dots.headers['content-type'])), 'no picture served');
      const remote = await request(hostPort, 'GET', '/api/theme/crest/ravenclaw', { headers: { 'X-Forwarded-For': '203.0.113.5' } });
      assert.strictEqual(remote.status, 401, 'a remote viewer needs a key');
    });

    await test('Room members: the host and one member per joined computer (several keys = one member)', async () => {
      await addComputer('Alpha');
      await addComputer('Beta');
      await addComputer('Gamma');
      const more = await request(hostPort, 'POST', '/api/agent-keys', { token: HOST_OWNER, body: { label: 'Alpha', agents: ['Codex'] }, headers: hostOrigin() });
      keys.AlphaCodex = JSON.parse(more.json.joinFile).tokens.Codex;
      const r = await hostChat();
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.json.me, 'host');
      assert.deepStrictEqual(r.json.members.map(m => m.member), ['host', 'Alpha', 'Beta', 'Gamma']);
      const h = r.json.members[0];
      assert.deepStrictEqual([h.name, h.house, h.character, h.online], ['Harry Potter', 'gryffindor', 'Harry Potter', true]);
      const a = r.json.members[1];
      assert.deepStrictEqual([a.name, a.house, a.label, a.online], ['Alpha', null, 'Alpha', false]);
    });

    await test('A computer tells its house and character; taken names are skipped for the next person', async () => {
      const r = await v1('Alpha', 'POST', '/api/v1/chat', { text: 'Hello from Alpha', profile: { house: 'slytherin', character: 'Severus Snape' } });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.json.message.fromName, 'Severus Snape');
      assert.strictEqual(r.json.message.fromHouse, 'slytherin');
      assert.strictEqual(r.json.message.from, 'Alpha');
      const p = await request(hostPort, 'GET', '/api/profile', { token: HOST_OWNER });
      assert.deepStrictEqual(p.json.taken, ['Severus Snape']);
      const put = await request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body: { house: 'slytherin' }, headers: hostOrigin() });
      assert.strictEqual(put.json.profile.character, 'Draco Malfoy', 'the house default is taken: the next free one');
      await request(hostPort, 'PUT', '/api/profile', { token: HOST_OWNER, body: { house: 'gryffindor' }, headers: hostOrigin() });
      const m = (await hostChat()).json.members.find(x => x.member === 'Alpha');
      assert.deepStrictEqual([m.name, m.house, m.online], ['Severus Snape', 'slytherin', true]);
      // a profile that is not valid is ignored (the message still goes)
      const odd = await v1('Beta', 'POST', '/api/v1/chat', { text: 'hi', profile: { house: 'gryffindor', character: 'Draco Malfoy' } });
      assert.strictEqual(odd.status, 200);
      assert.strictEqual(odd.json.message.fromName, 'Beta');
      // the other key of the same computer is the same member
      const codex = await request(hostPort, 'GET', '/api/v1/chat', { token: keys.AlphaCodex });
      assert.strictEqual(codex.json.me, 'Alpha');
    });

    let lastRoomId;
    await test('A Room message is seen by everyone', async () => {
      const r = await hostSend({ text: '  Hello Room  ' });
      assert.strictEqual(r.status, 200, r.raw);
      assert.deepStrictEqual([r.json.message.text, r.json.message.to, r.json.message.from, r.json.message.fromName], ['Hello Room', null, 'host', 'Harry Potter']);
      assert.ok(Number.isInteger(r.json.message.id) && !Number.isNaN(Date.parse(r.json.message.at)));
      lastRoomId = r.json.message.id;
      for (const who of ['Alpha', 'Beta', 'Gamma']) {
        const g = await v1(who, 'GET', '/api/v1/chat?since=0');
        assert.strictEqual(g.json.me, who);
        assert.ok(texts(g).includes('Hello Room'), who);
        assert.ok(texts(g).includes('Hello from Alpha'), who);
      }
      const since = await v1('Beta', 'GET', `/api/v1/chat?since=${lastRoomId}`);
      assert.deepStrictEqual(texts(since), [], 'since: only newer messages');
    });

    await test('One-to-one: host <-> computer, only the two of them see it', async () => {
      const r = await hostSend({ text: 'Owl to Alpha', to: 'alpha' });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.json.message.to, 'Alpha');
      assert.ok(texts(await v1('Alpha', 'GET', '/api/v1/chat')).includes('Owl to Alpha'));
      assert.ok(!texts(await v1('Beta', 'GET', '/api/v1/chat')).includes('Owl to Alpha'));
      assert.ok(texts(await hostChat()).includes('Owl to Alpha'));
      const back = await v1('Alpha', 'POST', '/api/v1/chat', { text: 'Owl back to host', to: 'host' });
      assert.strictEqual(back.status, 200);
      assert.ok(texts(await hostChat()).includes('Owl back to host'));
      assert.ok(!texts(await v1('Gamma', 'GET', '/api/v1/chat')).includes('Owl back to host'));
    });

    await test('One-to-one: computer <-> computer, the host does not see it', async () => {
      const r = await v1('Alpha', 'POST', '/api/v1/chat', { text: 'Alpha to Beta only', to: 'Beta' });
      assert.strictEqual(r.status, 200, r.raw);
      assert.ok(texts(await v1('Beta', 'GET', '/api/v1/chat')).includes('Alpha to Beta only'));
      assert.ok(texts(await v1('Alpha', 'GET', '/api/v1/chat')).includes('Alpha to Beta only'));
      assert.ok(!texts(await v1('Gamma', 'GET', '/api/v1/chat')).includes('Alpha to Beta only'));
      assert.ok(!texts(await hostChat()).includes('Alpha to Beta only'));
      const nobody = await v1('Alpha', 'POST', '/api/v1/chat', { text: 'x', to: 'Nobody' });
      assert.strictEqual(nobody.status, 400); assert.ok(/not in this Room/.test(nobody.json.error));
      const self = await v1('Alpha', 'POST', '/api/v1/chat', { text: 'x', to: 'Alpha' });
      assert.strictEqual(self.status, 400); assert.ok(/yourself/.test(self.json.error));
    });

    await test('Text: 1 to 2000 characters after trimming', async () => {
      for (const text of ['', '    ', undefined, 5]) {
        const r = await hostSend({ text });
        assert.strictEqual(r.status, 400, String(text)); assert.ok(/Write a message/.test(r.json.error));
      }
      const long = await hostSend({ text: 'x'.repeat(2001) });
      assert.strictEqual(long.status, 400); assert.ok(/at most 2000/.test(long.json.error));
      const max = await hostSend({ text: 'y'.repeat(2000) });
      assert.strictEqual(max.status, 200);
    });

    await test('At most 30 messages a minute per person', async () => {
      for (let i = 0; i < 30; i++) {
        const r = await v1('Gamma', 'POST', '/api/v1/chat', { text: `msg ${i}` });
        assert.strictEqual(r.status, 200, `message ${i}: ${r.raw}`);
      }
      const over = await v1('Gamma', 'POST', '/api/v1/chat', { text: 'one too many' });
      assert.strictEqual(over.status, 429);
      assert.ok(/too fast/.test(over.json.error));
      assert.strictEqual((await v1('Beta', 'POST', '/api/v1/chat', { text: 'others can still write' })).status, 200);
    });

    await test('Chat routes: owner token, AI helper token and no key are refused on /api/v1/chat; host chat guards', async () => {
      const owner = await request(hostPort, 'GET', '/api/v1/chat', { token: HOST_OWNER });
      assert.strictEqual(owner.status, 403); assert.ok(/only for joined computers/.test(owner.json.error));
      const agent = await request(hostPort, 'POST', '/api/v1/chat', { token: AGENT_TYPE_TOKEN, body: { text: 'hi' } });
      assert.strictEqual(agent.status, 403);
      assert.strictEqual((await request(hostPort, 'POST', '/api/v1/chat', { body: { text: 'hi' } })).status, 401);
      assert.strictEqual((await request(hostPort, 'GET', '/api/v1/chat', { token: 'msk_not_a_real_key_000000000000000000' })).status, 401);
      assert.strictEqual((await request(hostPort, 'GET', '/api/v1/chat', { headers: { 'X-Forwarded-For': '203.0.113.5' } })).status, 401);
      // the host's own chat: owner only, sending only from this computer
      assert.strictEqual((await request(hostPort, 'GET', '/api/chat')).status, 401);
      assert.strictEqual((await request(hostPort, 'GET', '/api/chat', { token: keys.Alpha })).status, 403);
      assert.strictEqual((await request(hostPort, 'POST', '/api/chat', { token: HOST_OWNER, body: { text: 'hi' } })).status, 403, 'needs Origin');
    });

    await test('A joined computer chats through its own broker (passed on to the host with its key)', async () => {
      await addComputer('Delta');
      TeamConfig.writeTeamFile(joiner.configDir, { url: hostUrl, tokens: { Claude: keys.Delta }, projectUuids: {} });
      // first run on the joined computer: the house default (Luna) is free in the host's Room
      const put = await request(jh, 'PUT', '/api/profile', { token: JOIN_OWNER, body: { house: 'ravenclaw' }, headers: joinOrigin });
      assert.strictEqual(put.status, 200, put.raw);
      assert.strictEqual(put.json.profile.character, 'Luna Lovegood');
      const g = await request(jh, 'GET', '/api/chat?since=0', { token: JOIN_OWNER });
      assert.strictEqual(g.status, 200, g.raw);
      assert.strictEqual(g.json.me, 'Delta');
      assert.strictEqual(g.json.joined, true);
      assert.ok(texts(g).includes('Hello Room'));
      assert.ok(!texts(g).includes('Alpha to Beta only') && !texts(g).includes('Owl to Alpha'));
      const d = g.json.members.find(m => m.member === 'Delta');
      assert.deepStrictEqual([d.name, d.house, d.online], ['Luna Lovegood', 'ravenclaw', true], 'the profile went along with the GET');
      const sent = await request(jh, 'POST', '/api/chat', { token: JOIN_OWNER, body: { text: 'Owl from Delta', to: 'host' }, headers: joinOrigin });
      assert.strictEqual(sent.status, 200, sent.raw);
      assert.deepStrictEqual([sent.json.message.from, sent.json.message.fromName, sent.json.message.fromHouse], ['Delta', 'Luna Lovegood', 'ravenclaw']);
      const onHost = (await hostChat()).json.messages.find(m => m.text === 'Owl from Delta');
      assert.ok(onHost && onHost.to === 'host');
      // Delta is now taken in the host's Room
      const taken = (await request(hostPort, 'GET', '/api/profile', { token: HOST_OWNER })).json.taken;
      assert.ok(taken.includes('Luna Lovegood') && taken.includes('Severus Snape'));
      // guards stay on the joined computer too
      assert.strictEqual((await request(jh, 'POST', '/api/chat', { token: JOIN_OWNER, body: { text: 'hi' } })).status, 403);
      assert.strictEqual((await request(jh, 'GET', '/api/chat')).status, 401);
      // host errors come back in plain words
      const tooLong = await request(jh, 'POST', '/api/chat', { token: JOIN_OWNER, body: { text: 'z'.repeat(2001) }, headers: joinOrigin });
      assert.strictEqual(tooLong.status, 400); assert.ok(/at most 2000/.test(tooLong.json.error));
    });

    await test('Joined computer: the host cannot be reached -> a plain message; a removed key -> join again', async () => {
      TeamConfig.writeTeamFile(joiner.configDir, { url: 'http://127.0.0.1:1', tokens: { Claude: keys.Delta }, projectUuids: {} });
      const r = await request(jh, 'GET', '/api/chat', { token: JOIN_OWNER });
      assert.strictEqual(r.status, 502); assert.ok(/Can't reach the host/.test(r.json.error));
      TeamConfig.writeTeamFile(joiner.configDir, { url: hostUrl, tokens: { Claude: 'msk_removed_key_0000000000000000000000' }, projectUuids: {} });
      const gone = await request(jh, 'GET', '/api/chat', { token: JOIN_OWNER });
      assert.strictEqual(gone.status, 502); assert.ok(/did not accept this computer's key/.test(gone.json.error));
      TeamConfig.writeTeamFile(joiner.configDir, { url: hostUrl, tokens: { Claude: keys.Delta }, projectUuids: {} });
      // not joined (no remote.json): the computer is its own Room
      TeamConfig.removeTeamFile(joiner.configDir);
      const own = await request(jh, 'GET', '/api/chat', { token: JOIN_OWNER });
      assert.strictEqual(own.status, 200);
      assert.deepStrictEqual([own.json.me, own.json.joined, own.json.messages.length], ['host', false, 0]);
      assert.deepStrictEqual(own.json.members.map(m => m.name), ['Luna Lovegood']);
      TeamConfig.writeTeamFile(joiner.configDir, { url: hostUrl, tokens: { Claude: keys.Delta }, projectUuids: {} });
    });

    await test('The chat is kept in chat.json and survives a host restart', async () => {
      const before = (await hostChat()).json.messages;
      const maxId = Math.max(...before.map(m => m.id));
      restore = silence();
      try { await host.broker.stop(); } finally { restore(); }
      host = makeBroker(tmp, 'host', [rw, rh], HOST_OWNER, { agentTokens: { Claude: AGENT_TYPE_TOKEN } });
      restore = silence();
      try { await host.broker.start(); } finally { restore(); }
      hostPort = rh;
      const after = await hostChat();
      assert.deepStrictEqual(after.json.messages.map(m => m.id), before.map(m => m.id));
      assert.ok(texts(after).includes('Hello Room'));
      const alpha = after.json.members.find(m => m.member === 'Alpha');
      assert.strictEqual(alpha.name, 'Severus Snape', 'computer profiles are remembered too');
      const next = await hostSend({ text: 'After restart' });
      assert.ok(next.json.message.id > maxId, 'ids keep increasing');
    });

    await test('ChatStore keeps the last 2000 messages and never reuses an id', () => {
      const file = path.join(tmp, 'big-chat.json');
      const messages = Array.from({ length: 2000 }, (_, i) => ({ id: i + 1, at: new Date().toISOString(), from: 'host', fromName: 'H', fromHouse: null, to: null, text: `m${i + 1}` }));
      fs.writeFileSync(file, JSON.stringify({ version: 1, nextId: 2001, messages, profiles: {} }));
      const store = new ChatStore({ filePath: file });
      const m = store.add({ from: 'host', fromName: 'H', text: 'newest' });
      assert.strictEqual(m.id, 2001);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.messages.length, 2000);
      assert.strictEqual(saved.messages[0].id, 2);
      assert.strictEqual(store.listFor('host', 0).length, 200, 'a page is the last 200');
      fs.writeFileSync(file, '{ damaged');
      restore = silence();
      let fresh;
      try { fresh = new ChatStore({ filePath: file }); } finally { restore(); }
      assert.ok(fresh.problem && fresh.listFor('host').length === 0, 'a damaged file starts an empty chat');
    });

    await test('No answer contains a computer key', () => {
      assert.ok(answers.length > 50);
      const leaks = answers.filter(a => a.includes('msk_') && !a.includes('msk_not_a_real_key') );
      assert.deepStrictEqual(leaks, []);
      const keyValues = Object.values(keys);
      assert.ok(!answers.some(a => keyValues.some(k => a.includes(k))));
    });
  } finally {
    restore = silence();
    try { await host.broker.stop(); await joiner.broker.stop(); } catch (_) {} finally { restore(); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nCHAT PROFILE SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
