import React, { useState, useEffect } from 'react';
import { 
  Bot, 
  Play, 
  Pause, 
  Terminal, 
  Radio, 
  CheckCircle, 
  AlertTriangle, 
  Clock, 
  ExternalLink,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  X,
  Monitor,
  Plus,
  KeyRound,
  Trash2,
  Copy,
  Download
} from 'lucide-react';
import { Agent, SystemSnapshot, AgentKey } from '../types';
import { client, onProjectChange } from '../api';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';

// ─── Other computers (per-computer keys) ───────────────────────
// The AI helper types a computer can run. The card's own type is ticked by default.
const HELPER_TYPES = ['Claude', 'Codex', 'Antigravity'];

/** "Office laptop" -> "Officelaptop": letters and digits only, first letter upper case, rest lower case */
function computerSlug(label: string): string {
  const raw = label.replace(/[^A-Za-z0-9]/g, '');
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase() : '';
}
/** A usable name starts with a letter and has 1-20 letters or digits */
const isValidSlug = (slug: string) => /^[A-Za-z][A-Za-z0-9]{0,19}$/.test(slug);

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago" */
function timeAgo(iso: string): string {
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (!isFinite(secs)) return 'a while ago';
  if (secs < 60) return 'just now';
  const units: [number, string][] = [[86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [size, name] of units) {
    const n = Math.floor(secs / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? '' : 's'} ago`;
  }
  return 'just now';
}

/** "online" / "last seen 2 hours ago" / "not seen since MailSocket started" (last-seen times are kept in memory only) */
function computerStatus(k: AgentKey): string {
  if (k.online) return 'online';
  if (k.lastSeenAt) return `last seen ${timeAgo(k.lastSeenAt)}`;
  return 'not seen since MailSocket started';
}

/** What the shown-once screen needs */
interface JoinResult { computer: string; joinFile: string; hostAddressKnown: boolean; agents: string[] }

/** "Claude", "Claude and Codex", "Claude, Codex and Antigravity" */
const joinNames = (names: string[]) => names.length <= 1 ? (names[0] || 'the AI helper') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** "Address other computers use" box, asked for when the host has none yet (Add a computer and New key) */
const HostAddressField: React.FC<{ value: string; onChange: (v: string) => void }> = ({ value, onChange }) => (
  <div className="form-group">
    <label className="form-label" htmlFor="host-address">Address other computers use</label>
    <input id="host-address" className="form-input" type="url" required value={value} maxLength={300}
      placeholder="https://this-computer.your-tailnet.ts.net" onChange={(e) => onChange(e.target.value)} />
    <div className="setup-note">
      Turn on remote access (zrok) in Settings, or run <code>tailscale serve</code> on this computer and paste its https address.
      Home Wi-Fi addresses like 192.168.x.x do not work.
    </div>
  </div>
);

/** "New key" when the host has no "Address other computers use" yet: ask for it first (the server saves it) */
const NewKeyModal: React.FC<{ keyInfo: AgentKey; onClose: () => void; onDone: (r: JoinResult) => void }> = ({ keyInfo, onClose, onDone }) => {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit = address.trim() !== '' && !busy;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await client.newComputerKey(keyInfo.id, address.trim());
      onDone({ computer: keyInfo.label, joinFile: res.joinFile, hostAddressKnown: res.hostAddressKnown, agents: res.agents || [keyInfo.agent] });
    } catch (err: any) {
      // The server's own words, shown plainly
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Modal title="New key" onClose={onClose} maxWidth="480px" dismissOnBackdrop={false}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="setup-note" style={{ marginTop: 0 }}>
            Make a new key for {keyInfo.agent} on {keyInfo.label}? The old key stops working right away.
          </div>
          <HostAddressField value={address} onChange={setAddress} />
          {error && <div role="alert" className="setup-note" style={{ color: 'var(--color-danger)' }}>{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {busy ? 'Making key...' : 'New key'}
          </button>
        </div>
      </form>
    </Modal>
  );
};

/** "Add a computer": name it, tick the AI helpers, then hand over the shown-once result.
 *  needsAddress: the host has no "Address other computers use" yet, so ask for it once (the server saves it). */
const AddComputerModal: React.FC<{ defaultType: string; needsAddress: boolean; onClose: () => void; onAdded: (r: JoinResult) => void }> = ({ defaultType, needsAddress, onClose, onAdded }) => {
  const [label, setLabel] = useState('');
  const [address, setAddress] = useState('');
  const [types, setTypes] = useState<string[]>(HELPER_TYPES.includes(defaultType) ? [defaultType] : []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const slug = computerSlug(label);
  // same rules as the server: 1-40 characters, a name that starts with a letter, not "Host"
  const valid = isValidSlug(slug) && label.trim().length <= 40 && slug.toLowerCase() !== 'host';
  // The hint uses the first ticked helper (or the card's own type) so the owner sees the exact name
  const hintType = types[0] || defaultType;
  const toggle = (t: string) => setTypes(prev => prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]);
  // The address is only asked for when the host has none; the server checks it and answers in plain words
  const addressOk = !needsAddress || address.trim() !== '';
  const canAdd = valid && types.length > 0 && addressOk && !busy;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAdd) return;
    setBusy(true);
    setError(null);
    try {
      const res = await client.addComputer(label.trim(), types, needsAddress ? address.trim() : undefined);
      onAdded({ computer: res.computer || label.trim(), joinFile: res.joinFile, hostAddressKnown: res.hostAddressKnown,
        agents: res.agents || res.keys.map(k => k.agent) });
    } catch (err: any) {
      // The server's own words, shown plainly
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Modal title="Add a computer" onClose={onClose} maxWidth="480px" dismissOnBackdrop={false}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="form-group">
            <label className="form-label" htmlFor="computer-label">What do you call that computer?</label>
            <input id="computer-label" className="form-input" placeholder="e.g. Office laptop" value={label} maxLength={40}
              onChange={(e) => setLabel(e.target.value)} autoFocus />
            {valid && (
              <div className="setup-note">Messages can be sent to it as {hintType}-{slug}.</div>
            )}
            {!valid && label.trim() !== '' && (
              <div className="setup-note">{slug.toLowerCase() === 'host' ? 'That name is reserved.' : 'Use a name that starts with a letter (up to 20 letters or numbers).'}</div>
            )}
          </div>
          <div className="form-group">
            <div className="form-label">Which AI helpers will run there?</div>
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '13px' }}>
              {HELPER_TYPES.map(t => (
                <label key={t} style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input type="checkbox" checked={types.includes(t)} onChange={() => toggle(t)} />
                  <span>{t}</span>
                </label>
              ))}
            </div>
          </div>
          {needsAddress && <HostAddressField value={address} onChange={setAddress} />}
          {error && <div role="alert" className="setup-note" style={{ color: 'var(--color-danger)' }}>{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!canAdd}>
            {busy ? 'Adding...' : 'Add'}
          </button>
        </div>
      </form>
    </Modal>
  );
};

/** Shown-once screen with the join file (remote.json). Closing it forgets the file. */
const JoinFileModal: React.FC<{ result: JoinResult; onClose: () => void }> = ({ result, onClose }) => {
  const [copied, setCopied] = useState(false);
  const boxRef = React.useRef<HTMLTextAreaElement>(null);
  const name = result.computer;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.joinFile);
    } catch (_) {
      // Clipboard blocked (e.g. not https): select the text so Ctrl+C works
      boxRef.current?.select();
      document.execCommand?.('copy');
    }
    setCopied(true);
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([result.joinFile], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'remote.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Modal title="Add a computer" onClose={onClose} maxWidth="560px" dismissOnBackdrop={false}>
      <div className="modal-body">
        <p style={{ fontSize: '13px', color: 'var(--text-primary)', marginBottom: '10px' }}>
          {name} can now join. Copy this now: it is shown only once.
        </p>
        <textarea ref={boxRef} className="form-input" readOnly value={result.joinFile} rows={6}
          aria-label="Join file (remote.json)" style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '11px', resize: 'vertical' }}
          onFocus={(e) => e.currentTarget.select()} />
        <div style={{ display: 'flex', gap: '8px', margin: '8px 0 12px' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>
            <Copy size={12} /><span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={download}>
            <Download size={12} /><span>Download remote.json</span>
          </button>
        </div>
        <ol style={{ fontSize: '13px', color: 'var(--text-secondary)', paddingLeft: '18px', lineHeight: 1.6 }}>
          <li>On {name}, open MailSocket and go to Settings &gt; Team.</li>
          <li>Click Join a team and paste this text (or click Open file and pick the downloaded remote.json).</li>
          <li>Close and reopen {joinNames(result.agents)} on that computer.</li>
        </ol>
        {!result.hostAddressKnown && (
          <div className="setup-note" style={{ color: 'var(--color-warning)' }}>
            Replace PUT-HOST-ADDRESS-HERE with this computer's address (set up remote access in Settings first).
          </div>
        )}
        <div className="setup-note">Lost it? Click New key at any time.</div>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-primary" onClick={onClose}>I copied it</button>
      </div>
    </Modal>
  );
};

interface AgentsViewProps {
  snapshot: SystemSnapshot | null;
  onRefresh: () => void;
}

export const AgentsView: React.FC<AgentsViewProps> = ({ snapshot, onRefresh }) => {
  // Only the id is stored; the drawer always shows the live agent from the snapshot (never a stale copy)
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const selectedAgent: Agent | null = selectedAgentId ? ((snapshot?.agents || []).find(a => a.id === selectedAgentId) || null) : null;
  const setSelectedAgent = (a: Agent | null) => setSelectedAgentId(a ? a.id : null);
  useEffect(() => onProjectChange(() => { setSelectedAgentId(null); setTestResult(null); }), []);
  const [testResult, setTestResult] = useState<any | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [setupStatus, setSetupStatus] = useState<string | null>(null);

  // Other computers: keys come from GET /api/agent-keys (owner only). null = not loaded yet.
  const [computerKeys, setComputerKeys] = useState<AgentKey[] | null>(null);
  // "Address other computers use" (zrok or saved); null = not set yet, so Add a computer asks for it
  const [hostAddress, setHostAddress] = useState<string | null>(null);
  const [keysNote, setKeysNote] = useState<string | null>(null);
  const [notOwner, setNotOwner] = useState(false);
  const [addFor, setAddFor] = useState<string | null>(null);
  const [joinResult, setJoinResult] = useState<JoinResult | null>(null);
  const [pendingKey, setPendingKey] = useState<{ kind: 'rotate' | 'remove'; key: AgentKey } | null>(null);

  const loadComputerKeys = React.useCallback(async () => {
    try {
      const res = await client.listAgentKeys();
      setComputerKeys(res.keys);
      setHostAddress(res.hostAddress);
      setKeysNote(res.problem);
      setNotOwner(false);
    } catch (err: any) {
      if (err.status === 403) { setNotOwner(true); setComputerKeys([]); setKeysNote(null); }
      else setKeysNote(err.message);
    }
  }, []);

  useEffect(() => {
    loadComputerKeys();
    // Refetch when a key changes, and once a minute so "online / last seen" stays fresh
    const off = client.subscribe((eventType) => { if (eventType === 'AGENT_KEYS_CHANGED') loadComputerKeys(); });
    const timer = setInterval(loadComputerKeys, 60000);
    return () => { off(); clearInterval(timer); };
  }, [loadComputerKeys]);

  const confirmKeyAction = async () => {
    if (!pendingKey) return;
    const { kind, key } = pendingKey;
    setPendingKey(null);
    try {
      if (kind === 'rotate') {
        const res = await client.newComputerKey(key.id);
        setJoinResult({ computer: key.label, joinFile: res.joinFile, hostAddressKnown: res.hostAddressKnown,
          agents: res.agents || [key.agent] });
      } else {
        await client.removeComputer(key.id);
        setSetupStatus(`${key.label} was removed.`);
      }
    } catch (err: any) {
      setSetupStatus(err.message);
    }
    loadComputerKeys();
  };

  const handleAutoSetup = async () => {
    setActionLoading('auto-setup');
    setSetupStatus(null);
    try {
      const res = await client.setupAgentsAuto();
      const count = Array.isArray(res.configured) ? res.configured.length : 0;
      setSetupStatus(`Configured ${count} agent(s) automatically.`);
      onRefresh();
    } catch (err: any) {
      setSetupStatus(`Setup failed: ${err.message}`);
    } finally {
      setActionLoading(null);
    }
  };

  if (!snapshot) return null;

  const agents = snapshot.agents || [];

  const handleTogglePause = async (agent: Agent) => {
    setActionLoading(agent.id);
    try {
      await client.updateAgent(agent.id, { paused: !agent.paused });
      onRefresh();
    } catch (err: any) {
      setSetupStatus(`Error updating agent ${agent.id}: ${err.message}`);
    } finally {
      setActionLoading(null);
    }
  };

  const handleTestAgent = async (agent: Agent) => {
    setActionLoading(agent.id);
    setTestResult(null);
    try {
      const res = await client.testAgent(agent.id);
      setTestResult(res);
    } catch (err: any) {
      setTestResult({ capable: false, status: 'Error', details: err.message });
    } finally {
      setActionLoading(null);
    }
  };

  const renderStatusBadge = (status: string) => {
    switch (status) {
      case 'working':
        return <span className="status-pill status-working"><span className="status-dot"></span>WORKING</span>;
      case 'idle':
        return <span className="status-pill status-online"><span className="status-dot"></span>IDLE / READY</span>;
      case 'paused':
        return <span className="status-pill status-idle"><span className="status-dot"></span>PAUSED</span>;
      case 'degraded':
        return <span className="status-pill status-degraded"><span className="status-dot"></span>DEGRADED</span>;
      case 'disabled':
        return <span className="status-pill status-offline"><span className="status-dot"></span>DISABLED</span>;
      default:
        return <span className="status-pill status-offline"><span className="status-dot"></span>OFFLINE</span>;
    }
  };

  return (
    <div className="content-view">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            <Bot size={20} />
            <span>Registered AI Coding Agents</span>
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
            Multi-agent team coordinating asynchronously via local WebSocket notifications and TEAM_MAILBOX.md.
          </p>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px' }}>
          <button
            className="btn btn-primary btn-sm"
            onClick={handleAutoSetup}
            disabled={actionLoading === 'auto-setup'}
          >
            <ShieldCheck size={14} />
            <span>{actionLoading === 'auto-setup' ? 'Setting up...' : 'Set up agents automatically'}</span>
          </button>
          {setupStatus && (
            <span role="status" style={{ fontSize: '12px', color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>{setupStatus}</span>
          )}
        </div>
      </div>

      {/* Agent Cards Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '20px' }}>
        {agents.map((agent) => {
          return (
            <div 
              key={agent.id} 
              className="metric-card" 
              style={{ cursor: 'pointer', position: 'relative' }}
              onClick={() => setSelectedAgent(agent)}
            >
              {/* Header */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ 
                    width: '36px', 
                    height: '36px', 
                    borderRadius: '8px', 
                    background: agent.vendor === 'Anthropic' ? 'rgba(239, 68, 68, 0.15)' : agent.vendor === 'OpenAI' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(56, 189, 248, 0.15)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    color: '#fff'
                  }}>
                    {agent.partyCode}
                  </div>
                  <div>
                    <h3 style={{ fontSize: '15px', color: '#fff', fontWeight: 700 }}>{agent.displayName}</h3>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                      ID: {agent.id} · {agent.vendor}
                    </span>
                  </div>
                </div>
                {renderStatusBadge(agent.status)}
              </div>

              {/* Role */}
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '12px' }}>
                {agent.role}
              </div>

              {/* Execution / Current Task */}
              <div style={{ background: 'var(--bg-input)', padding: '10px 12px', borderRadius: '6px', marginBottom: '12px' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '4px' }}>
                  Current Execution
                </div>
                {agent.currentTaskId ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="status-dot" style={{ background: 'var(--accent-primary)' }}></span>
                    <span style={{ fontSize: '12px', color: 'var(--accent-primary)', fontWeight: 600, fontFamily: 'var(--font-mono)' }}>
                      {agent.currentTaskId}: {agent.currentTaskTitle || 'Processing...'}
                    </span>
                  </div>
                ) : (
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                    No active task in progress (dormant)
                  </div>
                )}
              </div>

              {/* Metrics */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px', marginBottom: '14px', fontSize: '12px', overflowWrap: 'anywhere' }}>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>Completed Tasks: </span>
                  <strong style={{ color: 'var(--color-success)', fontFamily: 'var(--font-mono)' }}>{agent.completedCount}</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>Failed Tasks: </span>
                  <strong style={{ color: agent.failedCount > 0 ? 'var(--color-danger)' : 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    {agent.failedCount}
                  </strong>
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>Work Queue: </span>
                  <strong style={{ fontFamily: 'var(--font-mono)' }}>{(agent as any).workQueueCount ?? 0} cards in queue</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>Last Read: </span>
                  <strong style={{ fontFamily: 'var(--font-mono)' }}>
                    {(agent as any).readCursor > 0 ? `MSG-${(agent as any).readCursor}` : 'never'}
                  </strong>
                </div>
              </div>

              {/* Computers this AI helper runs on (this one plus any joined computers) */}
              <div style={{ marginBottom: '14px', fontSize: '12px' }} onClick={(e) => e.stopPropagation()}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '4px' }}>Computers</div>
                <div className="setup-file"><Monitor size={12} /><span>This computer</span></div>
                {(computerKeys || []).filter(k => k.agent.toLowerCase() === agent.id.toLowerCase()).map(k => (
                  <div key={k.id} className="setup-file" style={{ justifyContent: 'space-between' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <Monitor size={12} color={k.online ? 'var(--color-success)' : undefined} />
                      <span style={{ overflowWrap: 'anywhere' }}>{k.label} · {computerStatus(k)}</span>
                    </span>
                    {!notOwner && (
                      <span style={{ display: 'flex', gap: '6px' }}>
                        <button className="btn btn-secondary btn-sm" onClick={() => setPendingKey({ kind: 'rotate', key: k })}>
                          <KeyRound size={12} /><span>New key</span>
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => setPendingKey({ kind: 'remove', key: k })}>
                          <Trash2 size={12} /><span>Remove</span>
                        </button>
                      </span>
                    )}
                  </div>
                ))}
                {keysNote && <div className="setup-note">{keysNote}</div>}
                {snapshot.team?.joined ? (
                  // A computer that joined another team cannot hand out keys: that is done on the host
                  <div className="setup-note">This computer is part of {snapshot.team.host || 'another computer'}'s team. Add computers from the host.</div>
                ) : notOwner ? (
                  <div className="setup-note">Only the MailSocket owner can add or remove computers.</div>
                ) : computerKeys !== null && (
                  <button className="btn btn-secondary btn-sm" style={{ marginTop: '4px' }} onClick={() => setAddFor(agent.id)}>
                    <Plus size={12} /><span>Add a computer</span>
                  </button>
                )}
              </div>

              {/* Footer Controls */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '10px', borderTop: '1px solid var(--border-subtle)' }} onClick={(e) => e.stopPropagation()}>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Integration: <strong>{agent.integrationMethod.toUpperCase()}</strong>
                </span>

                <div style={{ display: 'flex', gap: '8px' }}>
                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleTogglePause(agent)}
                    disabled={actionLoading === agent.id}
                    title={agent.paused ? "Resume task assignments" : "Pause new task assignments (without killing active work)"}
                  >
                    {agent.paused ? <Play size={12} color="var(--color-success)" /> : <Pause size={12} color="var(--color-warning)" />}
                    <span>{agent.paused ? 'Resume' : 'Pause'}</span>
                  </button>

                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleTestAgent(agent)}
                    disabled={actionLoading === agent.id}
                  >
                    <Terminal size={12} />
                    <span>Test</span>
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Test Result Banner */}
      {testResult && (
        <div style={{ marginTop: '20px', padding: '14px 18px', background: 'var(--bg-card)', border: '1px solid var(--border-accent)', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {testResult.capable ? <CheckCircle2 size={18} color="var(--color-success)" /> : <AlertTriangle size={18} color="var(--color-warning)" />}
            <div>
              <strong style={{ fontSize: '13px', color: '#fff' }}>Test Result for {testResult.agentId}: {testResult.status}</strong>
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{testResult.details}</div>
            </div>
          </div>
          <button className="btn btn-secondary btn-sm" onClick={() => setTestResult(null)}>Dismiss</button>
        </div>
      )}

      {/* Other computers: add, shown-once join file, new key, remove */}
      {addFor && (
        <AddComputerModal
          defaultType={addFor}
          needsAddress={!hostAddress}
          onClose={() => setAddFor(null)}
          onAdded={(r) => { setAddFor(null); setJoinResult(r); loadComputerKeys(); }}
        />
      )}
      {joinResult && <JoinFileModal result={joinResult} onClose={() => setJoinResult(null)} />}
      {pendingKey && pendingKey.kind === 'rotate' && !hostAddress && (
        <NewKeyModal
          keyInfo={pendingKey.key}
          onClose={() => setPendingKey(null)}
          onDone={(r) => { setPendingKey(null); setJoinResult(r); loadComputerKeys(); }}
        />
      )}
      {pendingKey && pendingKey.kind === 'rotate' && hostAddress && (
        <ConfirmDialog
          title="New key"
          message={`Make a new key for ${pendingKey.key.agent} on ${pendingKey.key.label}? The old key stops working right away.`}
          confirmLabel="New key"
          onConfirm={confirmKeyAction}
          onCancel={() => setPendingKey(null)}
        />
      )}
      {pendingKey && pendingKey.kind === 'remove' && (
        <ConfirmDialog
          title={`Remove ${pendingKey.key.label}?`}
          message={`${pendingKey.key.agent} on ${pendingKey.key.label} will no longer be able to connect. Its messages stay in the mailbox. Anything it was working on goes back to the queue in about 2 minutes.`}
          confirmLabel="Remove"
          danger
          onConfirm={confirmKeyAction}
          onCancel={() => setPendingKey(null)}
        />
      )}

      {/* Agent Detail Drawer */}
      {selectedAgent && (
        <div className="drawer-backdrop" onClick={() => setSelectedAgent(null)}>
          <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ width: '40px', height: '40px', borderRadius: '8px', background: 'var(--accent-glow)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 800 }}>
                  {selectedAgent.partyCode}
                </div>
                <div>
                  <h3 style={{ fontSize: '16px', color: '#fff' }}>{selectedAgent.displayName}</h3>
                  <span style={{ fontSize: '12px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    Agent ID: {selectedAgent.id}
                  </span>
                </div>
              </div>
              <button className="btn btn-secondary btn-sm" onClick={() => setSelectedAgent(null)}>
                <X size={16} />
              </button>
            </div>

            <div>
              <div className="form-label">Status & Connection</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '6px' }}>
                {renderStatusBadge(selectedAgent.status)}
                <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                  {selectedAgent.connected ? `WebSocket client connected to localhost:${snapshot.broker.port}` : 'No active socket connected'}
                </span>
              </div>
            </div>

            <div>
              <div className="form-label">Role & Capabilities</div>
              <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '8px' }}>{selectedAgent.role}</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {selectedAgent.capabilities.map((c, i) => (
                  <span key={i} className="status-pill status-idle btn-sm" style={{ fontSize: '11px' }}>
                    {c}
                  </span>
                ))}
              </div>
            </div>

            <div>
              <div className="form-label">Integration Configuration</div>
              <div className="code-preview">
                {JSON.stringify({
                  integrationMethod: selectedAgent.integrationMethod,
                  cliCommand: selectedAgent.cliCommand,
                  cliArgs: selectedAgent.cliArgs,
                  workingDir: selectedAgent.workingDir,
                  conversationId: selectedAgent.conversationId,
                  shell: false
                }, null, 2)}
              </div>
            </div>

            <div>
              <div className="form-label">Recent Error Telemetry</div>
              <div style={{ fontSize: '12px', color: selectedAgent.lastError ? 'var(--color-danger)' : 'var(--text-muted)' }}>
                {selectedAgent.lastError || 'None recorded'}
              </div>
            </div>

            <div style={{ marginTop: 'auto', display: 'flex', gap: '10px' }}>
              <button 
                className="btn btn-secondary" 
                style={{ flex: 1 }}
                onClick={() => handleTogglePause(selectedAgent)}
              >
                {selectedAgent.paused ? 'Resume Assignment' : 'Pause Assignment'}
              </button>
              <button 
                className="btn btn-primary" 
                style={{ flex: 1 }}
                onClick={() => handleTestAgent(selectedAgent)}
              >
                Run Capability Check
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
