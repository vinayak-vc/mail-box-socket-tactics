import React from 'react';

interface State { error: Error | null }

/**
 * Last line of defence: a render error in any view used to blank the whole window with no way out.
 * Shows what happened and a Reload button instead.
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[Dashboard] render error', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" style={{ padding: '48px 24px', maxWidth: '640px', margin: '0 auto', color: 'var(--text-primary, #e5e7eb)' }}>
        <h2 style={{ marginTop: 0 }}>Something went wrong in the dashboard</h2>
        <p style={{ fontSize: '14px', color: 'var(--text-secondary, #9ca3af)' }}>
          Your data is safe; this is only a display problem. Reload to continue.
        </p>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: '12px', opacity: 0.8 }}>{String(this.state.error.message || this.state.error)}</pre>
        <button className="btn btn-primary" onClick={() => window.location.reload()}>Reload dashboard</button>
      </div>
    );
  }
}
