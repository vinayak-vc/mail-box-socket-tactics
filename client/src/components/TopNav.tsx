import React, { useState, useEffect } from 'react';
import { Radio, Clock, Globe, Mail, Send, AlertCircle, CheckCircle, Key, FolderKanban, Plus } from 'lucide-react';
import { Modal } from './Modal';
import { SystemSnapshot, ProjectSummary } from '../types';
import { client, promptNewAuthToken } from '../api';

interface TopNavProps {
  snapshot: SystemSnapshot | null;
  wsConnected: boolean;
  onRefresh: () => void;
  /** Currently selected project id */
  activeProjectId?: string;
  /** Called when the operator picks another project */
  onProjectChange?: (projectId: string) => void;
  /** Opens the "New project" dialog */
  onNewProject?: () => void;
}

export const TopNav: React.FC<TopNavProps> = ({ snapshot, wsConnected, onRefresh, activeProjectId, onProjectChange, onNewProject }) => {
  const isBrokerUp = snapshot?.broker.status === 'UP';

  // Project list survives the brief null snapshot during a project switch
  const [knownProjects, setKnownProjects] = useState<ProjectSummary[]>([]);
  useEffect(() => {
    if (snapshot?.projects && snapshot.projects.length > 0) setKnownProjects(snapshot.projects);
  }, [snapshot]);
  useEffect(() => {
    // Initial load (snapshot may 404 if a remembered project was removed)
    client.fetchProjects().then(r => setKnownProjects(r.projects)).catch(() => {});
  }, []);
  const realProjects = knownProjects.filter(p => !p.placeholder);
  const activeProject = realProjects.find(p => p.id === activeProjectId);

  const [modalOpen, setModalOpen] = useState(false);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [urgency, setUrgency] = useState('DECISION_NEEDED');
  const [taskReference, setTaskReference] = useState('');
  const [sending, setSending] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // The draft belongs to one project: never carry it over to another
  useEffect(() => {
    setSubject(''); setMessage(''); setTaskReference(''); setUrgency('DECISION_NEEDED');
    setStatusMessage(null); setModalOpen(false);
  }, [activeProjectId]);

  // Re-render every 5s so the "stale" marker appears even if no snapshot arrives
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const updatedMs = snapshot?.timestamp ? new Date(snapshot.timestamp).getTime() : NaN;
  const isStale = Number.isFinite(updatedMs) && now - updatedMs > 30000;
  const formatLastUpdate = (iso?: string) => {
    if (!iso || !Number.isFinite(updatedMs)) return 'no data yet';
    return new Date(iso).toLocaleTimeString();
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subject.trim() || !message.trim()) {
      setStatusMessage({ type: 'error', text: 'Subject and message are required.' });
      return;
    }

    setSending(true);
    setStatusMessage(null);

    try {
      const res = await client.notifyOwner({
        subject: subject.trim(),
        message: message.trim(),
        urgency,
        taskReference: taskReference.trim() || undefined,
        senderAgent: 'Control Center Operator'
      });

      if (res.result?.status === 'sent') {
        setStatusMessage({ type: 'success', text: `Email delivered to owner! (ID: ${res.result.messageId || 'sent'})` });
        setTimeout(() => {
          setSubject('');
          setMessage('');
          setTaskReference('');
          setModalOpen(false);
          setStatusMessage(null);
        }, 2200);
      } else {
        setStatusMessage({ type: 'error', text: res.result?.reason || 'Failed to send email.' });
      }
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.message || 'Notification error.' });
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <header className="top-nav">
        <div className="top-left">
          <div className={`status-pill ${isBrokerUp ? 'status-up' : 'status-stopped'}`}>
            <span className="status-dot"></span>
            <span>{isBrokerUp ? 'BROKER ONLINE' : 'BROKER OFFLINE'}</span>
          </div>

          <div className={`status-pill ${wsConnected ? 'status-online' : 'status-offline'}`}>
            <Radio size={14} />
            <span>{wsConnected ? 'LIVE' : 'RECONNECTING'}</span>
          </div>

          {knownProjects.length > 0 && realProjects.length === 0 && onNewProject && (
            <button className="btn btn-primary btn-sm" onClick={onNewProject}>New project</button>
          )}

          {realProjects.length > 0 && (
            <>
              <label
                className="project-picker"
                title={activeProject ? `${activeProject.mailboxPath || ''}${activeProject.exists ? '' : ' (mailbox missing)'}` : 'Project'}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <FolderKanban size={14} aria-hidden="true" />
                <span className="sr-only">Project</span>
                <select
                  className="select-filter"
                  aria-label="Project"
                  value={activeProjectId || ''}
                  onChange={(e) => onProjectChange && onProjectChange(e.target.value)}
                >
                  {realProjects.map(p => (
                    <option key={p.id} value={p.id}>
                      {p.name}{p.exists ? '' : ' (missing)'}{p.taskCounts && p.taskCounts.pending > 0 ? ` · ${p.taskCounts.pending} pending` : ''}
                    </option>
                  ))}
                </select>
              </label>
              {onNewProject && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onNewProject} title="Create a new project" aria-label="New project">
                  <Plus size={13} /><span>New project</span>
                </button>
              )}
            </>
          )}

          {snapshot?.zrok?.status === 'CONNECTED' && (
            <div className="status-pill status-online" title="Reachable through the public tunnel (token required)">
              <Globe size={13} />
              <span>Remote on</span>
            </div>
          )}

          <div className="top-updated">
            <Clock size={13} />
            <span>Updated {formatLastUpdate(snapshot?.timestamp)}{isStale && <> <span className="stale-marker" title="No fresh data for over 30 seconds">(stale)</span></>}</span>
          </div>
        </div>

        <div className="top-right" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button
            className="btn btn-secondary btn-sm"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            onClick={() => promptNewAuthToken()}
            title="Update stored MAILBOX_AUTH_TOKEN"
            aria-label="Update token"
          >
            <Key size={13} color="var(--color-warning)" />
            <span>Update Token</span>
          </button>

          <button
            className="btn btn-secondary btn-sm"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            onClick={() => { setModalOpen(true); setStatusMessage(null); }}
            title="Send transactional email notification to Owner via Brevo"
            aria-label="Notify owner"
          >
            <Mail size={13} color="var(--accent-primary)" />
            <span>Notify Owner</span>
          </button>
        </div>
      </header>

      {activeProject && !activeProject.placeholder && activeProject.exists === false && (
        <div className="alert-banner" role="alert">
          <span>
            The mailbox file for <strong>{activeProject.name}</strong> was not found at <code style={{ overflowWrap: 'anywhere' }}>{activeProject.mailboxPath || '(no path set)'}</code>. Agents cannot read or write messages until it exists.
            {' '}If the file moved, the path can be fixed in <code>config/local.json</code>.
          </span>
          {onNewProject && <button className="btn btn-secondary btn-sm" onClick={onNewProject}>Create a new project instead</button>}
        </div>
      )}

      {/* Notify Owner Modal Dialog */}
      {modalOpen && (
        <Modal
          title={<><Mail size={16} color="var(--accent-primary)" /><span>Notify Human Owner{activeProject ? ` · ${activeProject.name}` : ''}</span></>}
          onClose={() => setModalOpen(false)}
          maxWidth="540px"
          dismissOnBackdrop={!(subject.trim() || message.trim() || taskReference.trim())}
        >
          <form onSubmit={handleSend}>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
                Dispatches a transactional email directly via the Brevo API
              </p>
              {statusMessage && (
                <div role={statusMessage.type === 'error' ? 'alert' : 'status'} style={{
                  padding: '10px 14px',
                  borderRadius: '6px',
                  fontSize: '12.5px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  background: statusMessage.type === 'success' ? 'var(--color-success-bg)' : 'var(--color-danger-bg)',
                  color: statusMessage.type === 'success' ? 'var(--color-success)' : 'var(--color-danger)',
                  border: `1px solid ${statusMessage.type === 'success' ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`
                }}>
                  {statusMessage.type === 'success' ? <CheckCircle size={15} /> : <AlertCircle size={15} />}
                  <span>{statusMessage.text}</span>
                </div>
              )}

              <div>
                <label htmlFor="no-urgency" style={labelStyle}>Urgency Level</label>
                <select id="no-urgency" value={urgency} onChange={(e) => setUrgency(e.target.value)} className="select-filter" style={fieldStyle}>
                  <option value="DECISION_NEEDED">Decision Needed (Amber)</option>
                  <option value="URGENT_BLOCKER">Urgent Blocker (Red Alert)</option>
                  <option value="MILESTONE_REACHED">Milestone Reached (Green)</option>
                  <option value="REVIEW_REQUESTED">Review Requested (Indigo)</option>
                  <option value="GENERAL_UPDATE">General Update (Slate)</option>
                </select>
              </div>

              <div>
                <label htmlFor="no-subject" style={labelStyle}>Subject</label>
                <input id="no-subject" type="text" placeholder="e.g. Decision Needed: Boss Arena Lighting Optimization" value={subject}
                  onChange={(e) => setSubject(e.target.value)} className="search-input" style={fieldStyle} />
              </div>

              <div>
                <label htmlFor="no-ref" style={labelStyle}>Task Reference (Optional)</label>
                <input id="no-ref" type="text" placeholder="e.g. X-280 or DECISION-2026-10-31" value={taskReference}
                  onChange={(e) => setTaskReference(e.target.value)} className="search-input" style={fieldStyle} />
              </div>

              <div>
                <label htmlFor="no-message" style={labelStyle}>Message Content</label>
                <textarea id="no-message" rows={4} placeholder="Describe the blocker, decision alternatives, or summary for the human owner..."
                  value={message} onChange={(e) => setMessage(e.target.value)}
                  style={{ ...fieldStyle, padding: '10px 12px', fontFamily: 'inherit', fontSize: '13px', resize: 'vertical' }} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setModalOpen(false)} disabled={sending}>Cancel</button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={sending} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Send size={13} />
                <span>{sending ? 'Sending...' : 'Send Notification'}</span>
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
};

const labelStyle: React.CSSProperties = { display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' };
const fieldStyle: React.CSSProperties = { width: '100%', padding: '8px 12px', borderRadius: '6px', background: 'var(--bg-input)', border: '1px solid var(--border-subtle)', color: '#fff' };
