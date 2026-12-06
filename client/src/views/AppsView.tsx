import React, { useCallback, useEffect, useState } from 'react';
import { client } from '../api';

interface AppRow {
  name: string;
  createdAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
  source: string;
  online: boolean;
  headless: { enabled?: boolean };
  stats: { queued: number; picked: number; answered: number; failed: number; expired: number; lastAnsweredAt: number | null };
}

interface LogRow {
  requestId: string;
  app: string;
  type: string;
  state: string;
  createdAt: number;
  pickedBy: string | null;
  error: { code: string; message: string } | null;
  payloadPreview?: string;
  answerPreview?: string;
}

const STATE_COLOR: Record<string, string> = {
  answered: 'var(--color-success, #22c55e)',
  queued: 'var(--accent-amber, #f59e0b)',
  picked: 'var(--accent-primary, #6366f1)',
  failed: 'var(--color-error, #ef4444)',
  expired: 'var(--color-error, #ef4444)'
};

function ago(ms: number | null): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const AppsView: React.FC = () => {
  const [apps, setApps] = useState<AppRow[]>([]);
  const [log, setLog] = useState<LogRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  // A token is shown once, right after create/rotate. It lives only in this state (never in storage).
  const [shownToken, setShownToken] = useState<{ app: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [search, setSearch] = useState('');
  const [appFilter, setAppFilter] = useState('all');

  const load = useCallback(async () => {
    try {
      const [a, l] = await Promise.all([client.fetchApps(), client.fetchAppRequestLog()]);
      setApps(a.apps || []);
      setLog(l.requests || []);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load apps (this needs the owner token from the computer that runs MailSocket)');
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); await load(); } catch (err: any) { setError(err.message || 'Action failed'); } finally { setBusy(false); }
  };

  const create = () => run(async () => {
    const made = await client.createApp(newName.trim());
    setShownToken({ app: made.app, token: made.token });
    setCopied(false);
    setNewName('');
  });

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(true); } catch (_) { setCopied(false); }
  };

  const term = search.trim().toLowerCase();
  const shownLog = log.filter(r => (appFilter === 'all' || r.app === appFilter) &&
    (!term || r.requestId.toLowerCase().includes(term) || (r.payloadPreview || '').toLowerCase().includes(term)));

  return (
    <div className="content-view" style={{ maxWidth: '900px', margin: '0 auto' }}>
      <div className="section-header">
        <h2 className="section-title">Apps</h2>
        <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
          Applications that ask an AI a question over the socket. They get their own token, can only chat (no board, no mailbox), and are answered by a Claude or Antigravity chat that runs <code>npm run app-watch</code>.
        </p>
      </div>

      {error && <div className="alert alert-danger" role="alert" style={{ marginBottom: '12px' }}>{error}</div>}

      {shownToken && (
        <div className="card" data-testid="app-token-banner" style={{ padding: '12px', marginBottom: '12px', border: '1px solid var(--accent-amber, #f59e0b)' }}>
          <strong>Token for “{shownToken.app}”: copy it now</strong>
          <p style={{ margin: '6px 0', fontSize: '0.85rem' }}>It is shown once and is not stored anywhere: only a salted hash is kept. If you lose it, rotate the app to get a new one.</p>
          <code data-testid="app-token-value" style={{ display: 'block', wordBreak: 'break-all', padding: '8px', background: 'var(--bg-secondary)', borderRadius: '6px' }}>{shownToken.token}</code>
          <div style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
            <button className="btn btn-primary" onClick={() => copy(shownToken.token)}>{copied ? 'Copied' : 'Copy token'}</button>
            <button className="btn btn-secondary" onClick={() => setShownToken(null)}>I saved it, hide</button>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: '12px', marginBottom: '12px' }}>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="text"
            data-testid="app-name-input"
            aria-label="New app name"
            placeholder="new app name, e.g. twinarchitect"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && newName.trim() && !busy) create(); }}
            style={{ flex: '1 1 200px', minWidth: 0, padding: '8px' }}
          />
          <button className="btn btn-primary" onClick={create} disabled={busy || !newName.trim()}>Create app</button>
        </div>
        <p style={{ margin: '8px 0 0', fontSize: '0.8rem', opacity: 0.8 }}>
          To answer requests, run in a Claude Code session (Monitor tool): <code>npm run app-watch -- --agent Claude</code>
        </p>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '16px' }}>
        {apps.length === 0 && !error && (
          <div className="card" style={{ padding: '16px', textAlign: 'center', opacity: 0.75 }}>No apps yet. Create one above.</div>
        )}
        {apps.map((a) => (
          <div key={a.name} className="card" data-testid={`app-card-${a.name}`} style={{ padding: '12px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong style={{ wordBreak: 'break-all' }}>{a.name}</strong>
              <span style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <span data-testid={`app-status-${a.name}`} style={{ fontSize: '0.8rem', color: a.revokedAt ? 'var(--color-error, #ef4444)' : a.online ? 'var(--color-success, #22c55e)' : 'var(--text-muted)' }}>
                  {a.revokedAt ? 'revoked' : a.online ? 'online' : 'offline'}
                </span>
                {a.headless && a.headless.enabled && (
                  <span title="The broker answers by itself with a short claude -p run when no chat picks the request up" style={{ fontSize: '0.8rem', padding: '0 6px', borderRadius: '8px', background: 'var(--accent-amber, #f59e0b)', color: '#111' }}>headless responder ON</span>
                )}
              </span>
            </div>
            <div style={{ fontSize: '0.8rem', opacity: 0.85, margin: '6px 0' }}>
              queued {a.stats.queued} · picked {a.stats.picked} · answered {a.stats.answered} · failed {a.stats.failed} · expired {a.stats.expired} · last answer {ago(a.stats.lastAnsweredAt)}
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <button className="btn btn-secondary btn-sm" disabled={busy || a.source !== 'file'} title={a.source !== 'file' ? 'Defined in config or environment: change its token there' : 'New token, the old one stops working at once'}
                onClick={() => { if (confirm(`Rotate the token of “${a.name}”? The app disconnects and needs the new token.`)) run(async () => { const r = await client.rotateApp(a.name); setShownToken({ app: r.app, token: r.token }); setCopied(false); }); }}>
                Rotate token
              </button>
              <button className="btn btn-secondary btn-sm" disabled={busy || Boolean(a.revokedAt)}
                onClick={() => { if (confirm(`Revoke “${a.name}”? It is disconnected and cannot reconnect until you rotate its token.`)) run(async () => { await client.revokeApp(a.name); }); }}>
                Revoke
              </button>
              <button className="btn btn-secondary btn-sm" disabled={busy}
                onClick={() => {
                  const turnOn = !(a.headless && a.headless.enabled);
                  const ask = turnOn
                    ? `Switch the headless responder ON for “${a.name}”?\n\nWhen no chat session picks up a request, the broker runs a short \`claude -p\` with YOUR logged-in Claude Code (no tools, no files). It uses your Claude usage and is meant for your own apps only.`
                    : `Switch the headless responder OFF for “${a.name}”?`;
                  if (confirm(ask)) run(async () => { await client.setAppHeadless(a.name, turnOn); });
                }}>
                {a.headless && a.headless.enabled ? 'Headless OFF' : 'Headless ON'}
              </button>
              <button className="btn btn-secondary btn-sm" disabled={busy || a.source !== 'file'}
                onClick={() => { if (confirm(`Delete “${a.name}”? Its token stops working for good.`)) run(async () => { await client.deleteApp(a.name); }); }}>
                Delete
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="card" style={{ padding: '12px' }}>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' }}>
          <strong style={{ flex: '1 1 120px' }}>Request log ({shownLog.length})</strong>
          <input type="search" data-testid="app-log-search" aria-label="Search requests by id or text" placeholder="Search requestId or text" value={search}
            onChange={(e) => setSearch(e.target.value)} style={{ flex: '1 1 160px', minWidth: 0, padding: '6px' }} />
          <select aria-label="Filter by app" value={appFilter} onChange={(e) => setAppFilter(e.target.value)} style={{ padding: '6px' }}>
            <option value="all">All apps</option>
            {apps.map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
          </select>
        </div>
        {shownLog.length === 0 && <div style={{ opacity: 0.7, fontSize: '0.85rem' }}>No requests yet.</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {shownLog.map((r) => (
            <div key={`${r.app}-${r.requestId}`} data-testid="app-log-row" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '6px', fontSize: '0.85rem' }}>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                <span style={{ wordBreak: 'break-all' }}><strong>{r.requestId}</strong> · {r.app} · {r.type}</span>
                <span style={{ color: STATE_COLOR[r.state] || 'inherit' }}>{r.state}{r.error ? ` (${r.error.code})` : ''}</span>
              </div>
              <div style={{ opacity: 0.8, wordBreak: 'break-word' }}>{ago(r.createdAt)}{r.pickedBy ? ` · ${r.pickedBy}` : ''} · {r.payloadPreview}</div>
              {r.answerPreview && <div style={{ opacity: 0.8, wordBreak: 'break-word' }}>→ {r.answerPreview}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
