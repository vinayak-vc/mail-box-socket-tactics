/**
 * Phase 4: code progress on cards (broker level).
 *  - /link and /evidence routes: who did it comes from the key, bad links are refused, unknown cards are 404
 *  - the code folder setting: owner + this computer only, saved in local.json, starts the read-only git check
 *  - git facts reach the snapshot; the Needs You list and the badge count always match
 *  - MCP tools link_branch / link_pr / add_evidence work from another computer and get_my_work shows code hints
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const EventBroker = require('../src/broker/EventBroker');
const McpServer = require('../src/mcp/McpServer');
const { RemoteToolClient } = require('../src/mcp/RemoteMcpServer');
const { getFreePorts } = require('./free_port');

const OWNER = 'owner-token-for-phase4-tests-0123456789abcdef';
const CLAUDE = 'claude-token-for-phase4-tests-0123456789abcdef';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

function request(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function hasGit() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); return true; } catch (_) { return false; }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-p4-'));
  const silence = () => { const s = { l: console.log, w: console.warn, e: console.error }; console.log = console.warn = console.error = () => {}; return () => { console.log = s.l; console.warn = s.w; console.error = s.e; }; };
  const dir = path.join(tmp, 'alpha');
  fs.mkdirSync(dir, { recursive: true });
  const mailboxPath = path.join(dir, 'MAILBOX.md');
  fs.writeFileSync(mailboxPath, '# alpha mailbox\n');
  const def = { id: 'alpha', name: 'ALPHA', mailboxPath, headerFormat: 'broker', mutexName: 'Global\\MailSocket-p4-alpha',
    statePath: path.join(dir, 'state.json'), boardPath: path.join(dir, 'board.json') };
  const localConfigPath = path.join(tmp, 'local.json');
  // the project lives in local.json, so the code folder can be set from the dashboard
  fs.writeFileSync(localConfigPath, JSON.stringify({ projects: { alpha: { name: 'ALPHA', mailbox: { path: mailboxPath } } } }, null, 2));

  // A small real Git project: main, plus a branch for BT-1 with one commit, merged back into main
  const repo = path.join(tmp, 'code');
  const gitOk = hasGit();
  if (gitOk) {
    fs.mkdirSync(repo);
    const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore', windowsHide: true });
    try { g('init', '-b', 'main'); } catch (_) { g('init'); g('checkout', '-b', 'main'); }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
    g('add', '.'); g('commit', '-m', 'start');
  }

  const [wsPort, httpPort] = await getFreePorts(2);
  let restore = silence();
  let broker;
  try {
    broker = new EventBroker({
      port: wsPort, httpPort, authToken: OWNER, agentTokens: { Claude: CLAUDE },
      projectList: [def], defaultProject: 'alpha', registryPath: path.join(tmp, 'reg.json'), logFilePath: path.join(tmp, 'log.jsonl'),
      appsPath: path.join(tmp, 'apps.json'), appRequestsPath: path.join(tmp, 'req.json'), usageStoragePath: path.join(tmp, 'usage.json'),
      localConfigPath, agentKeysPath: path.join(tmp, 'agent_keys.json'), backup: { enabled: false },
      git: { enabled: true, intervalMinutes: 60, prIntervalMinutes: 60, gh: false, prHosts: ['github.com'] }
    });
    await broker.start();
  } finally { restore(); }
  const board = broker.getProject('alpha').services.boardService;

  try {
    let card;
    await test('Setup: a card to work on', async () => {
      card = board.createTask({ title: 'Login page', column: 'in-progress', assignee: 'Claude' }, 'Owner');
      assert.ok(card && /^BT-\d+$/.test(card.id), JSON.stringify(card));
    });

    await test('/link: an agent key links a branch and a pull request; who did it comes from the key', async () => {
      const r = await request(httpPort, 'POST', `/api/board/tasks/${card.id}/link`, { token: CLAUDE, body: { branch: `claude/${card.id}-login`, prUrl: 'https://github.com/o/r/pull/7?x=1#y', by: 'Owner' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.task.branch, `claude/${card.id}-login`);
      assert.strictEqual(r.json.task.prUrl, 'https://github.com/o/r/pull/7');
      const hist = board.getBoard().tasks.find(t => t.id === card.id).history || [];
      assert.ok(hist.some(h => h.action === 'linked' && h.by === 'Claude'), JSON.stringify(hist.slice(-3)));
    });

    await test('/link: a bad pull request link is refused and the branch is not half-saved', async () => {
      const r = await request(httpPort, 'POST', `/api/board/tasks/${card.id}/link`, { token: CLAUDE, body: { branch: 'claude/other', prUrl: 'http://evil.example/x' } });
      assert.strictEqual(r.status, 400);
      assert.ok(/pull request link must look like/.test(r.json.error), r.json.error);
      assert.strictEqual(board.getBoard().tasks.find(t => t.id === card.id).branch, `claude/${card.id}-login`);
      assert.strictEqual((await request(httpPort, 'POST', '/api/board/tasks/BT-999/link', { token: CLAUDE, body: { branch: 'x/y' } })).status, 404);
      assert.strictEqual((await request(httpPort, 'POST', `/api/board/tasks/${card.id}/link`, { body: { branch: 'x/y' } })).status, 401);
    });

    await test('/evidence: added with 201; a non-https link is refused', async () => {
      const ok = await request(httpPort, 'POST', `/api/board/tasks/${card.id}/evidence`, { token: CLAUDE, body: { kind: 'test', text: 'npm test: 48 passed' } });
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.json));
      assert.strictEqual(ok.json.task.evidence.length, 1);
      assert.strictEqual(ok.json.task.evidence[0].by, 'Claude');
      const bad = await request(httpPort, 'POST', `/api/board/tasks/${card.id}/evidence`, { token: CLAUDE, body: { kind: 'link', text: 'x', url: 'javascript:alert(1)' } });
      assert.strictEqual(bad.status, 400);
    });

    await test('Code folder: only the owner on this computer may set it; a bad folder is refused', async () => {
      const body = { workingDir: gitOk ? repo : tmp };
      assert.strictEqual((await request(httpPort, 'PATCH', '/api/projects/alpha', { token: CLAUDE, body, headers: { Origin: `http://127.0.0.1:${httpPort}` } })).status, 403);
      const noOrigin = await request(httpPort, 'PATCH', '/api/projects/alpha', { token: OWNER, body });
      assert.strictEqual(noOrigin.status, 403);
      assert.ok(/only be done in MailSocket on this computer/.test(noOrigin.json.error));
      const fwd = await request(httpPort, 'PATCH', '/api/projects/alpha', { token: OWNER, body, headers: { Origin: 'http://127.0.0.1', 'X-Forwarded-For': '1.2.3.4' } });
      assert.strictEqual(fwd.status, 403);
      const bad = await request(httpPort, 'PATCH', '/api/projects/alpha', { token: OWNER, body: { workingDir: path.join(tmp, 'nope') }, headers: { Origin: `http://127.0.0.1:${httpPort}` } });
      assert.strictEqual(bad.status, 400);
      assert.ok(/does not exist/.test(bad.json.error), bad.json.error);
    });

    await test('Code folder: saved in local.json and the git check starts (skipped without git)', async () => {
      if (!gitOk) { console.log('  (git not installed: skipped)'); return; }
      // the card's branch, with a commit made after the card was created, merged into main
      const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore', windowsHide: true });
      g('checkout', '-b', `claude/${card.id}-login`);
      fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
      g('add', '.'); g('commit', '-m', `[${card.id}] login`);
      g('checkout', 'main'); g('merge', '--no-ff', '-m', 'merge', `claude/${card.id}-login`);
      const r = await request(httpPort, 'PATCH', '/api/projects/alpha', { token: OWNER, body: { workingDir: repo }, headers: { Origin: `http://127.0.0.1:${httpPort}` } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(JSON.parse(fs.readFileSync(localConfigPath, 'utf8')).projects.alpha.workingDir, path.normalize(repo));
      await broker.refreshGitSignals();
      const snap = await request(httpPort, 'GET', '/api/snapshot?project=alpha', { token: OWNER });
      const git = snap.json && snap.json.git;
      assert.ok(git && git.ok, JSON.stringify(git));
      assert.strictEqual(git.base, 'main');
      const sig = git.cards[card.id];
      assert.ok(sig && sig.exists && sig.merged, JSON.stringify(sig));
    });

    await test('Needs You: a merged card in review is suggested for Done, and the badge matches the list', async () => {
      if (!gitOk) { console.log('  (git not installed: skipped)'); return; }
      board.moveTask(card.id, 'review', 'Claude');
      const list = await request(httpPort, 'GET', '/api/needs-you?project=alpha', { token: OWNER });
      const kinds = list.json.items.map(i => i.kind);
      assert.ok(kinds.includes('pr_merged_not_done'), JSON.stringify(kinds));
      const snap = await request(httpPort, 'GET', '/api/snapshot?project=alpha', { token: OWNER });
      assert.strictEqual(snap.json.needsYouCount, list.json.count);
      assert.strictEqual(board.getBoard().tasks.find(t => t.id === card.id).column, 'review', 'nothing was moved by itself');
    });

    await test('Review fix: a branch just cut from a busy main (no commits of its own) is not "merged work"', async () => {
      if (!gitOk) { console.log('  (git not installed: skipped)'); return; }
      const fresh = board.createTask({ title: 'Not started', column: 'in-progress', assignee: 'Claude' }, 'Owner');
      const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore', windowsHide: true });
      await new Promise(r => setTimeout(r, 1100)); // main moves on after the card was made
      fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
      g('add', '.'); g('commit', '-m', 'other work on main');
      g('branch', `claude/${fresh.id}-later`); // cut from main, nothing committed on it
      board.moveTask(fresh.id, 'review', 'Claude');
      await broker.refreshGitSignals();
      const snap = await request(httpPort, 'GET', '/api/snapshot?project=alpha', { token: OWNER });
      const sig = snap.json.git.cards[fresh.id];
      assert.ok(sig && sig.merged === true && sig.mergedWork === false, JSON.stringify(sig));
      const list = await request(httpPort, 'GET', '/api/needs-you?project=alpha', { token: OWNER });
      assert.ok(!list.json.items.some(i => i.cardId === fresh.id && i.kind === 'pr_merged_not_done'), 'no false "move to Done"');
      const real = snap.json.git.cards[card.id];
      assert.strictEqual(real.mergedWork, true, 'the card with real merged work still counts');
    });

    await test('Needs You: a card finished without evidence is listed', async () => {
      const bare = board.createTask({ title: 'No proof', column: 'in-progress', assignee: 'Claude' }, 'Owner');
      board.moveTask(bare.id, 'done', 'Claude');
      const list = await request(httpPort, 'GET', '/api/needs-you?project=alpha', { token: OWNER });
      const item = list.json.items.find(i => i.kind === 'done_no_evidence' && i.cardId === bare.id);
      assert.ok(item, JSON.stringify(list.json.items.map(i => i.kind)));
      assert.strictEqual(item.title, 'Card done without evidence');
    });

    await test('MCP tools from another computer: link_branch, add_evidence, link_pr; get_my_work shows code hints', async () => {
      const made = await request(httpPort, 'POST', '/api/agent-keys', { token: OWNER, body: { label: 'Laptop', agents: ['Claude'] } });
      const key = JSON.parse(made.json.joinFile).tokens.Claude;
      const laptop = new RemoteToolClient({ url: `http://127.0.0.1:${httpPort}`, token: key, agent: 'Claude', retryDelaysMs: [20], requestTimeoutMs: 8000 });
      const c2 = board.createTask({ title: 'Laptop work', column: 'in-progress', assignee: 'Claude-Laptop' }, 'Owner');
      const before = await laptop.call('get_my_work', { project: 'alpha' });
      const item = before.work.find(w => w.id === c2.id);
      assert.strictEqual(item.codeHint, 'link your branch (link_branch)');
      const linked = await laptop.call('link_branch', { project: 'alpha', taskId: c2.id, branch: `claude-laptop/${c2.id}-work` });
      assert.strictEqual(linked.task.branch, `claude-laptop/${c2.id}-work`);
      await laptop.call('add_evidence', { project: 'alpha', taskId: c2.id, kind: 'note', text: 'checked by hand' });
      await laptop.call('link_pr', { project: 'alpha', taskId: c2.id, prUrl: 'https://github.com/o/r/pull/9' });
      const t = board.getBoard().tasks.find(x => x.id === c2.id);
      assert.strictEqual(t.evidence[0].by, 'Claude-Laptop');
      assert.strictEqual(t.prUrl, 'https://github.com/o/r/pull/9');
      // a missing argument is a mistake, never an unlink
      await assert.rejects(laptop.call('link_branch', { project: 'alpha', taskId: c2.id }), /'branch' is required/);
      assert.strictEqual(board.getBoard().tasks.find(x => x.id === c2.id).branch, `claude-laptop/${c2.id}-work`);
      const names = McpServer.prototype.getTools.call({}).map(x => x.name);
      for (const n of ['link_branch', 'link_pr', 'add_evidence']) assert.ok(names.includes(n), n);
    });

    await test('stop() clears the git timer', async () => {
      assert.ok(broker.gitTimer, 'the timer runs while the broker runs');
      restore = silence();
      try { await broker.stop(); } finally { restore(); }
      assert.strictEqual(broker.gitTimer, null);
      broker = null;
    });
  } finally {
    if (broker) { restore = silence(); try { await broker.stop(); } catch (_) {} finally { restore(); } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nPHASE 4 SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  process.exit(failed ? 1 : 0);
})();
