/**
 * GitLinks.js
 * Small, pure helpers for the "Code" part of a board card (Phase 4):
 *  - finding the card id in a branch name (claude/BT-12-login -> BT-12)
 *  - checking branch names, pull request links and evidence links typed by agents or the owner
 *  - deciding whether a card has any evidence that the work was done
 *
 * Nothing here runs git or touches the disk. Error messages are plain sentences shown to the user as is.
 */

// The kinds of evidence a card can hold
const EVIDENCE_KINDS = ['test', 'pr', 'commit', 'note', 'link'];

const BRANCH_ERROR = 'That is not a valid branch name. Use letters, numbers, - _ / . only, for example claude/BT-12-login-page.';
const PR_ERROR = 'The pull request link must look like https://github.com/owner/repo/pull/42.';
const EVIDENCE_URL_ERROR = 'Evidence links must start with https://';

/**
 * Finds the card id in a branch or ref name.
 * "refs/remotes/origin/claude/BT-007-x" -> "BT-7"; "feature/BT-123x" -> null.
 * @param {string} ref
 * @returns {string|null}
 */
function parseCardId(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  // Drop the ref prefix so only the branch name itself is checked
  const name = ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, '');
  const m = /(?:^|\/)BT-0*(\d+)(?=$|[-_/.])/i.exec(name);
  return m ? 'BT-' + m[1] : null;
}

/**
 * Cleans a branch name typed by a person or agent.
 * Returns null for an empty value (meaning "unlink"); throws a plain message for an unsafe name.
 * The name is only ever compared with git's ref list, never passed to git, but we still keep it strict.
 * @param {string} s
 * @returns {string|null}
 */
function normalizeBranchInput(s) {
  if (s === undefined || s === null) return null;
  if (typeof s !== 'string') throw new Error(BRANCH_ERROR);
  let name = s.trim();
  if (name.startsWith('refs/heads/')) name = name.slice('refs/heads/'.length);
  else if (name.startsWith('origin/')) name = name.slice('origin/'.length);
  if (name === '') return null;

  const safe =
    /^[A-Za-z0-9._/-]{1,120}$/.test(name) &&
    !name.startsWith('-') && !name.startsWith('/') &&
    !name.endsWith('/') && !name.endsWith('.') && !name.endsWith('.lock') &&
    !name.includes('..') && !name.includes('//') && !name.includes('@{') &&
    !name.split('/').some(part => part.startsWith('.'));
  if (!safe) throw new Error(BRANCH_ERROR);
  return name;
}

/**
 * Checks a pull request link and returns it in a clean form, without any ?query or #hash.
 * Returns null for an empty value (meaning "unlink").
 * @param {string} s
 * @param {string[]} [prHosts=['github.com']] allowed host names (config.git.prHosts)
 * @returns {string|null}
 */
function normalizePrUrl(s, prHosts = ['github.com']) {
  if (s === undefined || s === null) return null;
  if (typeof s !== 'string') throw new Error(PR_ERROR);
  const raw = s.trim();
  if (raw === '') return null;
  if (raw.length > 300) throw new Error(PR_ERROR);

  let u;
  try { u = new URL(raw); } catch (_) { throw new Error(PR_ERROR); }
  const hosts = (Array.isArray(prHosts) ? prHosts : ['github.com']).map(h => String(h).toLowerCase());
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !hosts.includes(u.hostname.toLowerCase())) {
    throw new Error(PR_ERROR);
  }
  const m = /^\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})\/pull\/(\d{1,9})$/.exec(u.pathname);
  if (!m) throw new Error(PR_ERROR);
  return `https://${u.hostname.toLowerCase()}/${m[1]}/${m[2]}/pull/${m[3]}`;
}

/**
 * Checks the optional link on a piece of evidence: https only, no user or password, at most 500 characters.
 * Returns null when no link was given.
 * @param {string} s
 * @returns {string|null}
 */
function normalizeEvidenceUrl(s) {
  if (s === undefined || s === null) return null;
  if (typeof s !== 'string') throw new Error(EVIDENCE_URL_ERROR);
  const raw = s.trim();
  if (raw === '') return null;
  if (raw.length > 500 || /\s/.test(raw)) throw new Error(EVIDENCE_URL_ERROR);
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error(EVIDENCE_URL_ERROR); }
  if (u.protocol !== 'https:' || u.username || u.password || !/^https:\/\//i.test(raw)) throw new Error(EVIDENCE_URL_ERROR);
  return raw;
}

/**
 * True when the card shows any proof of the work: evidence, a linked pull request,
 * or a comment with a GitHub pull request link (covers cards finished before Phase 4).
 * Reads the card defensively: old cards have none of these fields.
 * @param {object} card
 * @returns {boolean}
 */
function hasEvidence(card) {
  if (!card) return false;
  if (Array.isArray(card.evidence) && card.evidence.length > 0) return true;
  if (card.prUrl) return true;
  const comments = Array.isArray(card.comments) ? card.comments : [];
  return comments.some(c => c && /https:\/\/github\.com\/\S+\/pull\/\d+/i.test(String(c.text || '')));
}

module.exports = { parseCardId, normalizeBranchInput, normalizePrUrl, normalizeEvidenceUrl, hasEvidence, EVIDENCE_KINDS };
