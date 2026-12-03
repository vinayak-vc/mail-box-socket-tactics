import React, { useEffect, useState } from 'react';
import { client } from '../api';

export interface NeedsYouItem {
  kind: 'owner_message' | 'decision_needed' | 'blocked_message' | 'blocked_card' | 'stalled_message';
  audience?: 'owner' | 'between_agents';
  id: string;
  sender: string;
  timestamp: string | null;
  preview: string;
  replyTo: string;
}

interface NeedsYouViewProps {
  projectId: string;
  onRefresh?: () => void;
}

export const NeedsYouView: React.FC<NeedsYouViewProps> = ({ projectId, onRefresh }) => {
  const [items, setItems] = useState<NeedsYouItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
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
        <button className="btn btn-secondary" onClick={load} disabled={loading}>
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
        {items.map((item) => (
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
