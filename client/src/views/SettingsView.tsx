import React, { useState, useEffect } from 'react';
import { client } from '../api';
import { Settings, Shield, Server, FileText, Download, Copy, Check, Eye, EyeOff, FolderKanban, Plug, Users } from 'lucide-react';
import { SystemSnapshot, TeamStatus, TeamTestResult } from '../types';
import { getAuthToken } from '../api';
import { AgentSetupPanel, ProjectsCard } from '../components/ProjectDialogs';
import { SetupResult } from '../components/SetupResult';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ZrokSwitch, useZrokStartingPoll } from './AgentsView';

// ─── Settings > Team: join another computer's MailSocket ───────
const JOIN_TEXT_MAX = 16 * 1024;
const NOT_JOIN_TEXT = 'This is not a MailSocket join text. Copy the whole text from the host again.';

/** "Claude", "Claude and Codex", "Claude, Codex and Antigravity" */
const joinNames = (names: string[]) => names.length <= 1 ? (names[0] || 'your AI helpers') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The host's name from the pasted text, for messages when the server did not send one. Never shows the key. */
function hostFromText(text: string): string {
  try { return new URL(JSON.parse(text).url).host; } catch (_) { return 'the host'; }
}

/** A Join / Test connection answer in plain words. warnings: helpers that could not join (shown in orange). */
type TeamMsg = { good: boolean; lines: string[]; warnings?: string[] };

/** One plain sentence (or two) for a Join / Test connection answer */
function teamMessage(r: TeamTestResult, fallbackHost: string, serverError?: string): TeamMsg {
  const host = r.host || fallbackHost;
  const okAgents = (r.agents || []).filter(a => a.ok);
  const failedAgents = (r.agents || []).filter(a => !a.ok);
  const reopen = `Close and reopen ${joinNames(okAgents.map(a => a.agent))} on this computer so they start using the team.`;
  // Some helpers joined and some did not: say who is connected, then name each helper that failed
  // (the error text is the server's and never holds keys)
  const warnings = okAgents.length > 0
    ? failedAgents.map(a => `${a.agent} could not join: ${a.error || 'unknown problem'}`)
    : [];
  if (r.ok && okAgents.length > 0 && r.state !== 'connected' && r.state !== 'project_replaced') {
    return { good: true, lines: [`Connected to ${host} as ${okAgents.map(a => a.connectedAs || a.agent).join(', ')}.`, reopen], warnings };
  }
  const result = teamMessageFor(r, host, okAgents, reopen, serverError);
  return result.good && warnings.length ? { ...result, warnings } : result;
}

function teamMessageFor(r: TeamTestResult, host: string, okAgents: TeamTestResult['agents'], reopen: string, serverError?: string): TeamMsg {
  switch (r.state) {
    case 'connected':
      return { good: true, lines: [`Connected to ${host} as ${okAgents.map(a => a.connectedAs || a.agent).join(', ')}.`, reopen] };
    case 'project_replaced':
      return { good: true, lines: [`Joined, but the host has replaced or removed ${(r.replaced || []).join(', ') || 'some projects'}. Ask the host owner for a new join text so this computer sees the right projects.`, reopen] };
    case 'unreachable':
      return { good: false, lines: [`Can't reach the host computer (${host}). Check that it is switched on, MailSocket is running there, and both computers are on the same Tailscale network (or the host's remote access is on).`] };
    case 'key_refused':
      return { good: false, lines: ["The host did not accept this computer's key. Ask the person who runs the host to click New key for this computer, then paste the new join text here."] };
    case 'host_too_old':
      return { good: false, lines: ['The host runs an older MailSocket. Update MailSocket on the host, then try again.'] };
    default:
      // 'error': the server's words, or the first helper's problem
      return { good: false, lines: [serverError || (r.agents || []).find(a => a.error)?.error || 'Something went wrong while connecting to the host.'] };
  }
}

/** Settings > Team card. hostAddress comes from GET /api/agent-keys (undefined while loading).
 *  onHostAddressSaved: called with the saved address (null = cleared) after Change > Save. */
const TeamCard: React.FC<{ hostAddress: string | null | undefined; onHostAddressSaved: (addr: string | null) => void; zrokUrl?: string | null }> = ({ hostAddress, onHostAddressSaved, zrokUrl = null }) => {
  const [team, setTeam] = useState<TeamStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<TeamMsg | null>(null);
  // A computer that already joined can still paste a new join text (another helper, or a different host)
  const [formOpen, setFormOpen] = useState(false);
  // "Address other computers use" > Change (null = not editing)
  const [addrEdit, setAddrEdit] = useState<string | null>(null);
  const [addrBusy, setAddrBusy] = useState(false);
  const [addrError, setAddrError] = useState<string | null>(null);

  const saveAddress = async () => {
    if (addrEdit === null || addrBusy) return;
    setAddrBusy(true);
    setAddrError(null);
    try {
      const res = await client.setHostAddress(addrEdit.trim()); // "" clears it
      onHostAddressSaved(res.hostAddress || null);
      setAddrEdit(null);
    } catch (err: any) {
      // The server's own words, shown plainly
      setAddrError(err?.message || 'Could not save the address.');
    } finally {
      setAddrBusy(false);
    }
  };
  const [confirm, setConfirm] = useState<{ newHost: string; error: string } | null>(null);
  const [askLeave, setAskLeave] = useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const load = React.useCallback(async () => {
    try {
      setTeam(await client.getTeam());
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err?.message || 'Could not read the team settings.');
    }
  }, []);

  useEffect(() => {
    load();
    // Joining or leaving (here or in another window) sends TEAM_CHANGED
    const off = client.subscribe((eventType) => { if (eventType === 'TEAM_CHANGED') load(); });
    return () => { off(); };
  }, [load]);

  // Join, or re-join with replace=true after the user confirmed leaving the old team
  const join = async (replace = false) => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    setConfirm(null);
    try {
      const res = await client.joinTeam(text.trim(), replace);
      setMessage(teamMessage(res, hostFromText(text)));
      setText(''); // the text holds this computer's key: do not keep it on screen
      setFormOpen(false);
      load();
    } catch (err: any) {
      const data = err?.data || {};
      if (err?.status === 409 && data.needsConfirm) setConfirm({ newHost: data.newHost || hostFromText(text), error: data.error || err.message });
      else if (data.state) setMessage(teamMessage({ ok: data.ok, state: data.state, host: data.host || null, agents: data.agents || [], replaced: data.replaced || [] }, hostFromText(text), data.error));
      else setMessage({ good: false, lines: [err?.message || 'Could not join the team.'] });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(teamMessage(await client.testTeam(), team?.host || 'the host'));
    } catch (err: any) {
      setMessage({ good: false, lines: [err?.message || 'Could not test the connection.'] });
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setAskLeave(false);
    // Only deletes a local file (no network), so no "Connecting..." line here
    try {
      await client.leaveTeam();
      setMessage(null);
      load();
    } catch (err: any) {
      setMessage({ good: false, lines: [err?.message || 'Could not leave the team.'] });
    }
  };

  // Open file: read a downloaded remote.json into the box (same 16 KB limit as the server)
  const openFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // picking the same file again still fires onChange
    if (!file) return;
    if (file.size > JOIN_TEXT_MAX) { setMessage({ good: false, lines: [NOT_JOIN_TEXT] }); return; }
    const reader = new FileReader();
    reader.onload = () => { setText(String(reader.result || '')); setMessage(null); setConfirm(null); };
    reader.onerror = () => setMessage({ good: false, lines: [NOT_JOIN_TEXT] });
    reader.readAsText(file);
  };

  const joined = !!team?.joined;
  const damaged = !!team?.fileProblem;
  const showJoinForm = !joined || damaged || formOpen;

  return (
    <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
      <div className="metric-title">
        <span>Team</span>
        <Users size={16} color="var(--accent-primary)" />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px', fontSize: '13px' }}>
        {loadError && <div role="alert" style={{ color: 'var(--color-danger)' }}>{loadError}</div>}

        {damaged && (
          <div role="alert" style={{ color: 'var(--color-warning)' }}>
            The team settings on this computer are damaged, so your AI helpers are using this computer's own board. Paste the join text again, or click Leave team.
          </div>
        )}

        {team && joined && !damaged && !message && (
          <div>Part of {team.host}'s team ({joinNames(team.agents)}).</div>
        )}

        {team && !joined && !damaged && (
          <>
            <div>Other computers can join this MailSocket. Go to AI Agents &gt; Add a computer to create a join text.</div>
            {hostAddress !== undefined && addrEdit === null && (
              <div style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span>This computer's address (the other computer connects here): <span className="mono-cell">{hostAddress || 'not set yet'}</span></span>
                {zrokUrl && zrokUrl === hostAddress ? (
                  <span>(from remote access)</span>
                ) : (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setAddrEdit(hostAddress || ''); setAddrError(null); }}>Change</button>
                )}
              </div>
            )}
            {addrEdit !== null && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label className="form-label" htmlFor="team-host-address" style={{ margin: 0 }}>This computer's address (the other computer connects here)</label>
                <input id="team-host-address" className="form-input" type="url" value={addrEdit} maxLength={300} autoFocus
                  placeholder="https://this-computer.your-tailnet.ts.net"
                  onChange={(e) => setAddrEdit(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') saveAddress(); if (e.key === 'Escape') setAddrEdit(null); }} />
                <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Leave it empty and click Save to clear it. Home Wi-Fi addresses like 192.168.x.x do not work.</span>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={saveAddress} disabled={addrBusy}>{addrBusy ? 'Saving...' : 'Save'}</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setAddrEdit(null); setAddrError(null); }} disabled={addrBusy}>Cancel</button>
                </div>
              </div>
            )}
            {addrError && <div role="alert" style={{ color: 'var(--color-danger)' }}>{addrError}</div>}
          </>
        )}

        {team && showJoinForm && (
          <div style={{ marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <strong>Join a team</strong>
            {!joined && (
              <span>First set up the AI helpers on this computer (Connect agents below), then paste the join text from the host.</span>
            )}
            <span style={{ color: 'var(--text-muted)' }}>Paste the join text you got from the host computer.</span>
            <textarea className="form-input" aria-label="Join text" rows={4} value={text} spellCheck={false} autoComplete="off"
              maxLength={JOIN_TEXT_MAX} onChange={(e) => { setText(e.target.value); setConfirm(null); }}
              style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '11px', resize: 'vertical' }} />
            <input ref={fileRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={openFile} />
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()} disabled={busy}>Open file</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => join(false)} disabled={busy || !text.trim()}>Join</button>
              {formOpen && joined && !damaged && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setFormOpen(false); setText(''); setConfirm(null); }} disabled={busy}>Cancel</button>
              )}
            </div>
          </div>
        )}

        {busy && <div role="status">Connecting to the host...</div>}

        {confirm && (
          <div role="alert" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ color: 'var(--color-warning)' }}>{confirm.error}</span>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => join(true)} disabled={busy}>Join {confirm.newHost} instead</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirm(null)} disabled={busy}>Cancel</button>
            </div>
          </div>
        )}

        {message && (
          <div role={message.good ? 'status' : 'alert'} style={{ color: message.good ? 'var(--color-success)' : 'var(--color-danger)' }}>
            {message.lines.map((l, i) => <div key={i}>{l}</div>)}
            {(message.warnings || []).map((w, i) => <div key={`w${i}`} style={{ color: 'var(--color-warning)' }}>{w}</div>)}
          </div>
        )}

        {(joined || damaged) && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {joined && !damaged && <button type="button" className="btn btn-secondary btn-sm" onClick={test} disabled={busy}>Test connection</button>}
            {joined && !damaged && !formOpen && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setFormOpen(true); setMessage(null); }} disabled={busy}>Paste a new join text</button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAskLeave(true)} disabled={busy}>Leave team</button>
          </div>
        )}

        {team && !joined && (
          <div className="setup-note" style={{ margin: 0 }}>AI helpers not set up on this computer yet? Use Connect agents below.</div>
        )}
      </div>

      {askLeave && (
        <ConfirmDialog
          title="Leave team"
          message={`Leave ${team?.host ? `${team.host}'s` : 'the'} team? Your AI helpers on this computer will go back to this computer's own board after you reopen them. The host owner can remove this computer's key under AI Agents.`}
          confirmLabel="Leave team"
          danger
          onConfirm={leave}
          onCancel={() => setAskLeave(false)}
        />
      )}
    </div>
  );
};

interface SettingsViewProps {
  snapshot: SystemSnapshot | null;
  onNewProject?: () => void;
  onRefresh?: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({ snapshot, onNewProject, onRefresh }) => {
  const [showToken, setShowToken] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);

  const copyText = async (text: string, done: (v: boolean) => void) => {
    try {
      await navigator.clipboard.writeText(text);
      done(true);
      setTimeout(() => done(false), 2000);
    } catch (_) { /* clipboard blocked: text stays selectable on screen */ }
  };

  const copySnapshot = () => {
    if (!snapshot) return;
    navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const [autoSetupBusy, setAutoSetupBusy] = useState(false);
  const [autoSetupResult, setAutoSetupResult] = useState<any | null>(null);
  const [autoSetupError, setAutoSetupError] = useState<string | null>(null);
  const [doctorReport, setDoctorReport] = useState<any | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);

  const runHealthChecks = async () => {
    setDoctorBusy(true);
    setDoctorError(null);
    try {
      const res = await client.fetchDoctor();
      setDoctorReport(res);
    } catch (err: any) {
      setDoctorError(err?.message || 'The health check could not be run.');
    } finally {
      setDoctorBusy(false);
    }
  };

  React.useEffect(() => {
    runHealthChecks();
  }, []);

  const handleAutoSetup = async () => {
    setAutoSetupBusy(true);
    setAutoSetupError(null);
    try {
      const res = await client.setupAgentsAuto();
      setAutoSetupResult(res);
      onRefresh && onRefresh();
    } catch (err: any) {
      setAutoSetupError(err.message || 'Setup failed');
    } finally {
      setAutoSetupBusy(false);
    }
  };

  // ── Code folder for the selected project (owner only) ──
  // GET /api/projects does not send local paths, so the box starts empty unless the owner just saved one.
  const [codeDir, setCodeDir] = useState('');
  const [codeDirBusy, setCodeDirBusy] = useState(false);
  const [codeDirNote, setCodeDirNote] = useState<string | null>(null);
  const [codeDirError, setCodeDirError] = useState<string | null>(null);
  const [notOwner, setNotOwner] = useState(false);
  // "Address other computers use" for the Team card (undefined = not loaded)
  const [hostAddress, setHostAddress] = useState<string | null | undefined>(undefined);
  React.useEffect(() => {
    // Only the owner can set the folder: the computer-keys list answers 403 for anyone else, so hide the box then
    client.listAgentKeys()
      .then((res) => setHostAddress(res.hostAddress))
      .catch((err: any) => { if (err?.status === 403) setNotOwner(true); });
  }, []);

  // clear=true removes the folder (asked first); Save never sends an empty folder, so it cannot clear one by accident
  const saveCodeDir = async (projectId: string, clear = false) => {
    if (clear && !window.confirm('Stop showing branches and pull requests for this project? The code folder itself is not changed.')) return;
    setCodeDirBusy(true);
    setCodeDirError(null);
    setCodeDirNote(null);
    try {
      const saved = await client.setProjectWorkingDir(projectId, clear ? '' : codeDir.trim());
      setCodeDir(saved?.workingDir || '');
      setCodeDirNote(!saved?.workingDir ? 'Code folder cleared.'
        : snapshot?.git === null ? "Saved. Code checks are turned off in MailSocket's settings, so branches are not shown."
        : 'Saved. Branches show up after the next check (within a few minutes).');
      onRefresh && onRefresh();
    } catch (err: any) {
      setCodeDirError(err?.message || 'Could not save the code folder.');
    } finally {
      setCodeDirBusy(false);
    }
  };

  // Remote access (zrok): refresh every 3 s while it starts so the address shows up without a reload
  const zrokStatus = snapshot?.zrok?.status || 'DISABLED';
  useZrokStartingPoll(zrokStatus, onRefresh);
  // Once remote access is on, the Team card shows its address (GET /api/agent-keys answers with the zrok address)
  const zrokUrl = zrokStatus === 'CONNECTED' ? snapshot?.zrok?.publicUrl || null : null;
  // also when it goes off again, so the old tunnel address is not shown any more
  React.useEffect(() => {
    if (notOwner) return;
    client.listAgentKeys().then((res) => setHostAddress(res.hostAddress)).catch(() => { /* keep what is shown */ });
  }, [zrokUrl, notOwner]);

  // Hooks above must run on every render (snapshot is null right after a project switch): guard only here
  if (!snapshot) return null;

  return (
    <div className="content-view">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            <Settings size={20} />
            <span>System Settings & Operational Topology</span>
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
            Broker network endpoints, filesystem paths, security parameters, and diagnostics.
          </p>
        </div>
        <button className="btn btn-secondary btn-sm" onClick={copySnapshot}>
          {copied ? <Check size={12} color="var(--color-success)" /> : <Copy size={12} />}
          <span>{copied ? 'Copied' : 'Copy System Snapshot'}</span>
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '20px', maxWidth: '900px' }}>
        {/* Projects */}
        <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
          <div className="metric-title">
            <span>Projects</span>
            <FolderKanban size={16} color="var(--accent-primary)" />
          </div>
          <ProjectsCard
            projects={snapshot.projects || []}
            onNewProject={() => onNewProject && onNewProject()}
            onChanged={() => onRefresh && onRefresh()}
          />
          {!notOwner && snapshot.project?.id && !(snapshot.projects || []).find(p => p.id === snapshot.project?.id)?.placeholder && (
            <div style={{ marginTop: '14px', display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '13px' }}>
              <label htmlFor="code-folder" className="form-label" style={{ margin: 0 }}>
                Code folder (optional) for {snapshot.project.name}
              </label>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <input
                  id="code-folder"
                  type="text"
                  className="form-input"
                  value={codeDir}
                  onChange={(e) => setCodeDir(e.target.value)}
                  placeholder="Folder with the project's code (a Git project)"
                  style={{ flex: '1 1 260px', minWidth: 0 }}
                />
                <button className="btn btn-primary btn-sm" onClick={() => saveCodeDir(snapshot.project!.id)} disabled={codeDirBusy || !codeDir.trim()}>
                  {codeDirBusy ? 'Saving...' : 'Save'}
                </button>
                {snapshot.git && snapshot.git.reason !== "Set this project's code folder to see branches and pull requests." && (
                  <button className="btn btn-secondary btn-sm" onClick={() => saveCodeDir(snapshot.project!.id, true)} disabled={codeDirBusy}>
                    Clear
                  </button>
                )}
              </div>
              {codeDirError && <span role="alert" style={{ fontSize: '12px', color: 'var(--color-danger)' }}>{codeDirError}</span>}
              {codeDirNote && <span style={{ fontSize: '12px', color: 'var(--color-success)' }}>{codeDirNote}</span>}
              {snapshot.git && (
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  {snapshot.git.ok ? `Git project found, main branch: ${snapshot.git.base}.` : snapshot.git.reason}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Team: join another computer's MailSocket (owner only, on this computer only) */}
        {!notOwner && <TeamCard hostAddress={hostAddress} onHostAddressSaved={setHostAddress} zrokUrl={zrokUrl} />}

        {/* Connect agents */}
        <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
          <div className="metric-title">
            <span>Connect agents (MCP)</span>
            <Plug size={16} color="var(--color-info)" />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', marginTop: '10px', marginBottom: '10px' }}>
            <button
              className="btn btn-primary btn-sm"
              onClick={handleAutoSetup}
              disabled={autoSetupBusy}
            >
              {autoSetupBusy ? 'Setting up...' : 'Set up automatically'}
            </button>
            {autoSetupError && (
              <span style={{ fontSize: '12px', color: 'var(--color-danger)' }}>{autoSetupError}</span>
            )}
          </div>
          <SetupResult result={autoSetupResult} />
          <AgentSetupPanel />
        </div>

        {/* Health (Doctor) */}
        <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
          <div className="metric-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>Health</span>
            <button className="btn btn-secondary btn-sm" onClick={runHealthChecks} disabled={doctorBusy}>
              {doctorBusy ? 'Checking...' : 'Re-run'}
            </button>
          </div>
          {doctorError && (
            <div role="alert" style={{ marginTop: '10px', fontSize: '12px', color: 'var(--color-danger)', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span>Health check failed: {doctorError}</span>
              <button className="btn btn-secondary btn-sm" onClick={runHealthChecks} disabled={doctorBusy}>Retry</button>
            </div>
          )}
          {doctorReport && Array.isArray(doctorReport.checks) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '10px', fontSize: '12px' }}>
              {doctorReport.checks.map((c: any, idx: number) => (
                <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '8px', padding: '6px 8px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-secondary)' }}>
                  <span>
                    <strong style={{ color: c.status === 'fail' ? 'var(--color-danger)' : c.status === 'warn' ? 'var(--color-warning)' : 'var(--color-success)' }}>
                      [{String(c.status || 'pass').toUpperCase()}]
                    </strong>{' '}
                    {c.id && <code style={{ fontSize: '11px', opacity: 0.75, marginRight: '6px' }}>{c.id}</code>}
                    {c.message || c.name}
                  </span>
                  {c.fix && <span style={{ color: 'var(--text-muted)' }}>{c.fix}</span>}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Network & Endpoints */}
        <div className="metric-card">
          <div className="metric-title">
            <span>Broker Network Endpoints</span>
            <Server size={16} color="var(--accent-primary)" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px', fontSize: '13px' }}>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>WebSocket URL: </span>
              <strong className="mono-cell">ws://{snapshot.broker.host}:{snapshot.broker.port}</strong>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>HTTP API URL: </span>
              <strong className="mono-cell">http://{snapshot.broker.host}:{snapshot.broker.httpPort}</strong>
            </div>
            {(snapshot.broker.preferredPort !== undefined && snapshot.broker.preferredPort !== snapshot.broker.port) ||
             (snapshot.broker.preferredHttpPort !== undefined && snapshot.broker.preferredHttpPort !== snapshot.broker.httpPort) ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
                The preferred ports ({snapshot.broker.preferredPort} / {snapshot.broker.preferredHttpPort}) were busy, so a free port was chosen automatically. Agents and scripts find the real ports on their own.
              </div>
            ) : null}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent-primary)' }}>Advanced</summary>
              <div style={{ marginTop: '8px' }}>
                <span style={{ color: 'var(--text-muted)' }}>Heartbeat interval (default): </span>
                <strong>15,000 ms</strong>
              </div>
              <div style={{ marginTop: '6px' }}>
                <span style={{ color: 'var(--text-muted)' }}>Client timeout (default): </span>
                <strong>35,000 ms</strong>
              </div>
            </details>
          </div>
        </div>

        {/* Security & Auth */}
        <div className="metric-card">
          <div className="metric-title">
            <span>Security & Authentication</span>
            <Shield size={16} color="var(--color-success)" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px', fontSize: '13px' }}>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Binding: </span>
              <strong>{snapshot.broker.host || '127.0.0.1'}</strong>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Bearer Auth Token: </span>
              <span className="mono-cell" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                {showToken ? getAuthToken() : '••••••••••••••••••••••••'}
                <button
                  type="button"
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
                  onClick={() => setShowToken(!showToken)}
                  aria-label={showToken ? 'Hide token' : 'Show token'}
                  aria-pressed={showToken}
                >
                  {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => copyText(getAuthToken() || '', setTokenCopied)}
                  disabled={!getAuthToken()}
                  aria-label="Copy token"
                >
                  {tokenCopied ? <Check size={12} color="var(--color-success)" /> : <Copy size={12} />}
                  <span>{tokenCopied ? 'Copied' : 'Copy'}</span>
                </button>
              </span>
            </div>
          </div>
        </div>

        {/* Remote access (zrok): lets other computers reach this one */}
        <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
          <div className="metric-title">
            <span>Remote access (zrok)</span>
            <span className={`status-pill ${zrokStatus === 'CONNECTED' ? 'status-online' : (zrokStatus === 'STARTING' ? 'status-working' : 'status-stopped')} btn-sm`}>
              {zrokStatus === 'CONNECTED' ? 'On' : zrokStatus === 'STARTING' ? 'Starting...' : zrokStatus === 'ERROR' ? 'Could not start' : 'Off'}
            </span>
          </div>
          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '10px' }}>
            Turn this on so your AI helpers on other computers can reach this computer over the internet.
          </div>
          {!notOwner && (
            <div style={{ marginTop: '10px' }}>
              <ZrokSwitch zrok={snapshot.zrok} onRefresh={() => onRefresh && onRefresh()} allowTurnOff />
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '15px', marginTop: '12px', fontSize: '13px' }}>
            <div>
              <div style={{ color: 'var(--text-muted)', marginBottom: '4px' }}>This computer's address:</div>
              {zrokStatus === 'CONNECTED' && snapshot.zrok?.publicUrl ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <a 
                    href={snapshot.zrok.publicUrl} 
                    target="_blank" 
                    rel="noreferrer" 
                    className="mono-cell" 
                    style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}
                  >
                    {snapshot.zrok.publicUrl}
                  </a>
                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      if (snapshot.zrok?.publicUrl) copyText(snapshot.zrok.publicUrl, setUrlCopied);
                    }}
                  >
                    {urlCopied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              ) : (
                <span className="text-muted">{zrokStatus === 'STARTING' ? 'Starting remote access...' : 'Not on'}</span>
              )}
            </div>
            <div>
              <div style={{ color: 'var(--text-muted)', marginBottom: '4px' }}>zrok sign-in:</div>
              {/* Never shows the token itself */}
              <span>{snapshot.zrok?.signedIn ? 'Signed in on this computer' : (snapshot.zrok?.tokenConfigured ? 'Token saved' : 'Not signed in yet')}</span>
            </div>
            <div>
              <div style={{ color: 'var(--text-muted)', marginBottom: '4px' }}>Forwards to:</div>
              <span className="mono-cell">{snapshot.zrok?.target || `http://127.0.0.1:${snapshot.broker.httpPort}`}</span>
            </div>
          </div>
        </div>

        {/* Mailbox Storage */}
        <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
          <div className="metric-title">
            <span>Authoritative Mailbox & Locking</span>
            <FileText size={16} color="var(--color-info)" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px', fontSize: '13px' }}>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Authoritative Path: </span>
              <strong className="mono-cell">{snapshot.mailbox.path || 'Documentation/TEAM_MAILBOX.md'}</strong>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Header Format: </span>
              <strong className="mono-cell">{snapshot.mailbox.headerFormat || 'broker'}</strong>
            </div>
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent-primary)' }}>Advanced</summary>
              {snapshot.mailbox.mutexName && (
                <div style={{ marginTop: '8px' }}>
                  <span style={{ color: 'var(--text-muted)' }}>Lock name: </span>
                  <strong className="mono-cell">{snapshot.mailbox.mutexName}</strong>
                </div>
              )}
              <div style={{ marginTop: '6px' }}>
                <span style={{ color: 'var(--text-muted)' }}>State store: </span>
                <strong className="mono-cell">per project (atomic replace)</strong>
              </div>
              <div style={{ marginTop: '6px' }}>
                <span style={{ color: 'var(--text-muted)' }}>Agent registry path: </span>
                <strong className="mono-cell">data/agent_registry.json</strong>
              </div>
            </details>
          </div>
        </div>
      </div>
    </div>
  );
};
