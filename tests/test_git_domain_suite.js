/**
 * Phase 4 domain tests: code links and evidence on cards (no git, no broker).
 *  1. parseCardId finds the card id in branch names
 *  2. branch names are checked before they are stored
 *  3. pull request links are checked and cleaned
 *  4. BoardDomainService.linkBranch / linkPr / addEvidence
 *  7. Needs You: done_no_evidence, pr_waiting_merge, pr_merged_not_done
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../src/domain/GitLinks');
const BoardDomainService = require('../src/domain/BoardDomainService');
const { getNeedsYouItems } = require('../src/domain/NeedsYouService');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'git-domain-'));
const DAY = 24 * 60 * 60 * 1000;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`[PASS] ${name}`); } catch (err) { failed++; console.log(`[FAIL] ${name}: ${err.stack || err.message}`); }
}

function newBoard(name) {
  const events = [];
  const svc = new BoardDomainService({ storagePath: path.join(TMP, `${name}.json`), onEvent: (type, data) => events.push({ type, data }) });
  return { svc, events };
}

(async () => {
  await test('1. parseCardId matches card ids in branch names', () => {
    const yes = {
      'claude/BT-12-x': 'BT-12',
      'Claude-Officelaptop/bt-12-x': 'BT-12',
      'BT-12': 'BT-12',
      'codex/BT-012_fix': 'BT-12',
      'refs/remotes/origin/claude/BT-7-y': 'BT-7',
      'refs/heads/claude/BT-3.v2': 'BT-3'
    };
    for (const [ref, id] of Object.entries(yes)) assert.strictEqual(G.parseCardId(ref), id, ref);
    for (const ref of ['feature/BT-123x', 'main', 'BT-', 'xBT-12', '', null, undefined]) assert.strictEqual(G.parseCardId(ref), null, String(ref));
  });

  await test('2. Branch names: unsafe ones are rejected with a plain message, good ones kept', () => {
    const bad = ['-x', 'a..b', 'a//b', 'x.lock', '.hidden/x', 'a b', 'a;rm', 'a@{1}', 'a'.repeat(121), '/x', 'x/', 'x.', 'a/.b'];
    for (const b of bad) {
      assert.throws(() => G.normalizeBranchInput(b), /That is not a valid branch name\. Use letters, numbers, - _ \/ \. only, for example claude\/BT-12-login-page\./, b);
    }
    assert.strictEqual(G.normalizeBranchInput('claude-officelaptop/BT-12-login_page.v2'), 'claude-officelaptop/BT-12-login_page.v2');
    assert.strictEqual(G.normalizeBranchInput('  refs/heads/claude/BT-1-a '), 'claude/BT-1-a');
    assert.strictEqual(G.normalizeBranchInput('origin/claude/BT-1-a'), 'claude/BT-1-a');
    assert.strictEqual(G.normalizeBranchInput('a'.repeat(120)), 'a'.repeat(120));
    assert.strictEqual(G.normalizeBranchInput(''), null, 'empty = unlink');
    assert.strictEqual(G.normalizeBranchInput('   '), null, 'blank = unlink');
  });

  await test('3. normalizePrUrl cleans good links and rejects everything else', () => {
    assert.strictEqual(G.normalizePrUrl('https://github.com/owner/repo/pull/42?x=1#y'), 'https://github.com/owner/repo/pull/42');
    assert.strictEqual(G.normalizePrUrl(' https://GitHub.com/o.x/r_y-z/pull/7 '), 'https://github.com/o.x/r_y-z/pull/7');
    assert.strictEqual(G.normalizePrUrl(''), null, 'empty = unlink');
    const msg = /The pull request link must look like https:\/\/github\.com\/owner\/repo\/pull\/42\./;
    const bad = [
      'http://github.com/o/r/pull/1',
      'https://user:pw@github.com/o/r/pull/1',
      'https://user@github.com/o/r/pull/1',
      'https://github.com:8443/o/r/pull/1',
      'https://gitlab.com/o/r/pull/1',
      'https://github.com/o/r/issues/1',
      'https://github.com/o/r/pull/1234567890',
      'javascript:alert(1)',
      'https://github.com/o/r/pull/1?' + 'x'.repeat(300 - 'https://github.com/o/r/pull/1?'.length + 1),
      'not a link'
    ];
    assert.strictEqual(bad[8].length, 301);
    for (const b of bad) assert.throws(() => G.normalizePrUrl(b), msg, b);
    // Other hosts only when configured
    assert.strictEqual(G.normalizePrUrl('https://ghe.example.com/o/r/pull/3', ['ghe.example.com']), 'https://ghe.example.com/o/r/pull/3');
  });

  await test('3b. Evidence links and hasEvidence', () => {
    assert.strictEqual(G.normalizeEvidenceUrl(''), null);
    assert.strictEqual(G.normalizeEvidenceUrl(undefined), null);
    assert.strictEqual(G.normalizeEvidenceUrl('https://ci.example.com/run/1'), 'https://ci.example.com/run/1');
    for (const b of ['http://x.com', 'javascript:alert(1)', 'https://u:p@x.com', 'https://x.com/' + 'a'.repeat(500)]) {
      assert.throws(() => G.normalizeEvidenceUrl(b), /Evidence links must start with https:\/\//, b);
    }
    assert.deepStrictEqual(G.EVIDENCE_KINDS, ['test', 'pr', 'commit', 'note', 'link']);
    assert.strictEqual(G.hasEvidence({}), false);
    assert.strictEqual(G.hasEvidence({ evidence: [{ kind: 'test', text: 'ok' }] }), true);
    assert.strictEqual(G.hasEvidence({ prUrl: 'https://github.com/o/r/pull/1' }), true);
    assert.strictEqual(G.hasEvidence({ comments: [{ text: 'PR: https://github.com/o/r/pull/9 merged' }] }), true);
    assert.strictEqual(G.hasEvidence({ comments: [{ text: 'see https://github.com/o/r/issues/9' }] }), false);
  });

  await test('4. BoardDomainService: link branch, link PR, add evidence', () => {
    const { svc, events } = newBoard('b4');
    const t = svc.createTask({ title: 'Login page', createdBy: 'Owner' });
    events.length = 0;

    // Branch: matching name gives no tip, another name gives the tip
    let r = svc.linkBranch(t.id, 'claude/BT-1-login', 'Claude');
    assert.strictEqual(r.task.branch, 'claude/BT-1-login');
    assert.strictEqual(r.hint, null);
    assert.strictEqual(r.task.history.at(-1).action, 'linked');
    assert.strictEqual(r.task.history.at(-1).detail, 'Branch: claude/BT-1-login');
    assert.strictEqual(r.task.history.at(-1).by, 'Claude');
    r = svc.linkBranch(t.id, 'feature/login', 'Claude');
    assert.strictEqual(r.hint, 'Tip: name branches like claude/BT-12-short-name so they are found automatically.');
    r = svc.linkBranch(t.id, '', 'Claude');
    assert.strictEqual(r.task.branch, null);
    assert.strictEqual(r.task.history.at(-1).detail, 'Branch unlinked');
    assert.throws(() => svc.linkBranch(t.id, 'a..b', 'Claude'), /not a valid branch name/);

    // PR
    let task = svc.linkPr(t.id, 'https://github.com/o/r/pull/5?tab=files', 'Claude');
    assert.strictEqual(task.prUrl, 'https://github.com/o/r/pull/5');
    assert.strictEqual(task.history.at(-1).detail, 'Pull request: https://github.com/o/r/pull/5');
    task = svc.linkPr(t.id, '', 'Claude');
    assert.strictEqual(task.prUrl, null);
    assert.strictEqual(task.history.at(-1).detail, 'Pull request unlinked');
    assert.throws(() => svc.linkPr(t.id, 'https://gitlab.com/o/r/pull/5', 'Claude'), /must look like/);
    assert.strictEqual(svc.linkPr(t.id, 'https://ghe.example.com/o/r/pull/5', 'Claude', ['ghe.example.com']).prUrl, 'https://ghe.example.com/o/r/pull/5');

    // Evidence
    task = svc.addEvidence(t.id, { kind: 'test', text: '  npm test: 40 passed  ', url: 'https://ci.example.com/1' }, 'Claude');
    const ev = task.evidence.at(-1);
    assert.strictEqual(ev.kind, 'test');
    assert.strictEqual(ev.text, 'npm test: 40 passed');
    assert.strictEqual(ev.url, 'https://ci.example.com/1');
    assert.strictEqual(ev.by, 'Claude');
    assert.ok(ev.at);
    assert.deepStrictEqual(task.history.at(-1), { action: 'evidence', by: 'Claude', at: ev.at, detail: 'test: npm test: 40 passed' });
    assert.throws(() => svc.addEvidence(t.id, { kind: 'bogus', text: 'x' }, 'Claude'), /Evidence kind must be one of/);
    assert.throws(() => svc.addEvidence(t.id, { kind: 'note', text: '' }, 'Claude'), /1 to 500/);
    assert.throws(() => svc.addEvidence(t.id, { kind: 'note', text: 'x'.repeat(501) }, 'Claude'), /1 to 500/);
    assert.throws(() => svc.addEvidence(t.id, { kind: 'link', text: 'x', url: 'http://x.com' }, 'Claude'), /Evidence links must start with https:\/\//);
    for (let i = 2; i <= 20; i++) svc.addEvidence(t.id, { kind: 'note', text: `n${i}` }, 'Claude');
    assert.strictEqual(svc.getTask(t.id).evidence.length, 20);
    assert.throws(() => svc.addEvidence(t.id, { kind: 'note', text: 'n21' }, 'Claude'), /^Error: This card already has 20 pieces of evidence\.$/);
    assert.strictEqual(svc.getTask(t.id).evidence.length, 20, 'the 21st is not stored');

    // Every change broadcast BOARD_TASK_UPDATED with the task
    assert.ok(events.length >= 25);
    assert.ok(events.every(e => e.type === 'BOARD_TASK_UPDATED' && e.data.task && e.data.task.id === t.id));

    // Unknown card: the existing "not found" wording (the broker maps it to 404)
    assert.throws(() => svc.linkBranch('BT-999', 'x', 'C'), /not found/);
    assert.throws(() => svc.linkPr('BT-999', '', 'C'), /not found/);
    assert.throws(() => svc.addEvidence('BT-999', { kind: 'note', text: 'x' }, 'C'), /not found/);

    // updateTask cannot set these fields
    const before = svc.getTask(t.id);
    svc.updateTask(t.id, { evidence: [], branch: 'claude/BT-1-x', prUrl: 'https://evil' }, 'X');
    const after = svc.getTask(t.id);
    assert.strictEqual(after.evidence.length, 20);
    assert.strictEqual(after.branch, before.branch);
    assert.strictEqual(after.prUrl, before.prUrl);
  });

  await test('4b. An old board.json without the new fields still loads and links', () => {
    const p = path.join(TMP, 'old.json');
    fs.writeFileSync(p, JSON.stringify({ columns: ['backlog', 'todo', 'in-progress', 'review', 'done'], nextId: 2, tasks: [{ id: 'BT-1', title: 'Old', column: 'done' }] }));
    const svc = new BoardDomainService({ storagePath: p });
    assert.strictEqual(svc.getBoard().tasks.length, 1);
    assert.strictEqual(G.hasEvidence(svc.getTask('BT-1')), false);
    const task = svc.addEvidence('BT-1', { kind: 'note', text: 'done before Phase 4' }, 'Owner');
    assert.strictEqual(task.evidence.length, 1);
    assert.strictEqual(task.history.length, 1);
    assert.strictEqual(svc.linkBranch('BT-1', 'claude/BT-1-old', 'Owner').task.branch, 'claude/BT-1-old');
  });

  // ── 7. Needs You ───────────────────────────────────────────────
  const NOW = Date.parse('2027-01-10T12:00:00Z');
  const movedDaysAgo = (d) => ({ action: 'moved', by: 'C', at: new Date(NOW - d * DAY).toISOString(), detail: 'Moved from "review" to "done"' });
  const kinds = (items, id) => items.filter(i => i.cardId === id).map(i => i.kind);

  await test('7a. done_no_evidence: shown for a recent done card without evidence, works without git', () => {
    const card = { id: 'BT-12', title: 'Login page', column: 'done', assignee: 'Claude', labels: [], history: [movedDaysAgo(2)] };
    const items = getNeedsYouItems({ boardTasks: [card], now: NOW });
    assert.strictEqual(items.length, 1);
    const it = items[0];
    assert.strictEqual(it.kind, 'done_no_evidence');
    assert.strictEqual(it.cardId, 'BT-12');
    assert.strictEqual(it.id, 'BT-12');
    assert.strictEqual(it.title, 'Card done without evidence');
    assert.strictEqual(it.preview, 'BT-12 "Login page" is done, but nobody added how it was tested or a pull request link.');
    assert.strictEqual(it.sender, 'Claude');
    assert.ok(!('prUrl' in it));

    // Gone once there is evidence, a PR link, or a PR link in a comment
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, evidence: [{ kind: 'test', text: 'ok' }] }], now: NOW }), 'BT-12'), []);
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, prUrl: 'https://github.com/o/r/pull/1' }], now: NOW }), 'BT-12'), []);
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, comments: [{ text: 'PR https://github.com/o/r/pull/3' }] }], now: NOW }), 'BT-12'), []);
    // Skipped: moved more than 14 days ago, never moved, archived
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, history: [movedDaysAgo(15)] }], now: NOW }), 'BT-12'), []);
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, history: [{ action: 'created', at: new Date(NOW).toISOString() }] }], now: NOW }), 'BT-12'), []);
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, labels: ['archive'] }], now: NOW }), 'BT-12'), []);
    // Only the last 'moved' entry counts (for a done card, that is the move into done)
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...card, history: [movedDaysAgo(30), movedDaysAgo(1)] }], now: NOW }), 'BT-12'), ['done_no_evidence']);
  });

  await test('7b. pr_waiting_merge and pr_merged_not_done follow the git signals', () => {
    // the card was created an hour before its last commit (a branch only counts as merged work with a commit after that)
    const review = { id: 'BT-5', title: 'API', column: 'review', assignee: 'Codex', labels: [], history: [], createdAt: new Date(NOW - 3600000).toISOString() };
    const sig = (card, extra = {}) => ({ ok: true, cards: { [card.id]: { branch: 'codex/BT-5-api', source: 'found', exists: true, merged: false, lastCommitAt: NOW, pr: null, ...extra } } });
    const openPr = { url: 'https://github.com/o/r/pull/8', number: 8, state: 'open', isDraft: false, reviewDecision: null };

    // Open, not draft PR in review: waiting for merge
    let items = getNeedsYouItems({ boardTasks: [review], gitSignals: sig(review, { pr: openPr }), now: NOW });
    assert.deepStrictEqual(kinds(items, 'BT-5'), ['pr_waiting_merge']);
    assert.strictEqual(items[0].title, 'Pull request waiting for your merge');
    assert.strictEqual(items[0].preview, 'BT-5 "API": the pull request is ready for you to review and merge.');
    // Draft PR or not in review: nothing
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [review], gitSignals: sig(review, { pr: { ...openPr, isDraft: true } }), now: NOW }), 'BT-5'), []);
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...review, column: 'in-progress' }], gitSignals: sig(review, { pr: openPr }), now: NOW }), 'BT-5'), []);
    // No gh info, but a linked PR and the branch not merged: waiting; prUrl is on the item
    const linked = { ...review, prUrl: 'https://github.com/o/r/pull/8' };
    items = getNeedsYouItems({ boardTasks: [linked], gitSignals: sig(review), now: NOW });
    assert.deepStrictEqual(kinds(items, 'BT-5'), ['pr_waiting_merge']);
    assert.strictEqual(items[0].prUrl, 'https://github.com/o/r/pull/8');
    // ...and without a card entry in the cache at all
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [linked], gitSignals: { ok: true, cards: {} }, now: NOW }), 'BT-5'), ['pr_waiting_merge']);

    // gh says merged (any column but done): merged, not done
    items = getNeedsYouItems({ boardTasks: [{ ...review, column: 'in-progress' }], gitSignals: sig(review, { pr: { ...openPr, state: 'merged' } }), now: NOW });
    assert.deepStrictEqual(kinds(items, 'BT-5'), ['pr_merged_not_done']);
    assert.strictEqual(items[0].title, 'Pull request merged, card not done yet');
    assert.strictEqual(items[0].preview, 'BT-5 "API": the code is merged. Move the card to Done?');
    // Branch merged into base, in review, no gh info: merged, not done (and not also "waiting")
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [linked], gitSignals: sig(review, { merged: true, mergedWork: true }), now: NOW }), 'BT-5'), ['pr_merged_not_done']);
    // A branch cut from main with no commits of its own is "merged" to git, but no work was done: nothing
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [linked], gitSignals: sig(review, { merged: true, mergedWork: false }), now: NOW }), 'BT-5'), []);
    // Branch merged but card still in progress and no gh info: nothing
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...review, column: 'in-progress' }], gitSignals: sig(review, { merged: true, mergedWork: true }), now: NOW }), 'BT-5'), []);
    // Moved to done: both git kinds disappear (it has a PR link, so no evidence item either)
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...linked, column: 'done', history: [movedDaysAgo(1)] }], gitSignals: sig(review, { pr: { ...openPr, state: 'merged' } }), now: NOW }), 'BT-5'), []);
    // Archived: nothing
    assert.deepStrictEqual(kinds(getNeedsYouItems({ boardTasks: [{ ...review, labels: ['archive'] }], gitSignals: sig(review, { pr: openPr }), now: NOW }), 'BT-5'), []);

    // No signals or a failed check: only done_no_evidence can show
    const doneCard = { id: 'BT-6', title: 'Docs', column: 'done', labels: [], history: [movedDaysAgo(1)] };
    for (const gitSignals of [null, { ok: false, reason: 'Git is not installed on this computer, so branches cannot be shown.', cards: sig(review, { pr: openPr }).cards }]) {
      items = getNeedsYouItems({ boardTasks: [linked, doneCard], gitSignals, now: NOW });
      assert.deepStrictEqual(items.map(i => i.kind), ['done_no_evidence']);
    }
  });

  await test('7c. Old call signature still works (messages, boardTasks, stalledMessages only)', () => {
    const items = getNeedsYouItems({
      messages: [{ id: 'MSG-1', sender: 'C', recipientRaw: 'Owner', status: 'OPEN', body: 'Please approve' }],
      boardTasks: [{ id: 'BT-9', title: 'Stuck', column: 'in-progress', labels: ['blocked'] }, { id: 'BT-10', title: 'Old done', column: 'done' }],
      stalledMessages: []
    });
    assert.deepStrictEqual(items.map(i => i.kind), ['owner_message', 'blocked_card']);
    assert.strictEqual(getNeedsYouItems().length, 0);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  console.log(`\nGit domain suite: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
