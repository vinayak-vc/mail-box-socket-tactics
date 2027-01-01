import React, { useEffect, useState } from 'react';
import { client, getProject } from '../api';
import { useTheme } from '../theme/ThemeContext';

export interface NeedsYouItem {
  kind: 'owner_message' | 'decision_needed' | 'blocked_message' | 'blocked_card' | 'stalled_message' | 'loop_suspected' | 'mailbox_edited' | 'app_unanswered'
    | 'done_no_evidence' | 'pr_waiting_merge' | 'pr_merged_not_done' | 'join_request';
  audience?: 'owner' | 'between_agents';
  id: string;
  sender: string;
  timestamp: string | null;
  preview: string;
  replyTo: string;
  // owner items that are not messages (loop pauses, mailbox edits, unanswered app requests)
  summary?: string;
  agentA?: string;
  agentB?: string;
  heldCount?: number;
  ids?: string[];
  app?: string;
  count?: number;
  // card items about code progress (done_no_evidence, pr_waiting_merge, pr_merged_not_done)
  title?: string;
  cardId?: string;
  prUrl?: string;
  // join_request: another computer asked to join this one (approved in AI Agents)
  requestId?: string;
  computer?: string;
  agents?: string[];
  code?: string;
}

const ACTION_KINDS = new Set(['loop_suspected', 'mailbox_edited', 'app_unanswered']);
// Items about a board card's code (branch, pull request, evidence): shown in their own group, with no reply box
const CODE_KINDS = new Set(['done_no_evidence', 'pr_waiting_merge', 'pr_merged_not_done']);
// Computers asking to join: shown in their own small group, answered in AI Agents
const JOIN_KINDS = new Set(['join_request']);
const CODE_TITLES: Record<string, string> = {
  done_no_evidence: 'Card done without evidence',
  pr_waiting_merge: 'Pull request waiting for your merge',
  pr_merged_not_done: 'Pull request merged, card not done yet',
};

interface NeedsYouViewProps {
  projectId: string;
  /** Changes whenever the broker's Needs You count changes: reloads the open list (it used to go stale until a manual refresh) */
  refreshKey?: number;
  onRefresh?: () => void;
  /** Opens the card on the board (App switches to the Board tab) */
  onOpenCard?: (cardId: string) => void;
  /** Opens the AI Agents tab (where join requests are approved) */
  onOpenAgents?: () => void;
}

export const NeedsYouView: React.FC<NeedsYouViewProps> = ({ projectId, refreshKey, onRefresh, onOpenCard, onOpenAgents }) => {
  const { t } = useTheme();
  const [items, setItems] = useState<NeedsYouItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const load = async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const data = await client.fetchNeedsYou();
      setItems(data.items || []);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [projectId]);

  // The sidebar count moved: reload quietly (no spinner flash, drafts and typed replies stay)
  const firstKey = React.useRef(true);
  useEffect(() => {
    if (firstKey.current) { firstKey.current = false; return; }
    load(true);
  }, [refreshKey]);

  // New branch / pull request facts can change which card items show without changing the count: reload quietly then too
  useEffect(() => {
    const off = client.subscribe((eventType) => { if (eventType === 'GIT_SIGNALS_UPDATED') load(true); });
    return () => { off(); };
  }, []);

  const [acting, setActing] = useState<Record<string, boolean>>({});
  const actionKey = (item: NeedsYouItem) => `${item.kind}-${item.app || item.ids?.join(',') || `${item.agentA}-${item.agentB}`}`;
  const handleAction = async (item: NeedsYouItem) => {
    const key = actionKey(item);
    setActing(a => ({ ...a, [key]: true }));
    try {
      if (item.kind === 'loop_suspected') await client.resumeLoop(item.agentA || '', item.agentB || '');
      if (item.kind === 'mailbox_edited') await client.acceptIntegrity();
      await load();
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setError(err.message || 'Action failed');
    } finally {
      setActing(a => ({ ...a, [key]: false }));
    }
  };

  // Owner buttons on card items: "Move to Done" (merged pull request) and "Not needed" (done card without evidence)
  const codeKey = (item: NeedsYouItem) => `${item.kind}-${item.cardId || item.id}`;
  const handleCodeAction = async (item: NeedsYouItem, action: 'done' | 'not_needed') => {
    if (!item.cardId) return;
    const key = codeKey(item);
    const project = getProject(); // captured before the await so a project switch cannot redirect the change
    setActing(a => ({ ...a, [key]: true }));
    try {
      if (action === 'done') await client.moveBoardTask(item.cardId, 'done', 'Owner', project);
      else await client.addBoardEvidence(item.cardId, { kind: 'note', text: 'Owner: no evidence needed' }, project);
      await load(true);
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setError(err.message || 'Action failed');
    } finally {
      setActing(a => ({ ...a, [key]: false }));
    }
  };

  const handleReply = async (item: NeedsYouItem) => {
    const body = (replyText[item.id] || '').trim();
    if (!body) return;
    setSending(s => ({ ...s, [item.id]: true }));
    try {
      await client.postMailboxMessage('Owner', item.replyTo || 'All', `Re: ${item.id} ${body}`);
      setReplyText(t => ({ ...t, [item.id]: '' }));
      await load();
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setError(err.message || 'Failed to send reply');
    } finally {
      setSending(s => ({ ...s, [item.id]: false }));
    }
  };

  return (
    <div style={{ padding: '12px', maxWidth: '720px', margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
        <h2 style={{ margin: 0, fontSize: '1.2rem' }}>{t('page.needs-you', 'Needs You ({count})', { count: items.length })}</h2>
        <button className="btn btn-secondary" onClick={() => load()} disabled={loading}>
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>
      {error && <div className="alert alert-danger">{error}</div>}
      {!loading && items.length === 0 && (
        <div className="card" style={{ padding: '16px', textAlign: 'center', opacity: 0.75 }}>
          Nothing is waiting on you right now.
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {items.filter((i) => ACTION_KINDS.has(i.kind)).map((item) => (
          <div key={actionKey(item)} className="card" data-testid={`needs-you-${item.kind}`} style={{ padding: '12px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', justifyContent: 'space-between', marginBottom: '6px' }}>
              <strong>
                {item.kind === 'loop_suspected' ? 'Agents paused (loop protection)'
                  : item.kind === 'mailbox_edited' ? 'Mailbox message edited'
                  : 'App request nobody answered'}
              </strong>
              <span style={{ fontSize: '0.8rem', opacity: 0.8 }}>{item.kind.replace(/_/g, ' ')}</span>
            </div>
            <p style={{ margin: '0 0 10px 0', wordBreak: 'break-word' }}>{item.summary}</p>
            {item.kind === 'loop_suspected' && (
              <p style={{ margin: '0 0 10px 0', fontSize: '0.85rem', opacity: 0.8 }}>
                {item.heldCount || 0} message(s) are held and are delivered when you resume. A pause also ends by itself after 15 minutes without new held messages.
              </p>
            )}
            {item.kind === 'mailbox_edited' && (
              <p style={{ margin: '0 0 10px 0', fontSize: '0.85rem', opacity: 0.8 }}>
                Messages: {(item.ids || []).join(', ')}. The mailbox is meant to be append-only. Accepting makes the current text the new baseline.
              </p>
            )}
            {item.kind === 'app_unanswered' && (
              <p style={{ margin: '0 0 10px 0', fontSize: '0.85rem', opacity: 0.8 }}>
                {item.count} request(s). Start a Claude or Antigravity chat and run <code>npm run app-watch</code>, or switch the headless responder on in the Apps tab.
              </p>
            )}
            {item.kind !== 'app_unanswered' && (
              <button className="btn btn-primary" onClick={() => handleAction(item)} disabled={acting[actionKey(item)]}>
                {acting[actionKey(item)] ? 'Working...' : item.kind === 'loop_suspected' ? 'Resume' : 'Accept changes'}
              </button>
            )}
          </div>
        ))}
        {items.filter((i) => CODE_KINDS.has(i.kind)).map((item) => (
          <div key={codeKey(item)} className="card" data-testid={`needs-you-${item.kind}`} style={{ padding: '12px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', justifyContent: 'space-between', marginBottom: '6px' }}>
              <strong>{item.title || CODE_TITLES[item.kind]}</strong>
              <span style={{ fontSize: '0.8rem', opacity: 0.8 }}>{item.cardId}</span>
            </div>
            <p style={{ margin: '0 0 6px 0', wordBreak: 'break-word' }}>{item.preview}</p>
            <div style={{ fontSize: '0.85rem', opacity: 0.8, marginBottom: '10px' }}>From: {item.sender}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {item.cardId && onOpenCard && (
                <button className="btn btn-secondary" onClick={() => onOpenCard(item.cardId!)}>Open card</button>
              )}
              {/* The broker only stores https GitHub links; checked again here so no other link type is ever rendered */}
              {item.prUrl && /^https:\/\//i.test(item.prUrl) && (
                <a className="btn btn-secondary" href={item.prUrl} target="_blank" rel="noopener noreferrer">Open pull request</a>
              )}
              {item.kind === 'pr_merged_not_done' && (
                <button className="btn btn-primary" onClick={() => handleCodeAction(item, 'done')} disabled={acting[codeKey(item)]}>
                  {acting[codeKey(item)] ? 'Working...' : 'Move to Done'}
                </button>
              )}
              {item.kind === 'done_no_evidence' && (
                <button className="btn btn-secondary" onClick={() => handleCodeAction(item, 'not_needed')} disabled={acting[codeKey(item)]}>
                  {acting[codeKey(item)] ? 'Working...' : 'Not needed'}
                </button>
              )}
            </div>
          </div>
        ))}
        {items.filter((i) => JOIN_KINDS.has(i.kind)).map((item) => (
          <div key={`${item.kind}-${item.requestId || item.id}`} className="card" data-testid={`needs-you-${item.kind}`} style={{ padding: '12px' }}>
            <div style={{ marginBottom: '6px' }}><strong>A computer wants to join</strong></div>
            <p style={{ margin: '0 0 10px 0', wordBreak: 'break-word' }}>{item.summary}</p>
            {onOpenAgents && (
              <button className="btn btn-secondary" onClick={onOpenAgents}>Open AI Agents</button>
            )}
          </div>
        ))}
        {items.filter((i) => !ACTION_KINDS.has(i.kind) && !CODE_KINDS.has(i.kind) && !JOIN_KINDS.has(i.kind)).map((item) => (
          <div key={`${item.kind}-${item.id}`} className="card" style={{ padding: '12px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', justifyContent: 'space-between', marginBottom: '6px' }}>
              <strong>{item.id}</strong>
              <span style={{ fontSize: '0.8rem', opacity: 0.8 }}>
                {item.kind.replace(/_/g, ' ')}
                {item.audience ? ` · ${item.audience === 'owner' ? 'to Owner' : 'between agents'}` : ''}
              </span>
            </div>
            <div style={{ fontSize: '0.85rem', opacity: 0.8, marginBottom: '6px' }}>
              From: {item.sender} {item.timestamp ? `· ${item.timestamp}` : ''}
            </div>
            <p style={{ margin: '0 0 10px 0', wordBreak: 'break-word' }}>{item.preview}</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <input
                type="text"
                placeholder={`Reply as Owner to ${item.replyTo}...`}
                value={replyText[item.id] || ''}
                onChange={(e) => setReplyText(t => ({ ...t, [item.id]: e.target.value }))}
                style={{ width: '100%', boxSizing: 'border-box', padding: '8px' }}
              />
              <button
                className="btn btn-primary"
                onClick={() => handleReply(item)}
                disabled={sending[item.id] || !(replyText[item.id] || '').trim()}
              >
                {sending[item.id] ? 'Sending...' : 'Send Reply'}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
