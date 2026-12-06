import React, { useState, useEffect, useCallback } from 'react';
import { Sidebar, NavTab } from './components/Sidebar';
import { TopNav } from './components/TopNav';
import { ProgressView } from './views/ProgressView';
import { OverviewView } from './views/OverviewView';
import { NeedsYouView } from './views/NeedsYouView';
import { AgentsView } from './views/AgentsView';
import { TaskQueueView } from './views/TaskQueueView';
import { MailboxView } from './views/MailboxView';
import { MessageLogsView } from './views/MessageLogsView';
import { ActivityTimelineView } from './views/ActivityTimelineView';
import { AiUsageView } from './views/AiUsageView';
import { SetupResult } from './components/SetupResult';
import { AppsView } from './views/AppsView';
import { AddAgentWizard } from './views/AddAgentWizard';
import { SettingsView } from './views/SettingsView';
import { KanbanBoardView } from './views/KanbanBoardView';
import { SystemSnapshot } from './types';
import { client, promptNewAuthToken, getProject, setProject, onProjectChange } from './api';
import { NewProjectModal } from './components/ProjectDialogs';

export const App: React.FC = () => {
  const getInitialTab = (): NavTab => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get('tab') as NavTab;
      const validTabs: NavTab[] = ['progress', 'needs-you', 'overview', 'agents', 'tasks', 'board', 'mailbox', 'logs', 'timeline', 'ai-usage', 'apps', 'add-agent', 'settings'];
      if (tabParam && validTabs.includes(tabParam)) return tabParam;
      const hash = window.location.hash.replace(/^#/, '') as NavTab;
      if (hash && validTabs.includes(hash)) return hash;
    }
    return 'progress';
  };

  const [activeTab, setActiveTab] = useState<NavTab>(getInitialTab);
  const [snapshot, setSnapshot] = useState<SystemSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  // Selected project ('' = broker default); persisted in localStorage by api.ts
  const [project, setProjectState] = useState<string>(getProject);
  const [showNewProject, setShowNewProject] = useState(false);
  const [focusCardId, setFocusCardId] = useState<string | null>(null);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [setupPrompt, setSetupPrompt] = useState<any | null>(null);
  const [setupApplying, setSetupApplying] = useState(false);
  const [setupApplyResult, setSetupApplyResult] = useState<any | null>(null);

  useEffect(() => {
    client.fetchSetupAgents().then((data) => {
      if (data && data.needsSetup && data.canApply && Array.isArray(data.unconfigured) && data.unconfigured.length > 0) {
        const key = `mst_setup_dismissed_${data.unconfigured.map((u: any) => u.key).sort().join(',')}`;
        if (!localStorage.getItem(key)) {
          setSetupPrompt({ ...data, dismissKey: key });
        }
      }
    }).catch(() => {});
  }, []);

  const handleProjectChange = useCallback((projectId: string) => {
    setSnapshot(null); // never show one project's data under another project's name
    setProject(projectId);
  }, []);

  const refreshSnapshot = useCallback(async () => {
    try {
      const data = await client.fetchSnapshot();
      setSnapshot(data);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to fetch snapshot');
    }
  }, []);

  useEffect(() => {
    // Initial fetch
    refreshSnapshot();

    // WS connection status tracking
    client.setConnectionCallback((connected) => {
      setWsConnected(connected);
      if (connected) {
        refreshSnapshot();
      }
    });

    // Real-time event subscriber
    const unsubscribe = client.subscribe((eventType, data) => {
      // Whenever an event occurs, refresh snapshot to maintain 100% authoritative sync
      refreshSnapshot();
    });

    // Gentle fallback refresh every 10 seconds
    const interval = setInterval(refreshSnapshot, 10000);

    // Project switch: re-fetch everything for the new project
    const offProject = onProjectChange((projectId) => {
      setProjectState(projectId);
      refreshSnapshot();
    });

    return () => {
      unsubscribe();
      offProject();
      clearInterval(interval);
    };
  }, [refreshSnapshot]);

  const activeProjectId = project || snapshot?.project?.id || snapshot?.defaultProject || '';
  // First run: only the broker's stand-in project exists
  const needsFirstProject = !!snapshot?.projects && snapshot.projects.length > 0 && snapshot.projects.every(p => p.placeholder);

  const renderActiveView = () => {
    switch (activeTab) {
      case 'progress':
        return <ProgressView />;
      case 'apps':
        return <AppsView />;
      case 'needs-you':
        return <NeedsYouView projectId={snapshot?.project?.id || 'default'} onRefresh={refreshSnapshot} />;
      case 'overview':
        return <OverviewView snapshot={snapshot} onRefresh={refreshSnapshot} />;
      case 'agents':
        return <AgentsView snapshot={snapshot} onRefresh={refreshSnapshot} />;
      case 'tasks':
        return <TaskQueueView snapshot={snapshot} onRefresh={refreshSnapshot} />;
      case 'board':
        return (
          <KanbanBoardView
            snapshot={snapshot}
            onRefresh={refreshSnapshot}
            focusCardId={focusCardId}
            onClearFocusCard={() => setFocusCardId(null)}
            onOpenMessage={(msgId) => { setFocusMessageId(msgId); setActiveTab('mailbox'); }}
          />
        );
      case 'mailbox':
        return (
          <MailboxView
            snapshot={snapshot}
            onRefresh={refreshSnapshot}
            focusMessageId={focusMessageId}
            onClearFocusMessage={() => setFocusMessageId(null)}
            onOpenCard={(cardId) => { setFocusCardId(cardId); setActiveTab('board'); }}
          />
        );
      case 'logs':
        return <MessageLogsView snapshot={snapshot} />;
      case 'timeline':
        return <ActivityTimelineView snapshot={snapshot} />;
      case 'ai-usage':
        return <AiUsageView snapshot={snapshot} onRefresh={refreshSnapshot} />;
      case 'add-agent':
        return <AddAgentWizard onAgentAdded={refreshSnapshot} />;
      case 'settings':
        return <SettingsView snapshot={snapshot} onNewProject={() => setShowNewProject(true)} onRefresh={refreshSnapshot} />;
      default:
        return <ProgressView />;
    }
  };

  return (
    <div className="app-container">
      <Sidebar activeTab={activeTab} onTabChange={setActiveTab} snapshot={snapshot} />
      <div className="main-wrapper">
        <TopNav
          snapshot={snapshot}
          wsConnected={wsConnected}
          onRefresh={refreshSnapshot}
          activeProjectId={activeProjectId}
          onProjectChange={handleProjectChange}
          onNewProject={() => setShowNewProject(true)}
        />
        {error && !snapshot && (
          <div style={{ padding: '12px 24px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', fontSize: '13px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
            <span>Connection error: {error}.</span>
            <button
              onClick={() => promptNewAuthToken()}
              className="btn btn-secondary btn-sm"
              style={{ flexShrink: 0 }}
            >
              Update Auth Token
            </button>
          </div>
        )}
        {/* key remounts views that fetch their own data (Progress, Board) on project switch */}
        <React.Fragment key={activeProjectId || 'default'}>
          {needsFirstProject && activeTab !== 'settings' ? (
            <div className="content-view">
              <div className="metric-card empty-state">
                <h2>Welcome to MailSocket</h2>
                <p>
                  A project is one team mailbox for your agents. Create your first one: MailSocket sets up the mailbox,
                  board and task tracking, and tells you how to bring the agents in. No files to edit.
                </p>
                <button className="btn btn-primary" onClick={() => setShowNewProject(true)}>Create your first project</button>
              </div>
            </div>
          ) : renderActiveView()}
        </React.Fragment>
      </div>
      {showNewProject && (
        <NewProjectModal
          firstRun={needsFirstProject}
          onClose={() => { setShowNewProject(false); refreshSnapshot(); }}
          onCreated={(p) => handleProjectChange(p.id)}
        />
      )}
      {setupPrompt && !showNewProject && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
          <div className="panel" style={{ maxWidth: '460px', width: '100%', padding: '20px' }}>
            <h3 style={{ marginTop: 0 }}>Set up agents automatically?</h3>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
              Unconfigured AI coding apps detected: {(setupPrompt.unconfigured || []).map((u: any) => u.label).join(', ')}.
            </p>
            <SetupResult result={setupApplyResult} />
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  localStorage.setItem(setupPrompt.dismissKey, '1');
                  setSetupPrompt(null);
                }}
              >
                {setupApplyResult ? 'Close' : 'Not now'}
              </button>
              {!setupApplyResult && (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={setupApplying}
                  onClick={async () => {
                    setSetupApplying(true);
                    try {
                      const res = await client.setupAgentsAuto();
                      setSetupApplyResult(res);
                      refreshSnapshot();
                    } finally {
                      setSetupApplying(false);
                    }
                  }}
                >
                  {setupApplying ? 'Setting up...' : 'Set up now'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
