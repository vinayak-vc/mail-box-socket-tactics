import React, { useState, useEffect, useRef } from 'react';
import {
  LayoutGrid,
  Search,
  Plus,
  MessageSquare,
  ChevronRight,
  ChevronLeft,
  X,
  Send,
  User,
  Clock,
  Tag,
  AlertCircle,
  Trash2,
  Edit3,
  GripVertical,
  SlidersHorizontal,
  Archive,
  ArchiveRestore
} from 'lucide-react';
import { SystemSnapshot, BoardTask, BoardColumn, BoardPriority, BoardComment, AgentKey, GitSignals } from '../types';
import { client, getProject, getActiveProjectId, onProjectChange } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Markdown } from '../components/Markdown';
import { useTheme } from '../theme/ThemeContext';

interface KanbanBoardViewProps {
  snapshot: SystemSnapshot | null;
  onRefresh: () => void;
}

const COLUMN_CONFIG: Record<BoardColumn, { label: string; color: string; icon: string }> = {
  'backlog':     { label: 'Backlog',     color: '#6b7280', icon: '📋' },
  'todo':        { label: 'To Do',       color: '#3b82f6', icon: '📝' },
  'in-progress': { label: 'In Progress', color: '#f59e0b', icon: '🔧' },
  'review':      { label: 'Review',      color: '#8b5cf6', icon: '🔍' },
  'done':        { label: 'Done',        color: '#10b981', icon: '✅' },
};

const PRIORITY_COLORS: Record<BoardPriority, { bg: string; text: string; label: string }> = {
  'low':      { bg: 'rgba(107,114,128,0.15)', text: '#9ca3af', label: 'Low' },
  'medium':   { bg: 'rgba(59,130,246,0.15)',  text: '#60a5fa', label: 'Medium' },
  'high':     { bg: 'rgba(245,158,11,0.15)',   text: '#fbbf24', label: 'High' },
  'critical': { bg: 'rgba(239,68,68,0.15)',    text: '#f87171', label: 'Critical' },
};

const AGENT_COLORS: Record<string, string> = {
  'Claude': '#e2a04f',
  'Codex': '#10b981',
  'Antigravity': '#3b82f6',
};

// ── Board display settings ───────────────────────────────
// Convention: a card labelled "archive" is old and can be filtered out. It stays on the board
// (nothing is deleted or moved); it is only hidden from view unless "Show archived" is on.
export const ARCHIVE_LABEL = 'archive';
const isArchived = (t: BoardTask) => (t.labels || []).some(l => l.trim().toLowerCase() === ARCHIVE_LABEL);
const BLOCKED_LABEL = 'blocked';
const isBlockedLabel = (l: string) => l.trim().toLowerCase() === BLOCKED_LABEL;
const isBlocked = (t: BoardTask) => (t.labels || []).some(isBlockedLabel);
/** "blocked" first, so it is never cut off by the 3-label limit on the card */
const orderedLabels = (labels: string[]) => [...labels].sort((a, b) => Number(isBlockedLabel(b)) - Number(isBlockedLabel(a)));
const labelStyle = (lbl: string) => isBlockedLabel(lbl)
  ? { background: 'rgba(239,68,68,0.16)', color: '#f87171', fontWeight: 600 }
  : { background: 'rgba(99,102,241,0.12)', color: '#818cf8' };

// ── Code section (branch, pull request, evidence) ────────
// Git facts come from snapshot.git (the broker checks the code folder in the background; nothing runs from here).
/** The broker may send unix seconds, milliseconds or an ISO date: turn any of them into an ISO string (or null) */
const toIso = (v: number | string | null | undefined): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const isHttps = (u?: string | null): u is string => !!u && /^https:\/\//i.test(u);
const EVIDENCE_LABELS: Record<string, string> = { test: 'Test', pr: 'PR', commit: 'Commit', note: 'Note', link: 'Link' };
const REVIEW_WORDS: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'waiting for review' };
const PR_PILLS: Record<string, { label: string; bg: string; text: string }> = {
  open:   { label: 'Open',   bg: 'rgba(16,185,129,0.15)',  text: '#34d399' },
  draft:  { label: 'Draft',  bg: 'rgba(107,114,128,0.18)', text: '#9ca3af' },
  merged: { label: 'Merged', bg: 'rgba(139,92,246,0.18)',  text: '#a78bfa' },
  closed: { label: 'Closed', bg: 'rgba(239,68,68,0.15)',   text: '#f87171' },
};

/** Same rule as the broker's "Pull request merged, card not done yet" Needs You item */
const isMergedNotDone = (task: BoardTask, git: GitSignals | null | undefined): boolean => {
  const sig = git && git.ok ? git.cards?.[task.id] : undefined;
  if (!sig || task.column === 'done') return false;
  if (isBlocked(task) || (task.column as string) === 'blocked') return false; // the owner already sees blocked cards
  return sig.pr?.state === 'merged' || (task.column === 'review' && sig.exists && !!sig.mergedWork);
};

interface CodeSectionProps {
  task: BoardTask;
  git: GitSignals | null | undefined;
  timeAgo: (iso: string) => string;
  onMoveDone: () => void;
}

const CodeSection: React.FC<CodeSectionProps> = ({ task, git, timeAgo, onMoveDone }) => {
  const sig = git?.cards?.[task.id];
  const evidence = Array.isArray(task.evidence) ? task.evidence : [];
  const branch = sig?.branch || task.branch || null;
  const prUrl = sig?.pr?.url || task.prUrl || null;
  // Nothing to show: no branch, no pull request, no evidence and nothing found by the broker
  if (!task.branch && !task.prUrl && evidence.length === 0 && !sig) return null;

  const pr = sig?.pr || null;
  const prNumber = pr?.number || (prUrl ? Number((prUrl.match(/\/pull\/(\d+)/) || [])[1]) || null : null);
  const pill = pr ? PR_PILLS[pr.isDraft && pr.state === 'open' ? 'draft' : pr.state] : null;
  const review = pr && pr.state === 'open' && pr.reviewDecision ? REVIEW_WORDS[pr.reviewDecision] : null;
  const lastCommit = toIso(sig?.lastCommitAt);
  const checkedAt = toIso(git?.at);
  const muted = { fontSize: '12px', color: 'var(--text-muted)' };

  return (
    <div style={{ padding: '10px 0', borderBottom: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
      <div className="form-label">Code</div>

      {isMergedNotDone(task, git) && (
        <div role="status" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '8px', borderRadius: '6px', background: 'rgba(16,185,129,0.12)' }}>
          <span>The code for this card is merged. Move it to Done?</span>
          <button className="btn btn-primary btn-sm" onClick={onMoveDone}>Move to Done</button>
        </div>
      )}

      {branch && (
        <div style={{ overflowWrap: 'anywhere' }}>
          Branch: <code>{branch}</code>{sig?.source === 'found' ? ' (found by name)' : ''}
          {sig && !sig.exists && (
            <div style={muted}>This branch was not found in the code folder (as of your last pull).</div>
          )}
          {sig && sig.exists && (
            <div style={muted}>{sig.mergedWork ? `Merged into ${git?.base || 'main'}` : sig.merged ? 'No new commits on this branch yet' : lastCommit ? `Last commit ${timeAgo(lastCommit)}` : ''}</div>
          )}
        </div>
      )}

      {isHttps(prUrl) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
          <a href={prUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent-primary)' }}>
            Pull request{prNumber ? ` #${prNumber}` : ''}
          </a>
          {pill && (
            <span style={{ fontSize: '11px', padding: '1px 7px', borderRadius: '5px', background: pill.bg, color: pill.text }}>{pill.label}</span>
          )}
          {review && <span style={muted}>{review}</span>}
        </div>
      )}

      {evidence.map((ev, idx) => (
        <div key={idx} style={{ overflowWrap: 'anywhere' }}>
          [{EVIDENCE_LABELS[ev.kind] || ev.kind}] {ev.text} <span style={muted}>· {ev.by}, {timeAgo(ev.at)}</span>
          {isHttps(ev.url) && (
            <> <a href={ev.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent-primary)' }}>Open</a></>
          )}
        </div>
      ))}
      {evidence.length === 0 && task.column === 'done' && <div style={muted}>No evidence yet.</div>}

      {git && (
        <div style={{ ...muted, fontSize: '11px' }}>
          {git.ok
            ? `Checked ${checkedAt ? timeAgo(checkedAt) : 'recently'}, from your computer's copy of the code (as of your last pull).`
            : git.reason}
        </div>
      )}
      {git && (git.gh === 'missing' || git.gh === 'unavailable') && task.prUrl && (
        <div style={{ ...muted, fontSize: '11px' }}>Pull request status needs the GitHub app 'gh', signed in.</div>
      )}
    </div>
  );
};

type DoneLimit = 'all' | '5' | '10' | '20' | '50' | '0'; // '0' = hide the Done column's cards
interface BoardSettings {
  doneLimit: DoneLimit;      // how many of the most recently updated Done cards to show
  showArchived: boolean;     // include cards labelled "archive"
}
const DEFAULT_SETTINGS: BoardSettings = { doneLimit: 'all', showArchived: false };
const DONE_LIMIT_OPTIONS: { value: DoneLimit; label: string }[] = [
  { value: 'all', label: 'Show all Done cards' },
  { value: '5', label: 'Latest 5' },
  { value: '10', label: 'Latest 10' },
  { value: '20', label: 'Latest 20' },
  { value: '50', label: 'Latest 50' },
  { value: '0', label: 'Hide Done cards' },
];

// Settings are remembered per browser and per project
// (keyed by the real project id, so an alias or the implicit default maps to the same settings)
const settingsKey = (projectId: string) => `mst_board_settings_${projectId}`;
const searchKey = (projectId: string) => `mst_board_search_${projectId}`;
const loadSettings = (projectId: string): BoardSettings => {
  try {
    const raw = JSON.parse(localStorage.getItem(settingsKey(projectId)) || 'null');
    const limit = DONE_LIMIT_OPTIONS.some(o => o.value === raw?.doneLimit) ? raw.doneLimit : DEFAULT_SETTINGS.doneLimit;
    return { doneLimit: limit, showArchived: raw?.showArchived === true };
  } catch (_) {
    return DEFAULT_SETTINGS;
  }
};

export const KanbanBoardView: React.FC<any> = ({ snapshot, onRefresh, focusCardId, onClearFocusCard, onOpenMessage }) => {
  const { t } = useTheme();
  const activeProjectId: string = snapshot?.project?.id || getActiveProjectId();
  const [settings, setSettings] = useState<BoardSettings>(() => loadSettings(activeProjectId));
  const [showSettings, setShowSettings] = useState(false);
  // The search text survives switching tabs inside the session (sessionStorage), not across sessions
  const searchStorageKey = searchKey(activeProjectId);
  const [searchQuery, setSearchQueryState] = useState<string>(() => {
    try { return sessionStorage.getItem(searchStorageKey) || ''; } catch (_) { return ''; }
  });
  const setSearchQuery = (value: string) => {
    setSearchQueryState(value);
    try { sessionStorage.setItem(searchStorageKey, value); } catch (_) { /* storage unavailable: keep in memory only */ }
  };
  // Settings and search follow the project: reload them when the project id changes
  const shownProjectRef = useRef(activeProjectId);
  useEffect(() => {
    if (shownProjectRef.current === activeProjectId) return;
    shownProjectRef.current = activeProjectId;
    setSettings(loadSettings(activeProjectId));
    try { setSearchQueryState(sessionStorage.getItem(searchKey(activeProjectId)) || ''); } catch (_) { setSearchQueryState(''); }
  }, [activeProjectId]);
  const [descExpanded, setDescExpanded] = useState(false);
  // Only the ID is stored; the card shown is always derived from the live board so it never goes stale
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{ title: string; message: React.ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => void } | null>(null);
  const dragProjectRef = useRef<string>('');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createColumn, setCreateColumn] = useState<BoardColumn>('backlog');
  const [commentText, setCommentText] = useState('');
  const [commentAuthor, setCommentAuthor] = useState('Lead');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [flowMetrics, setFlowMetrics] = useState<any>(null);
  const [linkedMessages, setLinkedMessages] = useState<any[]>([]);

  // Create form state
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newPriority, setNewPriority] = useState<BoardPriority>('medium');
  const [newAssignee, setNewAssignee] = useState('');
  const [newLabels, setNewLabels] = useState('');
  const [newCreatedBy, setNewCreatedBy] = useState('Lead');

  // AI helpers on other computers, for the assignee picker. Owner only; anyone else just sees the plain list.
  const [computerKeys, setComputerKeys] = useState<AgentKey[]>([]);
  useEffect(() => {
    const load = () => client.listAgentKeys().then(r => setComputerKeys(r.keys)).catch(() => setComputerKeys([]));
    load();
    const off = client.subscribe((eventType) => { if (eventType === 'AGENT_KEYS_CHANGED') load(); });
    return () => { off(); };
  }, []);

  const board = snapshot?.board;
  const tasks: BoardTask[] = board?.tasks || [];
  const tasksRef = useRef<BoardTask[]>(tasks);
  tasksRef.current = tasks;
  const selectedTask: BoardTask | null = selectedId ? (tasks.find(t => t.id === selectedId) || null) : null;
  const setSelectedTask = (t: BoardTask | null) => setSelectedId(t ? t.id : null);

  // Close the drawer if its card disappeared (deleted by an agent) or the project changed
  useEffect(() => {
    if (selectedId && board && !selectedTask) setSelectedId(null);
  }, [selectedId, board, selectedTask]);
  useEffect(() => onProjectChange(() => { setSelectedId(null); setNotice(null); setConfirmState(null); }), []);

  useEffect(() => {
    let cancelled = false;
    const project = getProject();
    client.fetchBoardMetrics(settings.showArchived)
      .then((m) => { if (!cancelled && getProject() === project) setFlowMetrics(m); })
      .catch(() => { if (!cancelled && getProject() === project) setFlowMetrics(null); });
    return () => { cancelled = true; };
  }, [(board?.tasks || []).length, settings.showArchived, activeProjectId]);
  useEffect(() => {
    if (!focusCardId) return;
    const found = (board?.tasks || []).find((t: any) => String(t.id).toUpperCase() === String(focusCardId).toUpperCase());
    if (found) setSelectedId(found.id);
    // Clear the request also when the card does not exist (once the board is loaded), so it cannot linger
    if (found || board) onClearFocusCard?.();
  }, [focusCardId, board?.tasks]);

  useEffect(() => {
    if (!selectedTask) {
      setLinkedMessages([]);
      return;
    }
    let cancelled = false;
    client.fetchMailboxByCard(selectedTask.id, getProject())
      .then((res) => { if (!cancelled) setLinkedMessages(res.messages || []); })
      .catch(() => { if (!cancelled) setLinkedMessages([]); });
    return () => { cancelled = true; };
  }, [selectedTask?.id]);

  // Descriptions longer than this are collapsed in the detail panel
  const isLongDescription = !!selectedTask && (selectedTask.description.length > 500 || selectedTask.description.split('\n').length > 10);
  const columns = board?.columns || ['backlog', 'todo', 'in-progress', 'review', 'done'];
  const agents = snapshot?.agents || [];

  const updateSettings = (patch: Partial<BoardSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    try { localStorage.setItem(settingsKey(activeProjectId), JSON.stringify(next)); } catch (_) { /* storage unavailable: keep in memory only */ }
  };

  // ── Search (id, title, labels, assignee) ──
  // "12", "bt-12" and "BT-12" all find BT-12. While a search is active the archive filter and the
  // "latest N" Done limit are ignored, so an old or archived card is still found.
  const searchTerm = searchQuery.trim().toLowerCase();
  const matchesSearch = (t: BoardTask) => {
    if (!searchTerm) return true;
    const hay = [t.id, t.title, t.assignee || '', ...(t.labels || [])].join(' ').toLowerCase();
    return hay.includes(searchTerm);
  };
  const searchMatchCount = searchTerm ? tasks.filter(matchesSearch).length : 0;
  const exactIdMatch = searchTerm ? tasks.find(t => t.id.toLowerCase() === searchTerm || t.id.toLowerCase() === `bt-${searchTerm}`) : undefined;

  // Cards shown in a column, after the archive filter and (for Done) the "latest N" limit
  const archivedCount = tasks.filter(isArchived).length;
  const getColumnView = (col: string) => {
    const inColumn = tasks.filter(t => t.column === col);
    if (searchTerm) {
      const found = inColumn.filter(matchesSearch);
      return { visible: found, hiddenByLimit: 0, hiddenArchived: 0, total: inColumn.length };
    }
    const unarchived = inColumn.filter(t => !isArchived(t));
    const archivedHere = inColumn.length - unarchived.length;
    let visible = settings.showArchived ? inColumn : unarchived;
    let hiddenByLimit = 0;
    if (col === 'done') {
      // Newest first, so "latest N" is also what you see at the top
      visible = visible.slice().sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      if (settings.doneLimit !== 'all') {
        const limit = parseInt(settings.doneLimit, 10);
        hiddenByLimit = Math.max(0, visible.length - limit);
        visible = visible.slice(0, limit);
      }
    }
    return {
      visible,
      hiddenByLimit,
      hiddenArchived: settings.showArchived ? 0 : archivedHere,
      total: inColumn.length
    };
  };
  const hiddenTotal = columns.reduce((sum, c) => {
    const v = getColumnView(c);
    return sum + v.hiddenByLimit + v.hiddenArchived;
  }, 0);

  // ── Archive / Unarchive (adds or removes the "archive" label) ──
  // The project is captured before any await, and the labels are re-read from the live board right before the
  // write, so an edit made by an agent in the meantime is not overwritten with stale data.
  const handleToggleArchive = async (task: BoardTask) => {
    const project = getProject();
    try {
      const fresh = (await client.fetchBoard(project)).tasks.find(t => t.id === task.id);
      if (!fresh) { setNotice(`Card ${task.id} no longer exists.`); return; }
      if (getProject() !== project) return;
      const labels = isArchived(fresh)
        ? fresh.labels.filter(l => l.trim().toLowerCase() !== ARCHIVE_LABEL)
        : [...fresh.labels, ARCHIVE_LABEL];
      await client.updateBoardTask(task.id, { labels, updatedBy: 'Dashboard' }, project);
      onRefresh();
    } catch (err: any) {
      setNotice(`Archive failed: ${err.message}`);
    }
  };

  // One click to flag a card as blocked (or clear it): the label shows red on the card and the owner sees it in Needs You
  const handleToggleBlocked = async (task: BoardTask) => {
    const project = getProject();
    try {
      const fresh = (await client.fetchBoard(project)).tasks.find(t => t.id === task.id);
      if (!fresh) { setNotice(`Card ${task.id} no longer exists.`); return; }
      if (getProject() !== project) return;
      const labels = isBlocked(fresh) ? fresh.labels.filter(l => !isBlockedLabel(l)) : [...fresh.labels, BLOCKED_LABEL];
      await client.updateBoardTask(task.id, { labels, updatedBy: 'Dashboard' }, project);
      onRefresh();
    } catch (err: any) {
      setNotice(`Could not update ${task.id}: ${err.message}`);
    }
  };

  // Labels every Done card not touched for N days as "archive" (one request per card)
  const handleArchiveOldDone = (days: number) => {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const isOld = (t: BoardTask) => t.column === 'done' && !isArchived(t) && new Date(t.updatedAt).getTime() < cutoff;
    const count = tasksRef.current.filter(isOld).length;
    if (count === 0) {
      setNotice(`No Done cards older than ${days} days.`);
      return;
    }
    const project = getProject();
    setConfirmState({
      title: 'Archive old Done cards',
      message: `Label ${count} Done card(s) older than ${days} days as "${ARCHIVE_LABEL}"? They stay on the board and can be shown again with "Show archived".`,
      confirmLabel: 'Archive',
      onConfirm: async () => {
        setConfirmState(null);
        if (getProject() !== project) return;
        let failed = 0;
        try {
          // Re-read the live board so labels changed meanwhile are kept
          const live = (await client.fetchBoard(project)).tasks.filter(isOld);
          for (const t of live) {
            // Stop if the user switched project: never write to another project
            if (getProject() !== project) return;
            try {
              await client.updateBoardTask(t.id, { labels: [...t.labels, ARCHIVE_LABEL], updatedBy: 'Dashboard' }, project);
            } catch (_) {
              failed++;
            }
          }
        } catch (err: any) {
          setNotice(`Archive failed: ${err.message}`);
          return;
        }
        if (failed > 0) setNotice(`${failed} card(s) could not be archived.`);
        onRefresh();
      }
    });
  };

  // ── Create Task ──────────────────────────────────────────
  const handleCreate = async () => {
    if (!newTitle.trim()) return;
    const project = getProject();
    setIsSubmitting(true);
    try {
      await client.createBoardTask({
        title: newTitle.trim(),
        description: newDesc.trim(),
        column: createColumn,
        priority: newPriority,
        assignee: newAssignee || undefined,
        labels: newLabels ? newLabels.split(',').map(l => l.trim()).filter(Boolean) : [],
        createdBy: newCreatedBy || 'Lead'
      }, project);
      setNewTitle('');
      setNewDesc('');
      setNewPriority('medium');
      setNewAssignee('');
      setNewLabels('');
      setShowCreateModal(false);
      onRefresh();
    } catch (err: any) {
      setNotice(`Create failed: ${err.message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Move Task (column navigation) ───────────────────────
  const handleMove = async (taskId: string, targetColumn: string) => {
    const project = getProject();
    try {
      await client.moveBoardTask(taskId, targetColumn, 'Dashboard', project);
      onRefresh();
    } catch (err: any) {
      setNotice(`Could not move ${taskId} to ${COLUMN_CONFIG[targetColumn as BoardColumn]?.label || targetColumn}: ${err.message}`);
      onRefresh();
    }
  };

  // ── Add Comment ─────────────────────────────────────────
  const handleAddComment = async () => {
    if (!selectedTask || !commentText.trim()) return;
    const project = getProject();
    setIsSubmitting(true);
    try {
      await client.addBoardTaskComment(selectedTask.id, commentText.trim(), commentAuthor || 'Lead', project);
      setCommentText('');
      onRefresh(); // the drawer re-renders from the refreshed board
    } catch (err: any) {
      setNotice(`Comment failed: ${err.message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Delete Task ─────────────────────────────────────────
  // The broker has no restore endpoint, so deletion is permanent: ask first (no undo is offered)
  const handleDelete = (taskId: string) => {
    const project = getProject();
    setConfirmState({
      title: `Delete ${taskId}`,
      message: `Delete task ${taskId}? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: async () => {
        setConfirmState(null);
        try {
          await client.deleteBoardTask(taskId, project);
          setSelectedId(null);
          onRefresh();
        } catch (err: any) {
          setNotice(`Delete failed: ${err.message}`);
        }
      }
    });
  };

  // ── Drag-and-Drop ───────────────────────────────────────
  const handleDragStart = (e: React.DragEvent, taskId: string) => {
    setDraggedTaskId(taskId);
    dragProjectRef.current = getProject();
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragEnd = () => { setDraggedTaskId(null); setDragOverCol(null); };

  const handleDragOver = (e: React.DragEvent, col: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverCol !== col) setDragOverCol(col);
  };

  const handleDrop = async (e: React.DragEvent, targetColumn: string) => {
    e.preventDefault();
    const id = draggedTaskId;
    const sameProject = dragProjectRef.current === getProject();
    setDraggedTaskId(null);
    setDragOverCol(null);
    // A card dragged in one project must never be dropped into another project's board
    if (id && sameProject) await handleMove(id, targetColumn);
  };

  // ── Helpers ─────────────────────────────────────────────
  const getColumnIndex = (col: string) => columns.indexOf(col as BoardColumn);
  const getPrevColumn = (col: string): string | null => {
    const idx = getColumnIndex(col);
    return idx > 0 ? columns[idx - 1] : null;
  };
  const getNextColumn = (col: string): string | null => {
    const idx = getColumnIndex(col);
    return idx < columns.length - 1 ? columns[idx + 1] : null;
  };

  const timeAgo = (iso: string) => {
    const diff = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  };

  if (!snapshot) return null;

  return (
    <div className="content-view">
      {/* Header */}
      <div className="section-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h2 className="section-title">
            <LayoutGrid size={20} />
            <span>{t('page.board', 'Kanban Board')}</span>
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
            Drag-and-drop task board for agent collaboration. {tasks.length} task{tasks.length !== 1 ? 's' : ''} across {columns.length} columns.
            {searchTerm && (
              <>
                {' '}<strong style={{ color: 'var(--text-secondary)' }}>
                  {searchMatchCount === 0 ? 'No card matches' : `${searchMatchCount} match${searchMatchCount === 1 ? '' : 'es'}`} "{searchQuery.trim()}"
                </strong>
                {exactIdMatch ? ' (Enter opens it)' : ''}
              </>
            )}
            {hiddenTotal > 0 && !searchTerm && (
              <>
                {' '}<strong style={{ color: 'var(--text-secondary)' }}>{hiddenTotal} hidden</strong>
                {' '}(<button
                  onClick={() => updateSettings({ doneLimit: 'all', showArchived: true })}
                  style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent-primary)', cursor: 'pointer', fontSize: 'inherit', textDecoration: 'underline' }}
                >show everything</button>)
              </>
            )}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', position: 'relative', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
            <Search size={14} style={{ position: 'absolute', left: '10px', color: 'var(--text-muted)', pointerEvents: 'none' }} />
            <input
              type="search"
              data-testid="board-search"
              aria-label="Search cards by ID, title, label or assignee"
              placeholder="Search card (e.g. BT-12)"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { setSearchQuery(''); }
                if (e.key === 'Enter' && exactIdMatch) { setSelectedId(exactIdMatch.id); }
              }}
              style={{
                padding: '7px 30px 7px 30px',
                borderRadius: 'var(--radius-md, 8px)',
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-secondary)',
                color: 'var(--text-primary)',
                fontSize: '13px',
                width: '200px',
                maxWidth: '100%'
              }}
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                title="Clear search (Esc)"
                style={{ position: 'absolute', right: '6px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '2px', display: 'flex' }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <button
            className="btn btn-secondary"
            onClick={() => setShowSettings(v => !v)}
            aria-expanded={showSettings}
            title="Board settings"
          >
            <SlidersHorizontal size={14} />
            <span>View</span>
          </button>
          <button
            className="btn btn-primary"
            onClick={() => { setCreateColumn('backlog'); setShowCreateModal(true); }}
          >
            <Plus size={14} />
            <span>New Task</span>
          </button>

          {showSettings && (
            <div
              role="dialog"
              aria-label="Board settings"
              className="board-settings-panel"
              style={{
                position: 'absolute', top: '100%', right: 0, marginTop: '8px', zIndex: 20, width: '300px', maxWidth: 'calc(100vw - 24px)',
                background: 'var(--bg-card)', border: '1px solid var(--border-accent)', borderRadius: '10px',
                padding: '14px', boxShadow: '0 12px 32px rgba(0,0,0,0.45)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                <strong style={{ fontSize: '13px', color: 'var(--text-primary)' }}>Board settings</strong>
                <button className="btn btn-secondary btn-sm" onClick={() => setShowSettings(false)} aria-label="Close settings"><X size={12} /></button>
              </div>

              <div className="form-label">Done column</div>
              <select
                className="select-filter"
                value={settings.doneLimit}
                onChange={(e) => updateSettings({ doneLimit: e.target.value as DoneLimit })}
                style={{ width: '100%', fontSize: '12px', marginBottom: '12px' }}
              >
                {DONE_LIMIT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--text-secondary)', cursor: 'pointer', marginBottom: '4px' }}>
                <input
                  type="checkbox"
                  checked={settings.showArchived}
                  onChange={(e) => updateSettings({ showArchived: e.target.checked })}
                />
                Show archived cards ({archivedCount})
              </label>
              <p style={{ fontSize: '11px', color: 'var(--text-muted)', margin: '0 0 12px 22px', lineHeight: 1.4 }}>
                Archived = a card with the <code>{ARCHIVE_LABEL}</code> label. It stays on the board; it is only hidden.
              </p>

              <div className="form-label">Archive old Done cards</div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {[7, 14, 30].map(d => (
                  <button key={d} className="btn btn-secondary btn-sm" onClick={() => handleArchiveOldDone(d)}>
                    <Archive size={11} />
                    <span>older than {d}d</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {flowMetrics && (
        <div
          data-testid="flow-metrics-panel"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '16px',
            alignItems: 'center',
            padding: '8px 14px',
            marginBottom: '12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-subtle)',
            fontSize: '12px',
            color: 'var(--text-secondary)',
          }}
        >
          <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Flow Metrics:</span>
          <span>
            WIP:{' '}
            <strong>
              {Object.values(flowMetrics.wipByColumn || {}).reduce<number>((a, b) => a + Number(b || 0), 0)}
            </strong>
          </span>
          <span>
            Avg Cycle Time:{' '}
            <strong>
              {flowMetrics.avgCycleTimeMs != null
                ? `${Math.round(flowMetrics.avgCycleTimeMs / (1000 * 60 * 60) * 10) / 10}h`
                : '—'}
            </strong>
          </span>
          <span>
            Stuck (&gt;3d):{' '}
            <strong style={{ color: (flowMetrics.stuckCards || []).length > 0 ? 'var(--accent-amber, #f59e0b)' : 'inherit' }}>
              {(flowMetrics.stuckCards || []).length}
              {(flowMetrics.stuckCards || []).length > 0
                ? ` (${(flowMetrics.stuckCards || []).map((c: any) => c.id).join(', ')})`
                : ''}
            </strong>
          </span>
          {Object.keys(flowMetrics.wipByAgent || {}).length > 0 && (
            <span style={{ flexBasis: '100%', fontSize: '11px', color: 'var(--text-muted)' }}>
              WIP by agent:{' '}
              {Object.entries(flowMetrics.wipByAgent || {})
                .map(([agent, count]) => `${agent}: ${count}`)
                .join(' · ')}
            </span>
          )}
        </div>
      )}

      {notice && (
        <div role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '8px 14px', marginBottom: '12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-danger, #ef4444)', background: 'rgba(239,68,68,0.1)', color: 'var(--text-primary)', fontSize: '12px', overflowWrap: 'anywhere' }}>
          <span>{notice}</span>
          <button className="btn btn-secondary btn-sm" onClick={() => setNotice(null)} aria-label="Dismiss message"><X size={12} /></button>
        </div>
      )}

      {/* Board */}
      <div className="kanban-scroller" style={{
        display: 'flex',
        gap: '12px',
        overflowX: 'auto',
        paddingBottom: '16px',
        minHeight: 'calc(100vh - 200px)'
      }}>
        {columns.map((col) => {
          const config = COLUMN_CONFIG[col as BoardColumn] || { label: col, color: '#6b7280', icon: '📋' };
          const colView = getColumnView(col);
          const colTasks = colView.visible;

          return (
            <div
              key={col}
              className="kanban-col"
              onDragOver={(e) => handleDragOver(e, col)}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverCol(c => (c === col ? null : c)); }}
              onDrop={(e) => handleDrop(e, col)}
              style={{
                flex: '1 0 220px',
                minWidth: '220px',
                maxWidth: '320px',
                display: 'flex',
                flexDirection: 'column',
                borderRadius: '10px',
                border: draggedTaskId && dragOverCol === col ? `2px solid ${config.color}` : draggedTaskId ? '2px dashed var(--border-subtle)' : '1px solid var(--border-subtle)',
                background: draggedTaskId && dragOverCol === col ? config.color + '14' : 'var(--bg-card)',
              }}
            >
              {/* Column header */}
              <div style={{
                padding: '12px 14px 8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: `2px solid ${config.color}`,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '16px' }}>{config.icon}</span>
                  <span style={{ fontWeight: 700, fontSize: '13px', color: 'var(--text-primary)' }}>
                    {config.label}
                  </span>
                  <span style={{
                    fontSize: '11px',
                    background: config.color + '22',
                    color: config.color,
                    padding: '1px 7px',
                    borderRadius: '10px',
                    fontWeight: 600
                  }}>
                    {colView.hiddenByLimit + colView.hiddenArchived > 0 ? `${colTasks.length} of ${colView.total}` : colTasks.length}
                  </span>
                </div>
                <button
                  onClick={() => { setCreateColumn(col as BoardColumn); setShowCreateModal(true); }}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: 'var(--text-muted)',
                    padding: '2px',
                    borderRadius: '4px'
                  }}
                  title={`Add task to ${config.label}`}
                >
                  <Plus size={14} />
                </button>
              </div>

              {/* Task cards */}
              <div style={{
                padding: '8px',
                flex: 1,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px'
              }}>
                {colTasks.length === 0 && (
                  <div style={{
                    textAlign: 'center',
                    padding: '24px 12px',
                    color: 'var(--text-muted)',
                    fontSize: '12px',
                    opacity: 0.6
                  }}>
                    {searchTerm ? 'No match' : colView.total > 0 ? 'All cards hidden by board settings' : 'No tasks'}
                  </div>
                )}

                {colTasks.map(task => {
                  const prioConfig = PRIORITY_COLORS[task.priority] || PRIORITY_COLORS.medium;
                  const agentColor = task.assignee ? (AGENT_COLORS[task.assignee] || '#6b7280') : '#6b7280';

                  return (
                    <div
                      key={task.id}
                      draggable
                      tabIndex={0}
                      role="button"
                      aria-label={`${task.id}: ${task.title}`}
                      onDragStart={(e) => handleDragStart(e, task.id)}
                      onDragEnd={handleDragEnd}
                      onClick={() => { setSelectedId(task.id); setDescExpanded(false); }}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return; // keys inside the card's own buttons stay theirs
                        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedId(task.id); setDescExpanded(false); }
                      }}
                      style={{
                        background: 'var(--bg-secondary)',
                        borderRadius: '8px',
                        padding: '10px 12px',
                        cursor: 'pointer',
                        border: '1px solid var(--border-subtle)',
                        transition: 'border-color 0.15s, box-shadow 0.15s',
                        position: 'relative',
                        opacity: isArchived(task) ? 0.55 : 1,
                      }}
                      onMouseEnter={(e) => {
                        (e.currentTarget as HTMLDivElement).style.borderColor = config.color;
                        (e.currentTarget as HTMLDivElement).style.boxShadow = `0 0 0 1px ${config.color}33`;
                      }}
                      onMouseLeave={(e) => {
                        (e.currentTarget as HTMLDivElement).style.borderColor = 'var(--border-subtle)';
                        (e.currentTarget as HTMLDivElement).style.boxShadow = 'none';
                      }}
                    >
                      {/* Drag grip */}
                      <div style={{
                        position: 'absolute',
                        top: '4px',
                        right: '4px',
                        color: 'var(--text-muted)',
                        opacity: 0.3,
                        cursor: 'grab'
                      }}>
                        <GripVertical size={12} />
                      </div>

                      {/* Task ID + Priority */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
                        <span style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                          {task.id}
                        </span>
                        <span style={{
                          fontSize: '9px',
                          padding: '1px 5px',
                          borderRadius: '4px',
                          background: prioConfig.bg,
                          color: prioConfig.text,
                          fontWeight: 600,
                          textTransform: 'uppercase'
                        }}>
                          {prioConfig.label}
                        </span>
                        {isArchived(task) && (
                          <span style={{ fontSize: '9px', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '2px' }}>
                            <Archive size={9} /> archived
                          </span>
                        )}
                      </div>

                      {/* Title */}
                      <div style={{
                        fontSize: '13px',
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                        lineHeight: '1.3',
                        marginBottom: '8px',
                        wordBreak: 'break-word',
                        overflowWrap: 'anywhere',
                      }}>
                        {task.title}
                      </div>

                      {/* Labels */}
                      {task.labels.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '8px' }}>
                          {orderedLabels(task.labels).slice(0, 3).map(lbl => (
                            <span key={lbl} style={{
                              fontSize: '9px',
                              padding: '1px 6px',
                              borderRadius: '4px',
                              fontWeight: 500,
                              ...labelStyle(lbl)
                            }}>
                              {lbl}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Footer: assignee + comments + time */}
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: '11px',
                        color: 'var(--text-muted)'
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          {task.assignee ? (
                            <>
                              <div style={{
                                width: '16px',
                                height: '16px',
                                borderRadius: '50%',
                                background: agentColor,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '8px',
                                fontWeight: 700,
                                color: '#fff'
                              }}>
                                {task.assignee.charAt(0)}
                              </div>
                              <span>{task.assignee}</span>
                            </>
                          ) : (
                            <span style={{ opacity: 0.5 }}>Unassigned</span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          {task.comments.length > 0 && (
                            <span style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                              <MessageSquare size={10} />
                              {task.comments.length}
                            </span>
                          )}
                          <span>{timeAgo(task.updatedAt)}</span>
                        </div>
                      </div>

                      {/* Quick move buttons */}
                      <div style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        marginTop: '8px',
                        borderTop: '1px solid var(--border-subtle)',
                        paddingTop: '6px'
                      }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {getPrevColumn(task.column) ? (
                          <button
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '10px', padding: '2px 6px' }}
                            onClick={() => handleMove(task.id, getPrevColumn(task.column)!)}
                            title={`Move to ${COLUMN_CONFIG[getPrevColumn(task.column) as BoardColumn]?.label}`}
                          >
                            <ChevronLeft size={10} />
                            <span>{COLUMN_CONFIG[getPrevColumn(task.column) as BoardColumn]?.label}</span>
                          </button>
                        ) : <div />}
                        {getNextColumn(task.column) ? (
                          <button
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '10px', padding: '2px 6px' }}
                            onClick={() => handleMove(task.id, getNextColumn(task.column)!)}
                            title={`Move to ${COLUMN_CONFIG[getNextColumn(task.column) as BoardColumn]?.label}`}
                          >
                            <span>{COLUMN_CONFIG[getNextColumn(task.column) as BoardColumn]?.label}</span>
                            <ChevronRight size={10} />
                          </button>
                        ) : <div />}
                      </div>
                    </div>
                  );
                })}

                {(colView.hiddenByLimit > 0 || colView.hiddenArchived > 0) && (
                  <div style={{ textAlign: 'center', fontSize: '11px', color: 'var(--text-muted)', padding: '6px 4px' }}>
                    {[
                      colView.hiddenByLimit > 0 ? `${colView.hiddenByLimit} older hidden` : null,
                      colView.hiddenArchived > 0 ? `${colView.hiddenArchived} archived hidden` : null
                    ].filter(Boolean).join(' · ')}
                    {' · '}
                    <button
                      onClick={() => updateSettings({
                        doneLimit: colView.hiddenByLimit > 0 ? 'all' : settings.doneLimit,
                        showArchived: colView.hiddenArchived > 0 ? true : settings.showArchived
                      })}
                      style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent-primary)', cursor: 'pointer', fontSize: 'inherit', textDecoration: 'underline' }}
                    >show</button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Task Detail Drawer ── */}
      {selectedTask && (
        <div className="drawer-backdrop" onClick={() => setSelectedTask(null)}>
          <div className="drawer-panel" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '480px', display: 'flex', flexDirection: 'column' }}>
            {/* Header */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '14px' }}>
              <div>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>{selectedTask.id}</span>
                <h3 style={{ fontSize: '16px', color: '#fff', marginTop: '4px', lineHeight: '1.3', overflowWrap: 'anywhere' }}>{selectedTask.title}</h3>
              </div>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleToggleBlocked(selectedTask)}
                  title={isBlocked(selectedTask) ? 'Clear the blocked flag' : 'Flag this card as blocked (the owner sees it under Needs You)'}
                >
                  <span>{isBlocked(selectedTask) ? 'Unblock' : 'Mark blocked'}</span>
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleToggleArchive(selectedTask)}
                  title={isArchived(selectedTask) ? 'Remove the archive label' : `Add the "${ARCHIVE_LABEL}" label (hides it from the board)`}
                >
                  {isArchived(selectedTask) ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                  <span>{isArchived(selectedTask) ? 'Unarchive' : 'Archive'}</span>
                </button>
                <button className="btn btn-danger btn-sm" onClick={() => handleDelete(selectedTask.id)} title="Delete task">
                  <Trash2 size={12} />
                </button>
                <button className="btn btn-secondary btn-sm" onClick={() => setSelectedTask(null)}>
                  <X size={14} />
                </button>
              </div>
            </div>

            {/* Meta grid */}
            <div className="meta-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', padding: '14px 0', borderBottom: '1px solid var(--border-subtle)' }}>
              <div>
                <div className="form-label">Column</div>
                <select
                  className="select-filter"
                  value={selectedTask.column}
                  onChange={(e) => handleMove(selectedTask.id, e.target.value)}
                  style={{ width: '100%', fontSize: '12px' }}
                >
                  {columns.map(c => (
                    <option key={c} value={c}>{COLUMN_CONFIG[c as BoardColumn]?.label || c}</option>
                  ))}
                </select>
              </div>
              <div>
                <div className="form-label">Priority</div>
                <span style={{
                  fontSize: '12px',
                  padding: '3px 10px',
                  borderRadius: '6px',
                  background: PRIORITY_COLORS[selectedTask.priority]?.bg,
                  color: PRIORITY_COLORS[selectedTask.priority]?.text,
                  fontWeight: 600,
                  display: 'inline-block'
                }}>
                  {PRIORITY_COLORS[selectedTask.priority]?.label}
                </span>
              </div>
              <div>
                <div className="form-label">Assignee</div>
                <span style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                  {selectedTask.assignee || 'Unassigned'}
                </span>
              </div>
              <div>
                <div className="form-label">Created By</div>
                <span style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                  {selectedTask.createdBy} · {timeAgo(selectedTask.createdAt)}
                </span>
              </div>
            </div>

            {/* Description */}
            {selectedTask.description && (
              <div style={{ padding: '12px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div className="form-label">Description</div>
                  {isLongDescription && (
                    <button className="link-button" onClick={() => setDescExpanded(v => !v)}>
                      {descExpanded ? 'Show less' : 'Show more'}
                    </button>
                  )}
                </div>
                {/* A long description is collapsed so the comments below stay readable */}
                <div className={isLongDescription && !descExpanded ? 'desc-collapsed' : undefined}>
                  <Markdown source={selectedTask.description} />
                </div>
              </div>
            )}

            {/* Labels */}
            {selectedTask.labels.length > 0 && (
              <div style={{ padding: '10px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                <div className="form-label">Labels</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {orderedLabels(selectedTask.labels).map(lbl => (
                    <span key={lbl} style={{
                      fontSize: '11px',
                      padding: '2px 8px',
                      borderRadius: '5px',
                      ...labelStyle(lbl)
                    }}>
                      {lbl}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Code: branch, pull request and evidence */}
            <CodeSection
              task={selectedTask}
              git={snapshot.git}
              timeAgo={timeAgo}
              onMoveDone={() => handleMove(selectedTask.id, 'done')}
            />

            {/* Linked Messages */}
            {linkedMessages.length > 0 && (
              <div style={{ padding: '10px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                <div className="form-label">Linked Messages ({linkedMessages.length})</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                  {linkedMessages.map((lm: any) => (
                    <button
                      key={lm.id}
                      className="btn btn-secondary btn-sm"
                      style={{ justifyContent: 'flex-start', textAlign: 'left', fontWeight: 400 }}
                      onClick={() => {
                        setSelectedTask(null);
                        onOpenMessage?.(lm.id);
                      }}
                    >
                      <strong>[{lm.id}]</strong>&nbsp;{lm.sender} → {lm.recipientRaw} ({lm.status || 'OPEN'})
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Comments */}
            <div style={{ padding: '12px 0' }}>
              <div className="form-label">
                Comments ({selectedTask.comments.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
                {selectedTask.comments.length === 0 && (
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '8px 0' }}>
                    No comments yet.
                  </div>
                )}
                {selectedTask.comments.map(c => (
                  <div key={c.id} style={{
                    background: 'var(--bg-secondary)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    border: '1px solid var(--border-subtle)'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <span style={{ fontWeight: 600, fontSize: '12px', color: AGENT_COLORS[c.author] || 'var(--text-primary)' }}>
                        {c.author}
                      </span>
                      <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                        {timeAgo(c.createdAt)}
                      </span>
                    </div>
                    <Markdown source={c.text} />
                  </div>
                ))}
              </div>

              {/* Add comment */}
              <div style={{ display: 'flex', gap: '6px', alignItems: 'flex-end' }}>
                <div style={{ flex: 1 }}>
                  <select
                    className="select-filter"
                    value={commentAuthor}
                    onChange={(e) => setCommentAuthor(e.target.value)}
                    style={{ fontSize: '11px', marginBottom: '6px', width: '100%' }}
                  >
                    <option value="Lead">Lead (You)</option>
                    {agents.map(a => (
                      <option key={a.id} value={a.id}>{a.id}</option>
                    ))}
                  </select>
                  <textarea
                    className="search-input"
                    placeholder="Write a comment..."
                    value={commentText}
                    onChange={(e) => setCommentText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleAddComment();
                      }
                    }}
                    rows={2}
                    style={{ resize: 'vertical', width: '100%', minHeight: '48px' }}
                  />
                </div>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={handleAddComment}
                  disabled={!commentText.trim() || isSubmitting}
                  style={{ marginBottom: '1px' }}
                >
                  <Send size={12} />
                </button>
              </div>
            </div>

            {/* History */}
            {selectedTask.history.length > 0 && (
              <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '12px', maxHeight: '160px', overflowY: 'auto' }}>
                <div className="form-label">History</div>
                {selectedTask.history.slice().reverse().map((h, idx) => (
                  <div key={idx} style={{
                    display: 'flex',
                    gap: '8px',
                    alignItems: 'flex-start',
                    padding: '4px 0',
                    fontSize: '11px',
                    color: 'var(--text-muted)',
                    borderBottom: idx < selectedTask.history.length - 1 ? '1px solid var(--border-subtle)' : 'none'
                  }}>
                    <span style={{ whiteSpace: 'nowrap', fontWeight: 600, color: AGENT_COLORS[h.by] || 'var(--text-secondary)' }}>
                      {h.by}
                    </span>
                    <span style={{ flex: 1 }}>{h.detail}</span>
                    <span style={{ whiteSpace: 'nowrap', opacity: 0.7 }}>{timeAgo(h.at)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {confirmState && (
        <ConfirmDialog
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          danger={confirmState.danger}
          onConfirm={confirmState.onConfirm}
          onCancel={() => setConfirmState(null)}
        />
      )}

      {/* ── Create Task Modal ── */}
      {showCreateModal && (
        <div className="drawer-backdrop" onClick={() => setShowCreateModal(false)}>
          <div className="drawer-panel" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '440px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '14px' }}>
              <h3 style={{ fontSize: '16px', color: '#fff' }}>Create Task</h3>
              <button className="btn btn-secondary btn-sm" onClick={() => setShowCreateModal(false)}>
                <X size={14} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', paddingTop: '14px' }}>
              <div>
                <div className="form-label">Title *</div>
                <input
                  className="search-input"
                  placeholder="Task title..."
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  autoFocus
                  style={{ width: '100%' }}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleCreate(); }}
                />
              </div>

              <div>
                <div className="form-label">Description</div>
                <textarea
                  className="search-input"
                  placeholder="Detailed description..."
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  rows={3}
                  style={{ width: '100%', resize: 'vertical' }}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
                <div>
                  <div className="form-label">Column</div>
                  <select className="select-filter" value={createColumn} onChange={(e) => setCreateColumn(e.target.value as BoardColumn)} style={{ width: '100%' }}>
                    {columns.map(c => (
                      <option key={c} value={c}>{COLUMN_CONFIG[c as BoardColumn]?.label || c}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <div className="form-label">Priority</div>
                  <select className="select-filter" value={newPriority} onChange={(e) => setNewPriority(e.target.value as BoardPriority)} style={{ width: '100%' }}>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                    <option value="critical">Critical</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
                <div>
                  <div className="form-label">Assignee</div>
                  <select className="select-filter" value={newAssignee} onChange={(e) => setNewAssignee(e.target.value)} style={{ width: '100%' }}>
                    <option value="">Unassigned</option>
                    {agents.map(a => {
                      // A type with joined computers: the bare name means "any of them", then one option per computer
                      const remote = computerKeys.filter(k => k.agent.toLowerCase() === a.id.toLowerCase());
                      if (remote.length === 0) return <option key={a.id} value={a.id}>{a.id}</option>;
                      return (
                        <React.Fragment key={a.id}>
                          <option value={a.id}>Any {a.id} (whichever is free)</option>
                          {remote.map(k => <option key={k.id} value={k.id}>{a.id} on {k.label}</option>)}
                        </React.Fragment>
                      );
                    })}
                  </select>
                </div>
                <div>
                  <div className="form-label">Created By</div>
                  <input
                    className="search-input"
                    value={newCreatedBy}
                    onChange={(e) => setNewCreatedBy(e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>
              </div>

              <div>
                <div className="form-label">Labels (comma-separated)</div>
                <input
                  className="search-input"
                  placeholder="e.g. ue5, animation, bug"
                  value={newLabels}
                  onChange={(e) => setNewLabels(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>

              <button
                className="btn btn-primary"
                onClick={handleCreate}
                disabled={!newTitle.trim() || isSubmitting}
                style={{ marginTop: '8px' }}
              >
                <Plus size={14} />
                <span>{isSubmitting ? 'Creating...' : 'Create Task'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
