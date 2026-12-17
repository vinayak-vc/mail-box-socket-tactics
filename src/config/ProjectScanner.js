/** Read-only discovery of a copied project folder. Nothing in the selected folder is changed. */
const fs = require('fs');
const path = require('path');
const { parseMailboxMessages } = require('../protocol/MessageProtocol');

const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'binaries', 'intermediate', 'saved', '.cache']);
const MAILBOX_NAMES = new Set(['team_mailbox.md', 'mailbox.md', 'teammailbox.md']);
const MAX_DEPTH = 5;
const MAX_FILE = 8 * 1024 * 1024;

function localFolder(folder) {
  if (typeof folder !== 'string' || !folder.trim() || folder.includes('\0') || /^(\\\\|\/\/)/.test(folder) || !path.isAbsolute(folder)) {
    throw Object.assign(new Error('Project folder must be an absolute local folder.'), { statusCode: 400 });
  }
  const abs = path.resolve(folder);
  let st; try { st = fs.statSync(abs); } catch (_) { throw Object.assign(new Error(`Project folder does not exist: ${abs}`), { statusCode: 400 }); }
  if (!st.isDirectory()) throw Object.assign(new Error(`Project folder is not a directory: ${abs}`), { statusCode: 400 });
  return abs;
}

function walk(root) {
  const out = [];
  function visit(dir, depth) {
    if (depth > MAX_DEPTH) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') && ent.name !== '.env') continue;
      if (ent.isDirectory()) { if (!SKIP.has(ent.name.toLowerCase())) visit(path.join(dir, ent.name), depth + 1); continue; }
      if (ent.isFile()) out.push(path.join(dir, ent.name));
    }
  }
  visit(root, 0); return out;
}

function readJson(file) {
  try { if (fs.statSync(file).size > MAX_FILE) return null; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function detectFormat(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').slice(0, 100000);
    return /##\s+\[MSG-\d+\]/i.test(text) ? 'tel' : 'broker';
  } catch (_) { return 'tel'; }
}

function inspectProjectFolder(folder) {
  const root = localFolder(folder);
  const files = walk(root);
  const byName = (name) => files.filter(f => path.basename(f).toLowerCase() === name);
  const mailboxCandidates = files.filter(f => MAILBOX_NAMES.has(path.basename(f).toLowerCase()))
    .sort((a, b) => (a.toLowerCase().includes('documentation') ? -1 : 1) - (b.toLowerCase().includes('documentation') ? -1 : 1));
  const jsonCandidates = files.filter(f => path.basename(f).toLowerCase() === 'board.json');
  const stateCandidates = files.filter(f => /mailbox_state\.json$/i.test(f));
  const configPath = path.join(root, 'config', 'local.json');
  const config = readJson(configPath);
  const mailbox = mailboxCandidates[0] || null;
  const board = jsonCandidates.find(f => /data[\\/]projects[\\/]/i.test(f)) || jsonCandidates[0] || null;
  const state = stateCandidates.find(f => /data[\\/]projects[\\/]/i.test(f)) || stateCandidates[0] || null;
  let mailboxMessages = null;
  if (mailbox) {
    try { mailboxMessages = parseMailboxMessages(fs.readFileSync(mailbox, 'utf8')).length; } catch (_) { mailboxMessages = null; }
  }
  const progressFiles = files.filter(f => /(^|[\\/])(tasks|project_state|known_issues)\.md$/i.test(f) || /TEAM_MAILBOX\.md$/i.test(f));
  const boardData = board ? readJson(board) : null;
  const stateData = state ? readJson(state) : null;
  const projectName = path.basename(root);
  return {
    folder: root,
    suggestedName: projectName,
    headerFormat: mailbox ? detectFormat(mailbox) : 'tel',
    mailbox: mailbox ? { path: mailbox, messageCount: mailboxMessages, format: detectFormat(mailbox), candidates: mailboxCandidates } : null,
    board: board ? { path: board, taskCount: Array.isArray(boardData?.tasks) ? boardData.tasks.length : null, candidates: jsonCandidates } : null,
    progress: { files: progressFiles, statePath: state, stateCount: stateData && typeof stateData === 'object' ? Object.keys(stateData).length : null },
    sourceConfig: config && config.projects ? { path: configPath, projectIds: Object.keys(config.projects) } : null,
    detected: Boolean(mailbox || board || state || progressFiles.length || config)
  };
}

module.exports = { inspectProjectFolder };
