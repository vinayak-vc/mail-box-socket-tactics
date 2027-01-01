import React, { useState, useEffect, useCallback, useRef } from 'react';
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
import { client, promptNewAuthToken, getProject, setProject, onProjectChange, onProjectFallback } from './api';
import { NewProjectModal } from './components/ProjectDialogs';
import { Modal } from './components/Modal';
import { ChatView } from './views/ChatView';
import { ThemeProvider } from './theme/ThemeContext';
import { HouseFirstRun } from './components/HouseDialog';

export const App: React.FC = () => {
  const getInitialTab = (): NavTab => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get('tab') as NavTab;
      const validTabs: NavTab[] = ['progress', 'needs-you', 'overview', 'agents', 'tasks', 'board', 'mailbox', 'logs', 'timeline', 'ai-usage', 'apps', 'add-agent', 'chat', 'settings'];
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
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);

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

  // Every snapshot request gets a number; only the newest one, for the project still selected, may be applied. Without this a
  // slow response for project A that lands after the switch to B would show A's board under B (and B's next click would act on A's ids).
  const snapshotSeq = useRef(0);

  const handleProjectChange = useCallback((projectId: string) => {
    snapshotSeq.current++; // drop responses still in flight for the previous project
    setSnapshot(null); // never show one project's data under another project's name
    setFocusCardId(null);
    setFocusMessageId(null);
    setProject(projectId);
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const seq = ++snapshotSeq.current;
    const requestedProject = getProject();
    try {
      const data = await client.fetchSnapshot();
      // fetchSnapshot may itself fall back to the default project (404): then getProject() changed on purpose
      if (seq !== snapshotSeq.current) return;
      if (requestedProject && getProject() && getProject() !== requestedProject) return;
      setSnapshot(data);
      setError(null);
    } catch (err: any) {
      if (seq !== snapshotSeq.current) return;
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

    // The remembered project was removed: the client already fell back to the default one, tell the user
    const offFallback = onProjectFallback((removedId) => {
      setProjectState(getProject());
      setFallbackNotice(`The project "${removedId}" no longer exists, so the default project is shown instead.`);
    });

    return () => {
      unsubscribe();
      offProject();
      offFallback();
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
        return <NeedsYouView projectId={snapshot?.project?.id || 'default'} refreshKey={snapshot?.needsYouCount} onRefresh={refreshSnapshot} onOpenCard={(cardId) => { setFocusCardId(cardId); setActiveTab('board'); }} onOpenAgents={() => setActiveTab('agents')} />;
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
      case 'chat':
        return <ChatView />;
      case 'add-agent':
        return <AddAgentWizard onAgentAdded={refreshSnapshot} />;
      case 'settings':
        return <SettingsView snapshot={snapshot} onNewProject={() => setShowNewProject(true)} onRefresh={refreshSnapshot} />;
      default:
        return <ProgressView />;
    }
  };

  return (
    <ThemeProvider profile={snapshot ? snapshot.profile : undefined}>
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
        {fallbackNotice && (
          <div role="status" className="alert-banner">
            <span>{fallbackNotice}</span>
            <button className="btn btn-secondary btn-sm" onClick={() => setFallbackNotice(null)}>Dismiss</button>
          </div>
        )}
        {/* Join mode: this computer's AI helpers work on another computer's board. Not dismissible on purpose. */}
        {snapshot?.team?.joined && (
          <div role="status" className="alert-banner">
            <span>
              This computer is part of {snapshot.team.host || 'another computer'}'s team. Your AI helpers work on the host's board.
              The board and messages shown here are only this computer's own.
            </span>
            <button className="btn btn-secondary btn-sm" onClick={() => setActiveTab('settings')}>Team settings</button>
          </div>
        )}
        {error && snapshot && (
          <div role="alert" style={{ padding: '8px 24px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', fontSize: '13px' }}>
            Broker not reachable: the data below may be out of date. Retrying automatically. ({error})
          </div>
        )}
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
        <Modal
          title="Set up agents automatically?"
          maxWidth="460px"
          onClose={() => { localStorage.setItem(setupPrompt.dismissKey, '1'); setSetupPrompt(null); setSetupError(null); }}
        >
          <div className="modal-body">
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: 0 }}>
              Unconfigured AI coding apps detected: {(setupPrompt.unconfigured || []).map((u: any) => u.label).join(', ')}.
            </p>
            {setupError && (
              <div role="alert" style={{ padding: '10px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', borderRadius: '6px', fontSize: '12px', marginBottom: '12px' }}>
                Setup failed: {setupError}
              </div>
            )}
            <SetupResult result={setupApplyResult} />
          </div>
          <div className="modal-footer">
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => {
                localStorage.setItem(setupPrompt.dismissKey, '1');
                setSetupPrompt(null);
                setSetupError(null);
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
                  setSetupError(null);
                  try {
                    const res = await client.setupAgentsAuto();
                    setSetupApplyResult(res);
                    refreshSnapshot();
                  } catch (err: any) {
                    setSetupError(err?.message || 'Could not set up the agents. You can run the setup command from Settings instead.');
                  } finally {
                    setSetupApplying(false);
                  }
                }}
              >
                {setupError ? 'Try again' : setupApplying ? 'Setting up...' : 'Set up now'}
              </button>
            )}
          </div>
        </Modal>
      )}
      {/* First run: "Which house are you in?" (owner only; waits for the other first-run dialogs) */}
      <HouseFirstRun blocked={showNewProject || !!setupPrompt} onSaved={refreshSnapshot} />
    </div>
    </ThemeProvider>
  );
};

export default App;
