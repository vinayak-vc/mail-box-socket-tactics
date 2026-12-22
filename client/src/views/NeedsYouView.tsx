import React, { useEffect, useState } from 'react';
import { client } from '../api';

export interface NeedsYouItem {
  kind: 'owner_message' | 'decision_needed' | 'blocked_message' | 'blocked_card' | 'stalled_message' | 'loop_suspected' | 'mailbox_edited' | 'app_unanswered';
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
}

const ACTION_KINDS = new Set(['loop_suspected', 'mailbox_edited', 'app_unanswered']);

interface NeedsYouViewProps {
  projectId: string;
  /** Changes whenever the broker's Needs You count changes: reloads the open list (it used to go stale until a manual refresh) */
  refreshKey?: number;
  onRefresh?: () => void;
}

export const NeedsYouView: React.FC<NeedsYouViewProps> = ({ projectId, refreshKey, onRefresh }) => {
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
        <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Needs You ({items.length})</h2>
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
        {items.filter((i) => !ACTION_KINDS.has(i.kind)).map((item) => (
          <div key={`${item.kind}-${item.id}`} className="card" style={{ padding: '12px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', justifyContent: 'space-between', marginBottom: '6px' }}>
              <strong>{item.id}</strong>
              <span style={{ fontSize: '0.8rem', opacity: 0.8 }}>
                {item.kind.replace('_', ' ')}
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
