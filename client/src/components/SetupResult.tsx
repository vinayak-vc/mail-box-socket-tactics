// Shows the per-app result of "Set up agents automatically" (POST /api/setup/agents/apply).
// Shared by the first-open popup (App.tsx) and Settings > Connect agents so both read the same
// API shape: { agents: [{ key, label, state, files }], claudeCode: { state, detail? }, changed, problems }.
import React from 'react';

type AgentResult = { key: string; label: string; state: string; files?: Array<{ path: string; action: string; error?: string }> };

const STATE_TEXT: Record<string, string> = {
  configured: 'configured',
  already: 'already set up',
  'needs-file': 'installed, but its config file was not found: use Settings > Connect agents and pass --file <path>',
  'not-installed': 'not installed',
  'needs-setup': 'not set up yet',
  problem: 'problem (see details)',
  command: 'configured through its command line'
};

const STATE_COLOR: Record<string, string> = {
  configured: 'var(--color-success, #22c55e)',
  already: 'var(--text-secondary)',
  problem: 'var(--color-error, #ef4444)',
  'needs-file': 'var(--accent-amber, #f59e0b)'
};

export function describeState(state: string): string {
  return STATE_TEXT[state] || state;
}

export function SetupResult({ result }: { result: any }) {
  if (!result) return null;
  const agents: AgentResult[] = Array.isArray(result.agents) ? result.agents : [];
  const claudeCode = result.claudeCode && result.claudeCode.state ? result.claudeCode : null;
  const changed = Number(result.changed || 0);
  const problems = Number(result.problems || 0);
  return (
    <div
      data-testid="setup-result"
      style={{ marginBottom: '12px', padding: '10px', borderRadius: 'var(--radius-md)', background: 'var(--bg-secondary)', fontSize: '12px' }}
    >
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '4px' }}>
        {agents.map((a) => (
          <li key={a.key} style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'baseline' }}>
            <strong>{a.label}</strong>
            <span style={{ color: STATE_COLOR[a.state] || 'var(--text-muted)' }}>{describeState(a.state)}</span>
            {(a.files || []).filter(f => f.error).map((f, i) => (
              <span key={i} style={{ color: 'var(--color-error, #ef4444)', wordBreak: 'break-word' }}>{f.error}</span>
            ))}
          </li>
        ))}
        {claudeCode && (
          <li style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'baseline' }}>
            <strong>Claude Code (CLI)</strong>
            <span style={{ color: STATE_COLOR[claudeCode.state] || 'var(--text-muted)' }}>
              {describeState(claudeCode.state)}{claudeCode.detail ? `: ${claudeCode.detail}` : ''}
            </span>
          </li>
        )}
      </ul>
      <div style={{ color: 'var(--text-muted)', marginTop: '6px' }}>
        {changed > 0
          ? `${changed} change${changed === 1 ? '' : 's'} written (existing files are backed up first). Quit and reopen these apps to activate MailSocket.`
          : 'Nothing needed changing.'}
        {problems > 0 ? ` ${problems} problem${problems === 1 ? '' : 's'}: see above.` : ''}
      </div>
    </div>
  );
}
