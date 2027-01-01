import React, { useState, useEffect } from 'react';
import { 
  Mail, 
  Send, 
  Search, 
  Filter, 
  Copy, 
  Check, 
  User, 
  Clock, 
  FileText,
  X
} from 'lucide-react';
import { MailboxMessage, SystemSnapshot, AgentKey } from '../types';
import { client, getProject, onProjectChange } from '../api';
import { Markdown, markdownToPlainText } from '../components/Markdown';
import { useTheme } from '../theme/ThemeContext';

const VIEW_MODE_KEY = 'mst_message_view';
type ViewMode = 'rendered' | 'raw';

const loadViewMode = (): ViewMode => {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'raw' ? 'raw' : 'rendered';
  } catch (_) {
    return 'rendered';
  }
};

interface MailboxViewProps {
  snapshot: SystemSnapshot | null;
  onRefresh: () => void;
  focusMessageId?: string | null;
  onClearFocusMessage?: () => void;
  onOpenCard?: (cardId: string) => void;
}

export const MailboxView: React.FC<MailboxViewProps> = ({ snapshot, onRefresh, focusMessageId, onClearFocusMessage, onOpenCard }) => {
  const { t } = useTheme();
  const [searchTerm, setSearchTerm] = useState('');
  const [senderFilter, setSenderFilter] = useState('all');
  const [selectedMessage, setSelectedMessage] = useState<MailboxMessage | null>(null);
  const [threadMessages, setThreadMessages] = useState<MailboxMessage[] | null>(null);
  const [moveNotice, setMoveNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>(loadViewMode);
  
  // Compose modal state
  const [showCompose, setShowCompose] = useState(false);
  const [composeAs, setComposeAs] = useState('H');
  const [composeTo, setComposeTo] = useState('Claude');
  const [composeBody, setComposeBody] = useState('');
  const [isPosting, setIsPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);

  // AI helpers on other computers, offered as "To" suggestions. Owner only; anyone else gets no extra hints.
  const [computerKeys, setComputerKeys] = useState<AgentKey[]>([]);
  useEffect(() => {
    const load = () => client.listAgentKeys().then(r => setComputerKeys(r.keys)).catch(() => setComputerKeys([]));
    load();
    const off = client.subscribe((eventType) => { if (eventType === 'AGENT_KEYS_CHANGED') load(); });
    return () => { off(); };
  }, []);

  // Nothing from the previous project may stay open after a project switch
  useEffect(() => onProjectChange(() => {
    setSelectedMessage(null); setThreadMessages(null); setMoveNotice(null); setShowCompose(false);
    setComposeBody(''); setPostError(null); setSearchTerm(''); setSenderFilter('all');
  }), []);

  // Jump to a message requested from elsewhere (e.g. a linked message on a board card): open it and scroll to it
  const mailboxMessages = snapshot?.mailbox?.messages;
  useEffect(() => {
    if (!focusMessageId || !mailboxMessages) return;
    const wanted = String(focusMessageId).toUpperCase();
    const found = mailboxMessages.find(m => String(m.id).toUpperCase() === wanted);
    if (found) {
      setSearchTerm('');
      setSenderFilter('all');
      setThreadMessages(null);
      setSelectedMessage(found);
      window.setTimeout(() => {
        document.getElementById(`mailbox-msg-${found.id}`)?.scrollIntoView({ block: 'center' });
      }, 0);
    }
    // Cleared whether or not it was found, so a stale request cannot re-fire later
    onClearFocusMessage?.();
  }, [focusMessageId, mailboxMessages]);

  if (!snapshot) return null;

  const messages = snapshot.mailbox?.messages || [];

  const filteredMessages = messages.filter((m) => {
    if (senderFilter !== 'all' && (m.party || '').toUpperCase() !== senderFilter.toUpperCase()) {
      return false;
    }
    if (searchTerm) {
      const s = searchTerm.toLowerCase();
      const matchId = (m.id || '').toLowerCase().includes(s);
      const matchBody = (m.body || '').toLowerCase().includes(s);
      const matchSender = (m.sender || '').toLowerCase().includes(s);
      const matchTo = (m.recipientRaw || '').toLowerCase().includes(s);
      if (!matchId && !matchBody && !matchSender && !matchTo) return false;
    }
    return true;
  });

  const handlePost = async () => {
    if (!composeBody.trim()) {
      setPostError('Message body cannot be empty.');
      return;
    }
    setIsPosting(true);
    setPostError(null);
    try {
      const project = getProject();
      await client.postMailboxMessage(composeAs, composeTo, composeBody);
      if (getProject() !== project) return; // switched project meanwhile: do not touch the new project's UI
      setShowCompose(false);
      setComposeBody('');
      onRefresh();
    } catch (err: any) {
      setPostError(err.message || 'Failed to post message.');
    } finally {
      setIsPosting(false);
    }
  };

  const changeViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    try { localStorage.setItem(VIEW_MODE_KEY, mode); } catch (_) { /* storage unavailable: keep in memory only */ }
  };

  const copyMessage = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Extract a clean preview or subject from body
  const getSubjectPreview = (body: string) => {
    const lines = body.split('\n');
    for (const l of lines) {
      const trimmed = l.trim();
      // Agents often bold the labels: **TASK:** ...
      const plain = markdownToPlainText(trimmed);
      if (plain.startsWith('TASK:')) return plain.substring(5).trim();
      if (plain.startsWith('Subject:')) return plain.substring(8).trim();
      if (plain.startsWith('FINDINGS:')) return plain.substring(9).trim();
    }
    const firstText = lines.map(l => markdownToPlainText(l)).find(l => l.length > 0);
    return firstText?.substring(0, 80) || 'Task Notification';
  };

  return (
    <div className="content-view">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            <Mail size={20} />
            <span>{t('page.mailbox', 'Authoritative Team Mailbox')}</span>
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
            Reading directly from <code>{snapshot.mailbox.path || 'TEAM_MAILBOX.md'}</code> under mutex synchronization.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowCompose(true)}>
          <Send size={14} />
          <span>Post Message</span>
        </button>
      </div>

      {/* Filters */}
      <div className="filter-bar">
        <input 
          type="text" 
          className="search-input" 
          placeholder="Search message text, ID, or keywords..." 
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />

        <select className="select-filter" value={senderFilter} onChange={(e) => setSenderFilter(e.target.value)}>
          <option value="all">All Senders ({messages.length})</option>
          <option value="C">Claude (C)</option>
          <option value="X">Codex (X)</option>
          <option value="A">Antigravity (A)</option>
          <option value="H">Owner (H)</option>
        </select>
      </div>

      {/* Message Cards List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {filteredMessages.length === 0 ? (
          <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-card)', borderRadius: '8px' }}>
            No mailbox messages found matching the filter.
          </div>
        ) : (
          filteredMessages.slice().reverse().map((m) => {
            const preview = getSubjectPreview(m.body);
            return (
              <div 
                key={m.id} 
                id={`mailbox-msg-${m.id}`}
                className="metric-card" 
                style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}
                tabIndex={0}
                role="button"
                aria-label={`Message ${m.id}: ${m.sender} to ${m.recipientRaw}`}
                onClick={() => setSelectedMessage(m)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedMessage(m); } }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span className="status-pill status-idle btn-sm" style={{ fontWeight: 700, fontFamily: 'var(--font-mono)' }}>
                      [{m.id}]
                    </span>
                    <strong style={{ fontSize: '14px', color: '#fff' }}>{m.sender} → {m.recipientRaw}</strong>
                  </div>
                  <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    {m.timestamp}
                  </span>
                </div>

                <div style={{ fontSize: '13px', color: 'var(--accent-primary)', fontWeight: 600, marginBottom: '6px' }}>
                  {preview}
                </div>

                <div style={{ fontSize: '12px', color: 'var(--text-secondary)', maxLines: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {markdownToPlainText(m.body)}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Message Detail Modal */}
      {selectedMessage && (
        <div className="modal-backdrop" onClick={() => setSelectedMessage(null)}>
          <div className="modal-dialog" style={{ maxWidth: '700px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span className="status-pill status-idle btn-sm" style={{ fontWeight: 700, fontFamily: 'var(--font-mono)' }}>
                  [{selectedMessage.id}]
                </span>
                <h3 style={{ fontSize: '15px' }}>{selectedMessage.sender} → {selectedMessage.recipientRaw}</h3>
              </div>
              <button className="btn btn-secondary btn-sm" onClick={() => setSelectedMessage(null)}>
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '14px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                <Clock size={13} />
                <span>Timestamp: {selectedMessage.timestamp}</span>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const project = getProject();
                    try {
                      const res = await client.fetchMailboxThread(selectedMessage.id);
                      if (getProject() === project) setThreadMessages(res.messages || []);
                    } catch (err: any) {
                      setMoveNotice(`Could not load thread: ${err.message}`);
                    }
                  }}
                >
                  View thread
                </button>
              </div>

              {((selectedMessage as any).references?.cardIds || []).length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '12px' }}>
                  <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Linked cards:</span>
                  {((selectedMessage as any).references?.cardIds || []).map((cid: string) => {
                    const st = String((selectedMessage as any).status || '').toUpperCase();
                    const suggestedCol = st === 'ACCEPTED' ? 'done' : st === 'REVIEW' ? 'review' : null;
                    const boardCard = (snapshot?.board?.tasks || []).find((t: any) => String(t.id).toUpperCase() === String(cid).toUpperCase());
                    const alreadyInSuggested = boardCard && suggestedCol && boardCard.column === suggestedCol;
                    return (
                      <span key={cid} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <button
                          className="status-pill status-idle btn-sm"
                          style={{ cursor: 'pointer', border: '1px solid var(--border-subtle)' }}
                          onClick={() => {
                            setSelectedMessage(null);
                            onOpenCard?.(cid);
                          }}
                        >
                          {cid}
                        </button>
                        {suggestedCol && !alreadyInSuggested && (
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={async () => {
                              const project = getProject();
                              try {
                                await client.moveBoardTask(cid, suggestedCol, 'Dashboard', project);
                                setMoveNotice(`Moved ${cid} to ${suggestedCol}`);
                                onRefresh();
                              } catch (err: any) {
                                setMoveNotice(`Move failed: ${err.message}`);
                              }
                            }}
                          >
                            Suggest: move {cid} to {suggestedCol}
                          </button>
                        )}
                      </span>
                    );
                  })}
                  {moveNotice && <span role="status" style={{ fontSize: '12px', color: moveNotice.includes('failed') || moveNotice.startsWith('Could not') ? 'var(--color-danger)' : 'var(--color-success)' }}>{moveNotice}</span>}
                </div>
              )}

              {threadMessages && (
                <div style={{ marginBottom: '12px', padding: '10px', borderRadius: 'var(--radius-md)', background: 'var(--bg-secondary)', fontSize: '12px' }}>
                  <div style={{ fontWeight: 600, marginBottom: '6px' }}>Thread ({threadMessages.length} message(s))</div>
                  {threadMessages.map((tm) => (
                    <div key={tm.id} style={{ padding: '4px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                      <strong>[{tm.id}]</strong> {tm.sender} → {tm.recipientRaw} ({tm.timestamp})
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <div className="form-label" style={{ margin: 0 }}>Message Content</div>
                <div className="view-toggle" role="group" aria-label="Message view">
                  <button className={viewMode === 'rendered' ? 'active' : ''} onClick={() => changeViewMode('rendered')}>Rendered</button>
                  <button className={viewMode === 'raw' ? 'active' : ''} onClick={() => changeViewMode('raw')}>Raw</button>
                </div>
              </div>
              {/* The real heading is kept so tel-format messages show their "| time | STATUS" columns */}
              {(() => {
                const heading = selectedMessage.headerLine || `### [${selectedMessage.id}] ${selectedMessage.sender} -> ${selectedMessage.recipientRaw}, ${selectedMessage.timestamp}`;
                return viewMode === 'raw' ? (
                  <div className="code-preview" style={{ maxHeight: '400px' }}>
                    {`${heading}\n${selectedMessage.body}`}
                  </div>
                ) : (
                  <div className="md-panel">
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)', marginBottom: '12px', paddingBottom: '8px', borderBottom: '1px solid var(--border-subtle)', wordBreak: 'break-all' }}>
                      {heading}
                    </div>
                    <Markdown source={selectedMessage.body} />
                  </div>
                );
              })()}
            </div>

            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => copyMessage(selectedMessage.body)}>
                {copied ? <Check size={14} color="var(--color-success)" /> : <Copy size={14} />}
                <span>{copied ? 'Copied' : 'Copy Text'}</span>
              </button>
              <button className="btn btn-primary" onClick={() => setSelectedMessage(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compose Message Modal */}
      {showCompose && (
        <div className="modal-backdrop" onClick={() => setShowCompose(false)}>
          <div className="modal-dialog" style={{ maxWidth: '650px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ fontSize: '16px' }}>Post to Team Mailbox</h3>
              <button className="btn btn-secondary btn-sm" onClick={() => setShowCompose(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              {postError && (
                <div style={{ padding: '10px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', borderRadius: '6px', fontSize: '12px', marginBottom: '14px' }}>
                  {postError}
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px', marginBottom: '14px' }}>
                <div className="form-group">
                  <label className="form-label">Post As (Party)</label>
                  <select className="form-select" value={composeAs} onChange={(e) => setComposeAs(e.target.value)}>
                    <option value="H">Owner (H)</option>
                    <option value="C">Claude (C)</option>
                    <option value="X">Codex (X)</option>
                    <option value="A">Antigravity (A)</option>
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">Target Recipient</label>
                  <input 
                    type="text" 
                    className="form-input" 
                    placeholder="e.g. Claude, Codex, Antigravity, All" 
                    value={composeTo}
                    onChange={(e) => setComposeTo(e.target.value)}
                    list="compose-to-hints"
                  />
                  {/* Suggestions: the bare type reaches whichever copy is free; a computer name reaches only that one */}
                  <datalist id="compose-to-hints">
                    {['Claude', 'Codex', 'Antigravity'].map(t => (
                      <option key={t} value={t}>{computerKeys.some(k => k.agent.toLowerCase() === t.toLowerCase()) ? `Any ${t} (whichever is free)` : t}</option>
                    ))}
                    {computerKeys.map(k => <option key={k.id} value={k.id}>{k.agent} on {k.label}</option>)}
                    <option value="All">All</option>
                  </datalist>
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Message Body</label>
                <textarea 
                  className="form-textarea" 
                  rows={8}
                  placeholder={"TASK: Summary of work...\nSTATUS: IN_PROGRESS\nFINDINGS: Key details...\nNEXT ACTION: Actionable step..."}
                  value={composeBody}
                  onChange={(e) => setComposeBody(e.target.value)}
                />
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Note: Do not include the <code>### [id]</code> heading; the mutex post script appends it automatically.
                </span>
              </div>
            </div>

            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowCompose(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={handlePost} disabled={isPosting}>
                <Send size={14} />
                <span>{isPosting ? 'Posting Under Mutex...' : 'Submit Message'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
