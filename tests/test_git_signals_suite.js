/**
 * test_git_signals_suite.js
 * Phase 4: card id parsing, branch / PR link validation (GitLinks) and the
 * read-only GitSignalService (real temp repo + stubbed runner).
 * Spec tests 1-3, 5 and 6. Tests 4 and 7 live in test_git_domain_suite.js.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseCardId, normalizeBranchInput, normalizePrUrl } = require('../src/domain/GitLinks');
const { GitSignalService, REASONS } = require('../src/domain/GitSignalService');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mst-git-signals-'));
const BRANCH_ERROR = 'That is not a valid branch name. Use letters, numbers, - _ / . only, for example claude/BT-12-login-page.';
const PR_ERROR = 'The pull request link must look like https://github.com/owner/repo/pull/42.';

let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name, fn) {
  try {
    const r = await fn();
    if (r === 'skip') { skipped++; console.log(`[SKIP] ${name}`); return; }
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}: ${err.stack || err.message}`);
  }
}

// Collects logger entries so tests can check what was (not) logged.
function memLogger() {
  const entries = [];
  return { entries, log: (e) => entries.push(e) };
}

function board(tasks) {
  return () => ({ columns: [], tasks });
}

// Stub runner: answers by the first git/gh argument that matters.
function stubRun(handlers, calls = []) {
  return async (file, args, opts) => {
    calls.push({ file, args, opts });
    const key = file === 'gh' ? 'gh' : (args.includes('rev-parse') ? 'rev-parse' : args.includes('--merged') ? 'merged' : 'refs');
    const h = handlers[key];
    if (typeof h === 'function') return h(args, opts);
    return h || { stdout: '', stderr: '' };
  };
}

function errWith(props) {
  return Object.assign(new Error('command failed'), props);
}

function hasGit() {
  try { execFileSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' }); return true; } catch (_) { return false; }
}

// git in the temp repo with a fixed identity (no global config needed).
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

(async () => {
  console.log('=== Git signals suite ===');

  // ---------- 1. parseCardId ----------
  await test('1. parseCardId matches card ids in branch names', () => {
    assert.strictEqual(parseCardId('claude/BT-12-x'), 'BT-12');
    assert.strictEqual(parseCardId('Claude-Officelaptop/bt-12-x'), 'BT-12');
    assert.strictEqual(parseCardId('BT-12'), 'BT-12');
    assert.strictEqual(parseCardId('codex/BT-012_fix'), 'BT-12');
    assert.strictEqual(parseCardId('refs/remotes/origin/claude/BT-7-y'), 'BT-7');
    for (const no of ['feature/BT-123x', 'main', 'BT-', 'xBT-12']) assert.strictEqual(parseCardId(no), null, no);
  });

  // ---------- 2. Branch names ----------
  await test('2. normalizeBranchInput rejects unsafe names and accepts a normal one', () => {
    for (const bad of ['-x', 'a..b', 'a//b', 'x.lock', '.hidden/x', 'a b', 'a;rm', 'a@{1}', 'a'.repeat(121)]) {
      assert.throws(() => normalizeBranchInput(bad), (e) => e.message === BRANCH_ERROR, bad);
    }
    assert.strictEqual(normalizeBranchInput('claude-officelaptop/BT-12-login_page.v2'), 'claude-officelaptop/BT-12-login_page.v2');
    assert.strictEqual(normalizeBranchInput(''), null);
  });

  // ---------- 3. normalizePrUrl ----------
  await test('3. normalizePrUrl strips query/hash and rejects bad links', () => {
    assert.strictEqual(normalizePrUrl('https://github.com/o/r/pull/42?x#y'), 'https://github.com/o/r/pull/42');
    const bad = [
      'http://github.com/o/r/pull/1',
      'https://u:p@github.com/o/r/pull/1',
      'https://github.com:8443/o/r/pull/1',
      'https://gitlab.com/o/r/pull/1',
      'https://github.com/o/r/issues/1',
      'javascript:alert(1)',
      'https://github.com/o/r/pull/1?' + 'x'.repeat(301 - 'https://github.com/o/r/pull/1?'.length)
    ];
    assert.strictEqual(bad[bad.length - 1].length, 301);
    for (const b of bad) assert.throws(() => normalizePrUrl(b), (e) => e.message === PR_ERROR, b);
  });

  // ---------- 5. Real temp repo ----------
  await test('5. GitSignalService with a real temp repo: linked, found and merged branches', async () => {
    if (!hasGit()) return 'skip';
    const repo = fs.mkdtempSync(path.join(TMP, 'repo-'));
    try { git(repo, 'init', '-q', '-b', 'main'); } catch (_) { git(repo, 'init', '-q'); git(repo, 'checkout', '-q', '-b', 'main'); }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'init');
    // merged branch for BT-3: committed then merged into main
    git(repo, 'checkout', '-q', '-b', 'claude/BT-3-done');
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    git(repo, 'add', 'c.txt');
    git(repo, 'commit', '-q', '-m', 'c');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'claude/BT-3-done');
    // found branch for BT-2 (not merged)
    git(repo, 'checkout', '-q', '-b', 'codex/BT-2-found');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'b');
    // linked branch for BT-1 (name does not carry the id)
    git(repo, 'checkout', '-q', '-b', 'my-work');
    fs.writeFileSync(path.join(repo, 'd.txt'), 'd');
    git(repo, 'add', 'd.txt');
    git(repo, 'commit', '-q', '-m', 'd');
    git(repo, 'checkout', '-q', 'main');

    const tasks = [
      { id: 'BT-1', column: 'in_progress', branch: 'my-work' },
      { id: 'BT-2', column: 'in_progress' },
      { id: 'BT-3', column: 'review' },
      { id: 'BT-4', column: 'todo', branch: 'gone/branch' },
      { id: 'BT-5', column: 'todo' },
      { id: 'BT-6', column: 'todo', branch: 'my-work', labels: ['archive'] }
    ];
    const events = [];
    const svc = new GitSignalService({
      projectId: 'p1', workingDir: repo, getBoard: board(tasks), config: { gh: false, prIntervalMinutes: 10 },
      logger: memLogger(), broadcast: (e, d) => events.push({ e, d })
    });
    const c = await svc.refresh();
    assert.strictEqual(c.ok, true, c.reason);
    assert.strictEqual(c.base, 'main');
    assert.strictEqual(c.gh, 'off');
    assert.deepStrictEqual(
      { source: c.cards['BT-1'].source, exists: c.cards['BT-1'].exists, merged: c.cards['BT-1'].merged, branch: c.cards['BT-1'].branch },
      { source: 'linked', exists: true, merged: false, branch: 'my-work' });
    assert.ok(!Number.isNaN(Date.parse(c.cards['BT-1'].lastCommitAt)), 'lastCommitAt is a date');
    assert.strictEqual(c.cards['BT-2'].source, 'found');
    assert.strictEqual(c.cards['BT-2'].branch, 'codex/BT-2-found');
    assert.strictEqual(c.cards['BT-2'].merged, false);
    assert.strictEqual(c.cards['BT-3'].source, 'found');
    assert.strictEqual(c.cards['BT-3'].merged, true);
    assert.strictEqual(c.cards['BT-4'].exists, false);
    assert.strictEqual(c.cards['BT-4'].lastCommitAt, null);
    assert.strictEqual(c.cards['BT-5'], undefined, 'card without branch or PR has no entry');
    assert.strictEqual(c.cards['BT-6'], undefined, 'archived card skipped');
    assert.deepStrictEqual(events, [{ e: 'GIT_SIGNALS_UPDATED', d: { project: 'p1' } }]);
    // A second refresh with nothing changed does not broadcast again
    await svc.refresh();
    assert.strictEqual(events.length, 1);
    svc.stop();
  });

  await test('5b. workingDir null / not a repo / missing folder give the exact reason and never throw', async () => {
    const log = memLogger();
    const nullSvc = new GitSignalService({ projectId: 'p', workingDir: null, getBoard: board([]), logger: log });
    const a = await nullSvc.refresh();
    assert.strictEqual(a.ok, false);
    assert.strictEqual(a.reason, "Set this project's code folder to see branches and pull requests.");
    assert.strictEqual(log.entries.length, 0, 'nothing logged for an unset folder');

    const missing = path.join(TMP, 'does-not-exist');
    const b = await new GitSignalService({ projectId: 'p', workingDir: missing, getBoard: board([]) }).refresh();
    assert.strictEqual(b.ok, false);
    assert.strictEqual(b.reason, `The code folder ${missing} was not found.`);

    if (!hasGit()) return;
    // A plain folder outside any repo (the OS temp dir may itself sit inside one, so stop discovery here)
    const plain = fs.mkdtempSync(path.join(TMP, 'plain-'));
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(plain);
    try {
      const c = await new GitSignalService({ projectId: 'p', workingDir: plain, getBoard: board([]) }).refresh();
      assert.strictEqual(c.ok, false);
      assert.strictEqual(c.reason, 'The code folder is not a Git project.');
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });

  // ---------- 6. Stubbed runner ----------
  const REFS = [
    'refs/heads/main\t1700000000',
    'refs/remotes/origin/HEAD\t1700000000',
    'refs/remotes/origin/main\t1700000000',
    'refs/heads/claude/BT-1-a\t1700000100',
    'refs/remotes/origin/claude/BT-1-a\t1700000200',
    'refs/heads/codex/BT-2-b\t1700000300'
  ].join('\n');
  const okHandlers = (extra = {}) => ({
    'rev-parse': { stdout: TMP + '\n', stderr: '' },
    refs: { stdout: REFS, stderr: '' },
    merged: { stdout: 'refs/heads/main\nrefs/remotes/origin/main\n', stderr: '' },
    gh: { stdout: '[]', stderr: '' },
    ...extra
  });

  await test('6a. a timeout gives ok:false', async () => {
    const svc = new GitSignalService({
      projectId: 'p', workingDir: TMP, getBoard: board([]),
      run: stubRun({ 'rev-parse': () => { throw errWith({ killed: true, signal: 'SIGTERM', code: null }); } })
    });
    const c = await svc.refresh();
    assert.strictEqual(c.ok, false);
    assert.strictEqual(c.reason, REASONS.timeout);
  });

  await test('6b. overlapping refresh() calls run once', async () => {
    const calls = [];
    let release;
    const gate = new Promise(r => { release = r; });
    const handlers = okHandlers({ 'rev-parse': async () => { await gate; return { stdout: TMP, stderr: '' }; } });
    const svc = new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([]), config: { gh: false }, run: stubRun(handlers, calls) });
    const p1 = svc.refresh();
    const p2 = svc.refresh();
    release();
    await Promise.all([p1, p2]);
    assert.strictEqual(calls.filter(c => c.args.includes('rev-parse')).length, 1);
  });

  await test('6c. origin/main chosen, origin/HEAD skipped, copies de-duplicated', async () => {
    const svc = new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([{ id: 'BT-1' }]), config: { gh: false }, run: stubRun(okHandlers()) });
    const c = await svc.refresh();
    assert.strictEqual(c.ok, true, c.reason);
    assert.strictEqual(c.base, 'origin/main');
    assert.strictEqual(c.cards['BT-1'].branch, 'claude/BT-1-a');
    assert.strictEqual(c.cards['BT-1'].lastCommitAt, new Date(1700000200 * 1000).toISOString(), 'newest copy wins');
  });

  await test('6d. gh ENOENT gives missing; a non-zero exit gives unavailable; options are safe', async () => {
    const calls = [];
    const a = await new GitSignalService({
      projectId: 'p', workingDir: TMP, getBoard: board([]),
      run: stubRun(okHandlers({ gh: () => { throw errWith({ code: 'ENOENT' }); } }), calls)
    }).refresh();
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.gh, 'missing');
    const b = await new GitSignalService({
      projectId: 'p', workingDir: TMP, getBoard: board([]),
      run: stubRun(okHandlers({ gh: () => { throw errWith({ code: 1, stderr: 'not logged in' }); } }))
    }).refresh();
    assert.strictEqual(b.gh, 'unavailable');
    // Every call: no shell, hidden window, timeouts, 1 MB buffer, no prompts
    for (const c of calls) {
      assert.strictEqual(c.opts.shell, false);
      assert.strictEqual(c.opts.windowsHide, true);
      assert.strictEqual(c.opts.maxBuffer, 1024 * 1024);
      assert.strictEqual(c.opts.timeout, c.file === 'gh' ? 20000 : 10000);
      assert.strictEqual(c.opts.env.GIT_TERMINAL_PROMPT, '0');
      assert.strictEqual(c.opts.env.GH_PROMPT_DISABLED, '1');
      assert.ok(!c.args.includes('status') && !c.args.includes('fetch'));
    }
  });

  await test('6e. PRs are mapped by url, headRefName and title; gh runs at most every prIntervalMinutes', async () => {
    const prs = [
      { number: 11, url: 'https://github.com/o/r/pull/11', state: 'OPEN', headRefName: 'whatever', isDraft: false, reviewDecision: 'APPROVED', title: 'x' },
      { number: 12, url: 'https://github.com/o/r/pull/12', state: 'MERGED', headRefName: 'codex/BT-2-b', isDraft: false, reviewDecision: '', title: 'y' },
      { number: 13, url: 'https://github.com/o/r/pull/13', state: 'CLOSED', headRefName: 'other', isDraft: true, reviewDecision: null, title: '[BT-3] Login page' }
    ];
    const calls = [];
    const tasks = [
      { id: 'BT-1', prUrl: 'https://github.com/o/r/pull/11' },
      { id: 'BT-2' },
      { id: 'BT-3' },
      { id: 'BT-4' }
    ];
    const svc = new GitSignalService({
      projectId: 'p', workingDir: TMP, getBoard: board(tasks), config: { gh: true, prIntervalMinutes: 10 },
      run: stubRun(okHandlers({ gh: { stdout: JSON.stringify(prs), stderr: '' } }), calls)
    });
    const c = await svc.refresh();
    assert.strictEqual(c.gh, 'ok');
    assert.deepStrictEqual(c.cards['BT-1'].pr, { url: prs[0].url, number: 11, state: 'open', isDraft: false, reviewDecision: 'APPROVED' });
    assert.strictEqual(c.cards['BT-2'].pr.number, 12);
    assert.strictEqual(c.cards['BT-2'].pr.state, 'merged');
    assert.strictEqual(c.cards['BT-3'].pr.number, 13);
    assert.strictEqual(c.cards['BT-3'].pr.state, 'closed');
    assert.strictEqual(c.cards['BT-3'].branch, null, 'PR-only card has no branch');
    assert.strictEqual(c.cards['BT-4'], undefined);
    await svc.refresh();
    assert.strictEqual(calls.filter(x => x.file === 'gh').length, 1, 'gh not re-run inside the interval');
    assert.strictEqual(svc.getCached().cards['BT-2'].pr.number, 12, 'last good PR list kept');
  });

  await test('6f. no stdout is logged and credentials in stderr are masked; logs once per state change', async () => {
    const log = memLogger();
    let fail = true;
    const handlers = okHandlers({
      'rev-parse': () => {
        if (fail) throw errWith({ code: 128, stdout: 'SECRET-STDOUT', stderr: 'fatal: could not read https://user:ghp_SECRET123@github.com/o/r\nsecond line' });
        return { stdout: 'SECRET-STDOUT-OK', stderr: '' };
      }
    });
    const svc = new GitSignalService({ projectId: 'proj', workingDir: TMP, getBoard: board([]), config: { gh: false }, logger: log, run: stubRun(handlers) });
    await svc.refresh();
    await svc.refresh();
    assert.strictEqual(log.entries.length, 1, 'same failure logged once');
    const w = log.entries[0];
    assert.strictEqual(w.level, 'WARN');
    assert.strictEqual(w.type, 'GIT_SIGNALS_UNAVAILABLE');
    assert.strictEqual(w.summary, "Branches for 'proj' unavailable: The code folder is not a Git project.");
    fail = false;
    await svc.refresh();
    assert.strictEqual(log.entries.length, 2);
    assert.strictEqual(log.entries[1].type, 'GIT_SIGNALS_OK');
    const all = JSON.stringify(log.entries);
    assert.ok(!all.includes('SECRET'), 'no token or stdout in logs');
    assert.ok(all.includes('https://***@github.com'), 'masked stderr kept for diagnosis');
    assert.ok(!all.includes('second line'), 'stderr trimmed to one line');
  });

  await test('6g. git missing, dubious ownership and stop() behave', async () => {
    const a = await new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([]), run: stubRun({ 'rev-parse': () => { throw errWith({ code: 'ENOENT' }); } }) }).refresh();
    assert.strictEqual(a.reason, 'Git is not installed on this computer, so branches cannot be shown.');
    const b = await new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([]), run: stubRun({ 'rev-parse': () => { throw errWith({ code: 128, stderr: "fatal: detected dubious ownership in repository at 'x'" }); } }) }).refresh();
    assert.strictEqual(b.reason, 'Git does not trust this folder because it belongs to another Windows user.');
    const noBase = await new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([]), config: { gh: false }, run: stubRun(okHandlers({ refs: { stdout: 'refs/heads/dev\t1', stderr: '' } })) }).refresh();
    assert.strictEqual(noBase.reason, 'No main branch found in the code folder.');
    // stop(): the signal passed to the runner is aborted and later refreshes do nothing
    let seenSignal = null;
    const calls = [];
    const svc = new GitSignalService({ projectId: 'p', workingDir: TMP, getBoard: board([]), config: { gh: false }, run: stubRun(okHandlers({ 'rev-parse': (args, opts) => { seenSignal = opts.signal; return { stdout: TMP, stderr: '' }; } }), calls) });
    await svc.refresh();
    svc.stop();
    assert.strictEqual(seenSignal.aborted, true);
    const n = calls.length;
    await svc.refresh();
    assert.strictEqual(calls.length, n, 'no calls after stop');
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* temp cleanup is best effort */ }
  console.log(`\nGit signals suite: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
