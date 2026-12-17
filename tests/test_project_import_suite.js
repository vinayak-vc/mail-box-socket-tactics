const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inspectProjectFolder } = require('../src/config/ProjectScanner');
const { prepareProject } = require('../src/config/ProjectCreator');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mailsocket-import-'));
try {
  const docs = path.join(root, 'Documentation');
  const data = path.join(root, 'data', 'projects', 'copied');
  fs.mkdirSync(docs, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  const mailbox = path.join(docs, 'TEAM_MAILBOX.md');
  const board = path.join(data, 'board.json');
  const state = path.join(data, 'mailbox_state.json');
  fs.writeFileSync(mailbox, '# Team\n\n## [MSG-001] C -> A | 2026-12-17 10:00 | OPEN\n\nKeep this.\n');
  fs.writeFileSync(board, JSON.stringify({ tasks: [{ id: 'BT-1', title: 'Keep' }] }));
  fs.writeFileSync(state, JSON.stringify({ messages: { 'MSG-001': { status: 'OPEN' } } }));
  fs.writeFileSync(path.join(docs, 'PROJECT_STATE.md'), '# Progress\n');

  const found = inspectProjectFolder(root);
  assert.strictEqual(found.mailbox.path, mailbox);
  assert.strictEqual(found.mailbox.format, 'tel');
  assert.strictEqual(found.board.path, board);
  assert.strictEqual(found.progress.statePath, state);
  assert(found.progress.files.some(p => p.endsWith('PROJECT_STATE.md')));
  assert.strictEqual(found.detected, true);

  const prepared = prepareProject({ name: 'Copied', mailboxPath: mailbox, docsDir: docs, workingDir: root, statePath: state, boardPath: board }, { allowExternal: true, existingIds: [] });
  assert.strictEqual(prepared.entry.statePath, state);
  assert.strictEqual(prepared.entry.boardPath, board);
  assert.strictEqual(fs.readFileSync(mailbox, 'utf8').includes('Keep this.'), true);
  console.log('Project import tests passed (6 assertions)');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
