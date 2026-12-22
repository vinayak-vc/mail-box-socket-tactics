import React, { useEffect, useState } from 'react';
import { Check, Copy, FolderPlus, FolderOpen, Plug, Trash2, Plus } from 'lucide-react';
import { client } from '../api';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { AgentSetupResponse, CreateProjectResponse, ProjectSummary, ProjectInspection } from '../types';

/** Small "copy to clipboard" button that confirms for two seconds */
export const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label = 'Copy' }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (_) {
      /* clipboard blocked (e.g. plain http on another host): the text is selectable on screen */
    }
  };
  return (
    <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>
      {copied ? <Check size={12} color="var(--color-success)" /> : <Copy size={12} />}
      <span>{copied ? 'Copied' : label}</span>
    </button>
  );
};

/**
 * Where each agent keeps its MCP config and how to add MailSocket to it.
 * Read-only on purpose: files are changed by `npm run setup:agents` on the machine itself,
 * never through the network API.
 */
export const AgentSetupPanel: React.FC = () => {
  const [info, setInfo] = useState<AgentSetupResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    client.fetchAgentSetup().then(setInfo).catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <div className="setup-note">Could not read agent setup: {error}</div>;
  if (!info) return <div className="setup-note">Looking for agent config files...</div>;

  const applyCommand = `${info.setupCommand} -- --apply`;
  const allInstalled = info.agents.every(a => a.files.some(f => f.installed));

  return (
    <div className="setup-panel">
      <p className="setup-note" style={{ marginTop: 0 }}>
        {allInstalled
          ? 'The MailSocket MCP server is set up for every agent found on this machine. New projects need no further setup.'
          : 'One command adds the MailSocket MCP server to each agent app on this machine. It covers every project, now and later.'}
      </p>

      <div className="setup-command">
        <code>{info.setupCommand}</code>
        <CopyButton text={info.setupCommand} label="Copy preview command" />
      </div>
      <div className="setup-command">
        <code>{applyCommand}</code>
        <CopyButton text={applyCommand} label="Copy apply command" />
      </div>
      <p className="setup-note">Run it in <code>{info.projectRoot}</code>. The first form only shows what would change; <code>--apply</code> writes it (a backup copy is made first). Then restart the agent apps.</p>

      {info.agents.map((a) => (
        <details key={a.key} className="setup-agent">
          <summary>
            <strong>{a.label}</strong>
            <span className={a.files.some(f => f.installed) ? 'setup-ok' : 'setup-todo'}>
              {a.files.some(f => f.installed) ? 'set up' : a.files.some(f => f.exists) ? 'not set up yet' : 'config file not found'}
            </span>
          </summary>
          {a.files.filter(f => f.exists).length === 0 && (
            <p className="setup-note">No config file found. Start {a.label} once, or add the snippet below to its MCP settings by hand.</p>
          )}
          {a.files.filter(f => f.exists).map(f => (
            <div key={f.path} className="setup-file">
              <code>{f.path}</code>
              <span className={f.installed ? 'setup-ok' : f.invalid ? 'setup-bad' : 'setup-todo'}>
                {f.installed ? 'MailSocket entry present' : f.invalid ? 'could not be read' : 'no MailSocket entry'}
              </span>
              <CopyButton text={f.path} label="Copy path" />
            </div>
          ))}
          <div className="form-label" style={{ marginTop: '10px' }}>Manual snippet ({a.format.toUpperCase()})</div>
          <pre className="setup-snippet">{a.snippet}</pre>
          <CopyButton text={a.snippet} label="Copy snippet" />
        </details>
      ))}

      <details className="setup-agent">
        <summary><strong>Claude Code (CLI)</strong><span className="setup-todo">command</span></summary>
        <pre className="setup-snippet">{info.claudeCodeCommand}</pre>
        <CopyButton text={info.claudeCodeCommand} label="Copy command" />
      </details>
    </div>
  );
};

/** Docs folder taken from where the scanner actually found progress files / the mailbox (works with any separator or folder name) */
function findDocsDir(found: ProjectInspection): string {
  const candidates = [...(found.progress?.files || []), found.mailbox?.path || ''];
  for (const f of candidates) {
    const m = /^(.*?[\\/](?:documentation|docs))[\\/]/i.exec(f);
    if (m) return m[1];
  }
  return '';
}

function friendlyInspectError(msg?: string): string {
  const m = msg || '';
  if (/ENOENT|not found|no such|does not exist|404/i.test(m)) return 'That folder was not found on the machine running MailSocket. Check the path and try again.';
  if (/EACCES|EPERM|permission|denied|unreadable|not readable/i.test(m)) return 'That folder cannot be read (permission denied). Pick a folder this computer can open.';
  return m || 'Could not inspect that folder.';
}

interface NewProjectModalProps {
  onClose: () => void;
  /** Called as soon as the project exists, so the dashboard can switch to it */
  onCreated: (project: ProjectSummary) => void;
  /** True when no project exists yet: wording changes slightly */
  firstRun?: boolean;
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({ onClose, onCreated, firstRun }) => {
  const [name, setName] = useState('');
  const [headerFormat, setHeaderFormat] = useState<'tel' | 'broker'>('tel');
  const [welcome, setWelcome] = useState(true);
  const [mailboxPath, setMailboxPath] = useState('');
  const [docsDir, setDocsDir] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [statePath, setStatePath] = useState('');
  const [boardPath, setBoardPath] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [inspection, setInspection] = useState<ProjectInspection | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CreateProjectResponse | null>(null);

  // Anything typed that would be lost by an accidental backdrop click
  const dirty = !result && !!(name.trim() || folderPath.trim() || mailboxPath.trim() || docsDir.trim() || workingDir.trim() || statePath.trim() || boardPath.trim());

  // Close first, then switch project, so the dialog never sits open over the project change
  const closeDialog = () => {
    onClose();
    if (result) onCreated(result.project);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inspection && !inspection.mailbox) {
      setError('No mailbox file was found in that folder, so it cannot be resumed. Clear the scan or pick another folder.');
      return;
    }
    if (!name.trim()) {
      setError('Give the project a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await client.createProject({
        name: name.trim(),
        headerFormat,
        mailboxPath: mailboxPath.trim() || undefined,
        docsDir: docsDir.trim() || undefined,
        workingDir: workingDir.trim() || undefined,
        statePath: statePath.trim() || undefined,
        boardPath: boardPath.trim() || undefined,
        welcome: inspection ? false : welcome
      });
      // The dashboard switches to the new project only once this dialog is closed (see closeDialog)
      setResult(res);
    } catch (err: any) {
      setError(err.message || 'Could not create the project.');
    } finally {
      setBusy(false);
    }
  };

  const inspect = async (folder: string) => {
    setFolderPath(folder); setScanBusy(true); setError(null);
    try {
      const found = await client.inspectProjectFolder(folder);
      setInspection(found);
      setName(found.suggestedName);
      setHeaderFormat(found.headerFormat as 'tel' | 'broker');
      setMailboxPath(found.mailbox?.path || ''); setDocsDir(findDocsDir(found));
      setWorkingDir(found.folder); setStatePath(found.progress.statePath || ''); setBoardPath(found.board?.path || '');
    } catch (err: any) { setInspection(null); setError(friendlyInspectError(err?.message)); }
    finally { setScanBusy(false); }
  };

  return (
    <Modal
      title={<><FolderPlus size={18} /><span>{result ? 'Project ready' : firstRun ? 'Create your first project' : 'New project'}</span></>}
      onClose={closeDialog}
      maxWidth="640px"
      dismissOnBackdrop={!dirty}
    >
        {!result ? (
          <form onSubmit={submit}>
            <div className="modal-body">
              {error && (
                <div style={{ padding: '10px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', borderRadius: '6px', fontSize: '12px', marginBottom: '14px' }}>
                  {error}
                </div>
              )}
              <div className="form-group">
                <label className="form-label" htmlFor="np-name">Project name</label>
                <input id="np-name" className="form-input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Media Tambola" maxLength={80} />
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  MailSocket creates the mailbox and everything else. No files to edit, no restart.
                </span>
              </div>

              <div className="form-group" style={{ marginTop: '14px' }}>
                <label className="form-label" htmlFor="np-folder">Resume an existing project</label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <input id="np-folder" className="form-input" value={folderPath} onChange={(e) => { setFolderPath(e.target.value); setInspection(null); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (folderPath.trim() && !scanBusy) inspect(folderPath.trim()); } }} placeholder="Paste the copied project folder path" />
                  {window.mailSocket?.selectProjectFolder && <button type="button" className="btn btn-secondary" onClick={async () => { const p = await window.mailSocket?.selectProjectFolder?.(); if (p) inspect(p); }}><FolderOpen size={14} /> Browse</button>}
                  <button type="button" className="btn btn-secondary" disabled={scanBusy || !folderPath.trim()} onClick={() => inspect(folderPath.trim())}><FolderOpen size={14} /> {scanBusy ? 'Scanning...' : 'Scan'}</button>
                </div>
                {inspection && <div className="setup-note" style={{ marginTop: '8px' }}>
                  {inspection.mailbox ? `Mailbox found (${inspection.mailbox.messageCount ?? 'existing'} messages)` : 'No mailbox found'}; {inspection.board ? `kanban board found${inspection.board.taskCount == null ? '' : ` (${inspection.board.taskCount} tasks)`}` : 'no board found'}; {inspection.progress.files.length ? `${inspection.progress.files.length} progress file(s)` : 'no progress files'}. Existing files will be linked in place and never overwritten.
                </div>}
                {inspection && !inspection.mailbox && <div className="setup-note" role="alert" style={{ color: 'var(--color-warning)' }}>
                  Resuming needs a mailbox file, and none was found in this folder. Pick a different folder, or clear the folder field and create a new project instead.
                </div>}
              </div>

              <div className="form-group" style={{ marginTop: '14px' }}>
                <label className="form-label" htmlFor="np-format">Message format</label>
                <select id="np-format" className="form-select" value={headerFormat} onChange={(e) => setHeaderFormat(e.target.value as 'tel' | 'broker')}>
                  <option value="tel">Compact (recommended): ## [MSG-001] C -&gt; A | date | STATUS</option>
                  <option value="broker">Classic: ### [C-1] Claude -&gt; Codex, date</option>
                </select>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--text-secondary)', margin: '14px 0 4px', cursor: 'pointer' }}>
                <input type="checkbox" checked={welcome} onChange={(e) => setWelcome(e.target.checked)} />
                Post a welcome message that tells the agents how to join this project
              </label>

              <details style={{ marginTop: '12px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent-primary)' }}>Advanced: use existing folders</summary>
                <p className="setup-note">By default the mailbox lives inside MailSocket. Fill these only to use a folder from your own project. Paths are on the machine that runs MailSocket.</p>
                <div className="form-group">
                  <label className="form-label" htmlFor="np-mailbox">Mailbox file (.md, folder must exist)</label>
                  <input id="np-mailbox" className="form-input" value={mailboxPath} onChange={(e) => setMailboxPath(e.target.value)} placeholder="D:\work\my-project\docs\MAILBOX.md" />
                </div>
                <div className="form-group" style={{ marginTop: '10px' }}>
                  <label className="form-label" htmlFor="np-docs">Docs folder (optional, feeds the Progress view)</label>
                  <input id="np-docs" className="form-input" value={docsDir} onChange={(e) => setDocsDir(e.target.value)} placeholder="D:\work\my-project\docs" />
                </div>
                <div className="form-group" style={{ marginTop: '10px' }}>
                  <label className="form-label" htmlFor="np-state">Existing mailbox state file (optional)</label>
                  <input id="np-state" className="form-input" value={statePath} onChange={(e) => setStatePath(e.target.value)} placeholder="...\\data\\projects\\id\\mailbox_state.json" />
                </div>
                <div className="form-group" style={{ marginTop: '10px' }}>
                  <label className="form-label" htmlFor="np-board">Existing kanban board file (optional)</label>
                  <input id="np-board" className="form-input" value={boardPath} onChange={(e) => setBoardPath(e.target.value)} placeholder="...\\data\\projects\\id\\board.json" />
                </div>
                <div className="form-group" style={{ marginTop: '10px' }}>
                  <label className="form-label" htmlFor="np-work">Project folder (optional)</label>
                  <input id="np-work" className="form-input" value={workingDir} onChange={(e) => setWorkingDir(e.target.value)} placeholder="D:\work\my-project" />
                </div>
              </details>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={closeDialog}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={busy || (!!inspection && !inspection.mailbox)}>
                <Plus size={14} />
                <span>{busy ? 'Working...' : inspection ? 'Resume existing project' : 'Create project'}</span>
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="modal-body">
              <p style={{ fontSize: '13px', color: 'var(--text-secondary)', margin: '0 0 10px' }}>
                <strong style={{ color: 'var(--text-primary)' }}>{result.project.name}</strong> is live and will be selected when you press Done. Mailbox:{' '}
                <code style={{ overflowWrap: 'anywhere' }}>{result.project.mailboxPath}</code>
              </p>
              <p className="setup-note" style={{ marginTop: 0 }}>
                {result.welcomePosted
                  ? 'A welcome message was posted for the agents: any agent that checks this project\'s mailbox will see how to join.'
                  : `No welcome message was posted${result.welcomeError ? ` (${result.welcomeError})` : ''}. Paste the text below into each agent chat instead.`}
              </p>

              <div className="form-label">Tell your agents (paste into each agent chat)</div>
              <textarea className="form-textarea" readOnly rows={9} value={result.brief} onFocus={(e) => e.currentTarget.select()} />
              <div style={{ margin: '8px 0 16px' }}><CopyButton text={result.brief} label="Copy for agents" /></div>

              <div className="form-label" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}><Plug size={13} /> Agents need the MailSocket MCP server once per machine</div>
              <AgentSetupPanel />
            </div>
            <div className="modal-footer">
              <button className="btn btn-primary" onClick={closeDialog}>Done</button>
            </div>
          </>
        )}
    </Modal>
  );
};

/** Settings card: every project with remove, plus "New project" */
export const ProjectsCard: React.FC<{ projects: ProjectSummary[]; onNewProject: () => void; onChanged: () => void }> = ({ projects, onNewProject, onChanged }) => {
  const [error, setError] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<ProjectSummary | null>(null);
  const real = projects.filter(p => !p.placeholder);

  const remove = async (p: ProjectSummary) => {
    setPendingRemove(null);
    try {
      await client.deleteProject(p.id);
      setError(null);
      onChanged();
    } catch (err: any) {
      setError(err.message);
    }
  };

  return (
    <>
      {error && <div className="setup-note" style={{ color: 'var(--color-danger)' }}>{error}</div>}
      {real.length === 0 && <div className="setup-note">No projects yet.</div>}
      {real.map(p => (
        <div key={p.id} className="setup-file" style={{ justifyContent: 'space-between' }}>
          <div style={{ minWidth: 0 }}>
            <strong style={{ color: 'var(--text-primary)' }}>{p.name}</strong>{' '}
            {p.importedAt && (
              <span className="status-pill status-idle" style={{ fontSize: '10px', marginRight: '4px' }} title="This project was copied in from somewhere else">copy</span>
            )}
            <span style={{ color: 'var(--text-muted)', fontSize: '11px' }}>({p.id}, {p.headerFormat}{p.isDefault ? ', default' : ''}{p.uuid ? `, ${p.uuid}` : ''})</span>
            <div><code style={{ overflowWrap: 'anywhere' }}>{p.mailboxPath}{p.exists ? '' : ' (missing)'}</code></div>
          </div>
          <button className="btn btn-secondary btn-sm" onClick={() => setPendingRemove(p)} title="Stop watching this project (files are kept)" aria-label={`Remove ${p.name}`}>
            <Trash2 size={12} />
          </button>
        </div>
      ))}
      {pendingRemove && (
        <ConfirmDialog
          title={`Remove "${pendingRemove.name}"?`}
          message={<>Its mailbox, board and task files are kept on disk; it just stops being watched. You can add it again later.</>}
          confirmLabel="Remove project"
          danger
          onConfirm={() => remove(pendingRemove)}
          onCancel={() => setPendingRemove(null)}
        />
      )}
      <div style={{ marginTop: '10px' }}>
        <button className="btn btn-primary btn-sm" onClick={onNewProject}><Plus size={12} /><span>New project</span></button>
      </div>
    </>
  );
};
