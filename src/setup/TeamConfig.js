/**
 * TeamConfig.js
 * The joining computer's team settings: <MailSocket home>/config/remote.json, the file McpServer reads at start to work
 * on another computer's board ("join mode"). Joining writes it, leaving deletes it. This module holds no state.
 *
 * Keys ("msk_...") never appear in errors, logs or the values returned here except `data`, which only the broker and
 * the connection test read. `host` is always just "name:port" (never the full address).
 */

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../domain/FileLock');
const { checkRemoteUrl, RemoteToolClient } = require('../mcp/RemoteMcpServer');

const FILE_NAME = 'remote.json';
const MAX_TEXT_BYTES = 16 * 1024;
const AGENT_NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,39}$/;
const COMPUTER_KEY = /^msk_[A-Za-z0-9_-]{20,200}$/;

const MSG_NOT_JOIN_TEXT = 'This is not a MailSocket join text. Copy the whole text from the host again.';
const MSG_NO_ADDRESS = "The join text has no host address yet. Ask the person who runs the host to set 'Address other computers use' and make a new join text.";
const MSG_NO_KEY = 'This join text has no computer key. Ask the host owner to click Add a computer again.';
const MSG_DAMAGED = 'The team settings file on this computer is damaged.';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** "name:port" of an address, or '' when it is not an address */
function hostOf(url) {
  try { return new URL(String(url)).host; } catch (_) { return ''; }
}

/**
 * Checks pasted join text (or an opened remote.json). Returns { url, tokens, projectUuids }; throws an Error with a
 * plain message. Old single-key fields ("agent", "token") are dropped.
 */
function parseJoinText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new Error(MSG_NOT_JOIN_TEXT);
  let json;
  try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (_) { throw new Error(MSG_NOT_JOIN_TEXT); }
  if (!isPlainObject(json) || typeof json.url !== 'string') throw new Error(MSG_NOT_JOIN_TEXT);

  if (json.url.includes('PUT-HOST-ADDRESS-HERE')) throw new Error(MSG_NO_ADDRESS);
  const checked = checkRemoteUrl(json.url, {}); // never honours MAILBOX_REMOTE_ALLOW_HTTP from this process
  if (checked.error) throw new Error(checked.error);

  // 1-5 computer keys, one per AI helper type ("Claude", "Codex", ...)
  const tokens = {};
  const entries = isPlainObject(json.tokens) ? Object.entries(json.tokens) : [];
  if (entries.length < 1 || entries.length > 5) throw new Error(MSG_NO_KEY);
  for (const [name, value] of entries) {
    if (!AGENT_NAME.test(name) || typeof value !== 'string' || !COMPUTER_KEY.test(value)) throw new Error(MSG_NO_KEY);
    tokens[name] = value;
  }

  // Optional: project id -> uuid the host had when the join text was made
  const projectUuids = {};
  if (json.projectUuids !== undefined) {
    if (!isPlainObject(json.projectUuids)) throw new Error(MSG_NOT_JOIN_TEXT);
    const pairs = Object.entries(json.projectUuids);
    if (pairs.length > 200) throw new Error(MSG_NOT_JOIN_TEXT);
    for (const [id, uuid] of pairs) {
      if (typeof uuid !== 'string') throw new Error(MSG_NOT_JOIN_TEXT);
      projectUuids[id] = uuid;
    }
  }
  return { url: checked.url, tokens, projectUuids };
}

/** Reads <configDir>/remote.json. Never throws: { exists, data|null, error|null } */
function readTeamFile(configDir) {
  const file = path.join(configDir, FILE_NAME);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: null, error: null };
    return { exists: true, data: null, error: MSG_DAMAGED };
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainObject(data) || typeof data.url !== 'string' || !data.url.trim()) return { exists: true, data: null, error: MSG_DAMAGED };
    // an older file ({ url, token, agent }) holds one key: read it as tokens so it can be tested and merged
    if (!isPlainObject(data.tokens) && typeof data.token === 'string' && data.token) {
      data.tokens = { [typeof data.agent === 'string' && data.agent ? data.agent : 'Claude']: data.token };
    }
    if (!isPlainObject(data.tokens) || !Object.keys(data.tokens).length) {
      return { exists: true, data: null, error: 'The team settings on this computer have no computer key. Paste a new join text from the host.' };
    }
    return { exists: true, data, error: null };
  } catch (_) {
    return { exists: true, data: null, error: MSG_DAMAGED };
  }
}

/**
 * Combines the saved settings with a new join text. Same host (origin): keys and project ids are merged, the new ones
 * win. Different host: the new text replaces everything, and replacesOtherHost tells the caller to ask first.
 */
function mergeTeam(existing, incoming) {
  const originOf = (u) => { try { return new URL(String(u)).origin; } catch (_) { return null; } };
  const same = isPlainObject(existing) && originOf(existing.url) !== null && originOf(existing.url) === originOf(incoming.url);
  if (!same) {
    return {
      data: { url: incoming.url, tokens: { ...incoming.tokens }, projectUuids: { ...(incoming.projectUuids || {}) } },
      // nothing saved (or a damaged file) is not "another host"
      replacesOtherHost: isPlainObject(existing) && originOf(existing.url) !== null
    };
  }
  const oldTokens = isPlainObject(existing.tokens) ? existing.tokens : {};
  const oldUuids = isPlainObject(existing.projectUuids) ? existing.projectUuids : {};
  return {
    data: {
      url: incoming.url,
      tokens: { ...oldTokens, ...incoming.tokens },
      // the host always sends its full, current project list: a project it removed must not stay behind
      projectUuids: incoming.projectUuids && Object.keys(incoming.projectUuids).length ? { ...incoming.projectUuids } : { ...oldUuids }
    },
    replacesOtherHost: false
  };
}

/** Saves the settings atomically; only this user may read them where the system supports it */
function writeTeamFile(configDir, data) {
  const file = path.join(configDir, FILE_NAME);
  // created readable by this user only (no moment where other users could read the keys)
  writeJsonAtomicSync(file, data, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch (err) { console.warn(`[TeamConfig] Could not limit who can read ${file}: ${err.message}`); }
  }
}

/** Deletes the settings (leave the team). A file that is already gone is fine. */
function removeTeamFile(configDir) {
  try {
    fs.unlinkSync(path.join(configDir, FILE_NAME));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Asks the host "who am I?" once for every AI helper in the settings, all at the same time, with no retries.
 * Resolves { state, host, version, agents:[{agent, connectedAs, ok, error}], replaced:[project names] }.
 */
async function testTeam(data, { timeoutMs = 8000 } = {}) {
  const host = hostOf(data && data.url);
  const result = { state: 'error', host, version: null, agents: [], replaced: [] };
  const checked = data && typeof data.url === 'string' ? checkRemoteUrl(data.url, {}) : { error: MSG_DAMAGED };
  const tokens = data && isPlainObject(data.tokens) ? data.tokens : {};
  if (checked.error || !Object.keys(tokens).length) return result;

  const answers = await Promise.all(Object.entries(tokens).map(async ([agent, token]) => {
    const client = new RemoteToolClient({ url: checked.url, token: String(token || ''), agent, retryDelaysMs: [], requestTimeoutMs: timeoutMs });
    try {
      const hello = await client.hello();
      return { agent, connectedAs: hello.instance || hello.agent || agent, ok: true, error: null, hello };
    } catch (err) {
      return { agent, connectedAs: null, ok: false, error: err.message, code: err.code || 'HOST_ERROR' };
    }
  }));
  // refused: the host does not know this key any more (removed or replaced there); the join route drops such keys
  result.agents = answers.map(({ agent, connectedAs, ok, error, code }) => ({ agent, connectedAs, ok, error, refused: !ok && code === 'HOST_REFUSED' }));

  const good = answers.filter(a => a.ok);
  const bad = answers.filter(a => !a.ok);
  if (good.length) {
    const hello = good[0].hello;
    result.version = (hello.server && hello.server.version) || null;
    // A joined project the host replaced with a copy (new uuid) or no longer has at all
    const joined = isPlainObject(data.projectUuids) ? data.projectUuids : {};
    const onHost = new Map((hello.projects || []).map(p => [p.id, p]));
    for (const [id, uuid] of Object.entries(joined)) {
      const p = onHost.get(id);
      if (!p) result.replaced.push(id);
      else if (p.uuid && uuid && p.uuid !== uuid) result.replaced.push(p.name || p.id);
    }
  }

  if (bad.some(a => a.code === 'HOST_REFUSED')) result.state = 'key_refused';
  else if (bad.length && bad.every(a => a.code === 'HOST_OFFLINE' || a.code === 'HOST_NOT_FOUND')) result.state = 'unreachable';
  else if (bad.some(a => a.code === 'HOST_TOO_OLD')) result.state = 'host_too_old';
  else if (bad.length) result.state = 'error';
  else result.state = result.replaced.length ? 'project_replaced' : 'connected';
  return result;
}

module.exports = { parseJoinText, readTeamFile, mergeTeam, writeTeamFile, removeTeamFile, hostOf, testTeam };
