/**
 * api.ts
 * Real-time WebSocket connection manager and REST client for MailSocketTactics Control Center.
 */

import { SystemSnapshot, Agent, Task, ActivityEvent, UsageSummary, ProgressData, BoardData, BoardTask, BoardComment, BoardEvidenceKind, ProjectsResponse, CreateProjectInput, CreateProjectResponse, AgentSetupResponse, ProjectInspection, AgentKey, AgentKeysResponse, AddComputerResponse, NewComputerKeyResponse, TeamStatus, TeamTestResult, TeamLookupResult, TeamRequestCheck, JoinRequest, CheckAddressResponse, TeamProjectsResponse, TeamClone, Profile, ProfileResponse, HouseId, ThemeLook, ChatResponse, ChatMessage } from './types';

// Vite dev server: the page is on Vite's own port, so API calls go to the broker directly. The broker's HTTP port is
// read by vite.config.ts from the live broker's runtime file (it moves off busy ports). The built dashboard is served
// BY the broker, so everything is same-origin and follows whatever port it is on.
const isViteDev = import.meta.env.DEV;
const DEV_BROKER_HTTP = `127.0.0.1:${__MST_DEV_HTTP_PORT__}`;
const API_BASE = isViteDev ? `http://${DEV_BROKER_HTTP}` : '';
const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const wsHost = isViteDev ? DEV_BROKER_HTTP : (window.location.host || DEV_BROKER_HTTP);
const WS_URL = `${wsProtocol}//${wsHost}`;

// ─── Project selection ─────────────────────────────────────────
// The selected project is remembered per browser. Every REST call carries it as
// ?project=<id>; an empty value means "the broker's default project".
const PROJECT_STORAGE_KEY = 'mst_project';
let currentProject: string = (() => {
  try {
    return localStorage.getItem(PROJECT_STORAGE_KEY) || '';
  } catch (_) {
    return '';
  }
})();
const projectListeners: Set<(projectId: string) => void> = new Set();

export function getProject(): string {
  return currentProject;
}

// Real id of the project the last snapshot described (set by fetchSnapshot or setResolvedProject).
// When no project is explicitly selected the broker serves its default one; this is that id.
let resolvedProject = '';
export function setResolvedProject(id: string): void { resolvedProject = id || ''; }
/** Stable id of the project in use: explicit selection, else the resolved default, else 'default' */
export function getActiveProjectId(): string { return currentProject || resolvedProject || 'default'; }

// One-shot notice when a remembered project vanished and the client fell back to the default
const fallbackListeners: Set<(removedProjectId: string) => void> = new Set();
export function onProjectFallback(cb: (removedProjectId: string) => void): () => void {
  fallbackListeners.add(cb);
  return () => { fallbackListeners.delete(cb); };
}

export function setProject(projectId: string): void {
  if ((projectId || '') !== currentProject) resolvedProject = '';
  currentProject = projectId || '';
  try {
    if (currentProject) localStorage.setItem(PROJECT_STORAGE_KEY, currentProject);
    else localStorage.removeItem(PROJECT_STORAGE_KEY);
  } catch (_) {}
  projectListeners.forEach(cb => cb(currentProject));
}

export function onProjectChange(cb: (projectId: string) => void): () => void {
  projectListeners.add(cb);
  return () => { projectListeners.delete(cb); };
}

/** Builds a broker URL scoped to the selected project */
function apiUrl(pathAndQuery: string, project?: string): string {
  // An explicit project (captured before an await) wins over whatever is selected now
  const target = project !== undefined ? project : currentProject;
  if (!target) return `${API_BASE}${pathAndQuery}`;
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  return `${API_BASE}${pathAndQuery}${sep}project=${encodeURIComponent(target)}`;
}

/** Address of the owner's own crest image for a house on this computer (only used when GET /api/profile says it exists) */
export function crestUrl(house: string): string {
  return `${API_BASE}/api/theme/crest/${encodeURIComponent(house)}`;
}

export function getAuthToken(): string {
  if (typeof window !== 'undefined') {
    const injected = (window as any).__MST_CONFIG__?.authToken;
    if (injected) return injected;
    const stored = localStorage.getItem('mst_auth_token');
    if (stored) return stored;
  }
  return '';
}

export function setAuthToken(token: string): void {
  if (typeof window !== 'undefined') {
    (window as any).__MST_CONFIG__ = Object.assign((window as any).__MST_CONFIG__ || {}, { authToken: token });
    localStorage.setItem('mst_auth_token', token);
  }
}

export function promptNewAuthToken(): void {
  if (typeof window !== 'undefined') {
    const entered = window.prompt('Enter new MAILBOX_AUTH_TOKEN:');
    if (entered && entered.trim()) {
      setAuthToken(entered.trim());
      window.location.reload();
    }
  }
}

export type EventCallback = (eventType: string, data: any) => void;

class ControlCenterClient {
  private ws: WebSocket | null = null;
  private listeners: Set<EventCallback> = new Set();
  private isConnected = false;
  private reconnectTimer: any = null;
  private onConnectionChange: ((connected: boolean) => void) | null = null;

  constructor() {
    this.bootstrapAndConnect();
  }

  private async bootstrapAndConnect() {
    // If running in dev or if injected config is missing, fetch authoritative config from broker
    if (typeof window !== 'undefined' && !(window as any).__MST_CONFIG__?.authToken) {
      try {
        const res = await fetch(`${API_BASE}/api/config`);
        if (res.ok) {
          const cfg = await res.json();
          if (cfg.authToken) {
            setAuthToken(cfg.authToken);
          }
        }
      } catch (_) {}
    }
    // Remote (tunnelled) viewers are not given the token; ask once and remember it locally
    if (typeof window !== 'undefined' && !getAuthToken()) {
      const entered = window.prompt('Enter the MailSocketTactics broker auth token:');
      if (entered && entered.trim()) setAuthToken(entered.trim());
    }
    this.connectWs();
  }

  public setConnectionCallback(cb: (connected: boolean) => void) {
    this.onConnectionChange = cb;
    cb(this.isConnected);
  }

  public subscribe(cb: EventCallback) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private connectWs() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

    try {
      this.ws = new WebSocket(WS_URL);

      this.ws.onopen = () => {
        // Authenticate as Dashboard using dynamic token
        const authPayload = JSON.stringify({
          type: 'AUTH_REQUEST',
          agentId: 'Dashboard',
          token: getAuthToken()
        });
        this.ws?.send(authPayload);
      };

      this.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === 'AUTH_RESPONSE') {
            if (msg.success) {
              this.isConnected = true;
              if (this.onConnectionChange) this.onConnectionChange(true);

              // Subscribe to dashboard events
              this.ws?.send(JSON.stringify({
                type: 'SUBSCRIBE',
                channels: ['dashboard']
              }));
            } else {
              // Authentication rejected by broker (e.g. MAILBOX_AUTH_TOKEN changed in .env)
              this.isConnected = false;
              if (this.onConnectionChange) this.onConnectionChange(false);
              localStorage.removeItem('mst_auth_token');
              if ((window as any).__MST_CONFIG__) {
                delete (window as any).__MST_CONFIG__.authToken;
              }

              // Close socket and stop retrying with the old invalid token
              if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
              this.ws?.close();

              setTimeout(async () => {
                // Try fetching /api/config first (works on localhost)
                try {
                  const res = await fetch(`${API_BASE}/api/config`);
                  if (res.ok) {
                    const cfg = await res.json();
                    if (cfg.authToken) {
                      setAuthToken(cfg.authToken);
                      this.connectWs();
                      return;
                    }
                  }
                } catch (_) {}

                // If remote or /api/config did not disclose token, prompt user for the new token
                const entered = window.prompt('MAILBOX_AUTH_TOKEN was changed or rejected by the broker.\nPlease enter the new MAILBOX_AUTH_TOKEN:');
                if (entered && entered.trim()) {
                  setAuthToken(entered.trim());
                  this.connectWs();
                }
              }, 400);
              return;
            }
          }

          if (msg.type === 'PING') {
            this.ws?.send(JSON.stringify({ type: 'PONG', agentId: 'Dashboard' }));
          }

          if (msg.type === 'DASHBOARD_EVENT') {
            const evProject = msg.data && msg.data.project;
            // Ignore other projects' events, also when the default project is shown without an explicit selection
            const known = [currentProject, resolvedProject].filter(Boolean);
            if (evProject && known.length > 0 && !known.includes(evProject)) return;
            this.listeners.forEach(cb => cb(msg.eventType, msg.data));
          }
        } catch (_) {}
      };

      this.ws.onclose = () => {
        this.isConnected = false;
        if (this.onConnectionChange) this.onConnectionChange(false);
        this.reconnectTimer = setTimeout(() => this.connectWs(), 3000);
      };

      this.ws.onerror = () => {
        this.ws?.close();
      };
    } catch (_) {
      this.reconnectTimer = setTimeout(() => this.connectWs(), 4000);
    }
  }

  public async fetchSnapshot(): Promise<SystemSnapshot> {
    const requestedProject = currentProject;
    const res = await fetch(apiUrl(`/api/snapshot`), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) {
      if (res.status === 401) {
        localStorage.removeItem('mst_auth_token');
      }
      if (res.status === 404 && currentProject) {
        // Only an "Unknown project" answer means the remembered project was removed from config
        const body = await res.text().catch(() => '');
        if (/unknown project/i.test(body)) {
          const removed = currentProject;
          setProject('');
          fallbackListeners.forEach(cb => cb(removed));
          return this.fetchSnapshot();
        }
      }
      throw new Error(`Snapshot request failed with status ${res.status}`);
    }
    const snap: SystemSnapshot = await res.json();
    if (snap && snap.project && snap.project.id && requestedProject === currentProject) setResolvedProject(snap.project.id);
    return snap;
  }

  public async fetchProgress(): Promise<ProgressData> {
    const res = await fetch(apiUrl(`/api/progress?messages=30`), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(res.status === 401 ? 'Unauthorized: token missing or wrong' : `Progress request failed (${res.status})`);
    return res.json();
  }

  public async fetchProjects(): Promise<ProjectsResponse> {
    const res = await fetch(`${API_BASE}/api/projects`, {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`Projects request failed (${res.status})`);
    return res.json();
  }

  /** Creates a project on the broker (no restart needed). Throws with the server's message on refusal. */
  public async createProject(input: CreateProjectInput): Promise<CreateProjectResponse> {
    const res = await fetch(`${API_BASE}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: JSON.stringify(input)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Create project failed (${res.status})`);
    return data;
  }

  public async inspectProjectFolder(folderPath: string): Promise<ProjectInspection> {
    const res = await fetch(`${API_BASE}/api/projects/inspect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: JSON.stringify({ folderPath })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Folder scan failed (${res.status})`);
    return data;
  }

  /** Unlists a project (its files are kept) */
  public async deleteProject(projectId: string): Promise<ProjectsResponse> {
    const res = await fetch(`${API_BASE}/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Remove project failed (${res.status})`);
    return data;
  }

  /** Where each agent keeps its MCP config on the machine running MailSocket, plus the snippets */
  public async fetchAgentSetup(): Promise<AgentSetupResponse> {
    const res = await fetch(`${API_BASE}/api/setup/agents`, {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`Agent setup request failed (${res.status})`);
    return res.json();
  }

  /** Text to paste into an agent chat for a project */
  public async fetchProjectBrief(projectId: string): Promise<string> {
    const res = await fetch(`${API_BASE}/api/projects/brief?project=${encodeURIComponent(projectId)}`, {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`Brief request failed (${res.status})`);
    return (await res.json()).brief;
  }

  public async fetchUsage(): Promise<UsageSummary> {
    const res = await fetch(apiUrl(`/api/usage`), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`Usage request failed with status ${res.status}`);
    return res.json();
  }

  public async updateAgent(id: string, updates: Partial<Agent>): Promise<Agent> {
    const res = await fetch(apiUrl(`/api/agents/${encodeURIComponent(id)}`), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(updates)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Update failed' }));
      throw new Error(err.error || 'Update failed');
    }
    const data = await res.json();
    return data.agent;
  }

  public async testAgent(id: string): Promise<any> {
    const res = await fetch(apiUrl(`/api/agents/${encodeURIComponent(id)}/test`), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    return res.json();
  }

  public async generatePrompt(agentConfig: any): Promise<string> {
    const res = await fetch(apiUrl(`/api/prompt/generate`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(agentConfig)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.prompt !== 'string') throw new Error(data.error || `Prompt generation failed (${res.status})`);
    return data.prompt;
  }

  public async registerAgent(agentData: any): Promise<Agent> {
    const res = await fetch(apiUrl(`/api/agents`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(agentData)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Registration failed' }));
      throw new Error(err.error || 'Registration failed');
    }
    const data = await res.json();
    return data.agent;
  }

  public async retryTask(id: string): Promise<void> {
    const res = await fetch(apiUrl(`/requeue`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ messageId: id })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Retry failed' }));
      throw new Error(err.error || 'Retry failed');
    }
  }

  public async cancelTask(id: string): Promise<void> {
    const res = await fetch(apiUrl(`/api/tasks/${encodeURIComponent(id)}/cancel`), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Cancel failed' }));
      throw new Error(err.error || 'Cancel failed');
    }
  }

  public async postMailboxMessage(as: string, to: string, body: string): Promise<string> {
    const res = await fetch(apiUrl(`/api/mailbox/post`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ as, to, body })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Post failed' }));
      throw new Error(err.error || 'Post failed');
    }
    const data = await res.json();
    return data.output || 'Message posted';
  }

  public async fetchNeedsYou(): Promise<{ project: string; count: number; items: any[] }> {
    const res = await fetch(apiUrl('/api/needs-you'), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  public async fetchBoardMetrics(includeArchived = false): Promise<any> {
    const res = await fetch(apiUrl(`/api/board/metrics?includeArchived=${includeArchived ? 'true' : 'false'}`), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  public async fetchDoctor(): Promise<any> {
    const res = await fetch(apiUrl('/api/doctor'), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  public async fetchMailboxThread(messageId: string): Promise<any> {
    const res = await fetch(apiUrl(`/api/mailbox/thread/${encodeURIComponent(messageId)}`), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  public async fetchMailboxByCard(cardId: string, project?: string): Promise<any> {
    const res = await fetch(apiUrl(`/api/mailbox/by-card/${encodeURIComponent(cardId)}`, project), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  public async fetchSetupAgents(): Promise<any> {
    const res = await fetch(apiUrl('/api/setup/agents'), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  public async setupAgentsAuto(agent?: string): Promise<any> {
    const res = await fetch(apiUrl('/api/setup/agents/apply'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(agent ? { agent } : {})
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Setup failed' }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  public async serviceControl(action: 'start' | 'stop' | 'restart' | 'status', target: 'all' | 'broker' | 'adapters'): Promise<any> {
    const res = await fetch(apiUrl(`/api/service/control`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ action, target })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Service command failed' }));
      throw new Error(err.error || 'Service command failed');
    }
    return res.json();
  }

  public getExportUrl(format: 'json' | 'csv'): string {
    return apiUrl(`/api/logs?format=${format}`);
  }

  public async fetchEmailStatus(): Promise<{ enabled: boolean; hasApiKey?: boolean; ownerEmailMasked?: string }> {
    const res = await fetch(apiUrl(`/api/notify/status`));
    if (!res.ok) return { enabled: false };
    return res.json();
  }

  public async notifyOwner(payload: { subject: string; message: string; urgency?: string; taskReference?: string; senderAgent?: string }): Promise<any> {
    const res = await fetch(apiUrl(`/api/notify/owner`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Notification failed' }));
      throw new Error(err.error || 'Notification failed');
    }
    return res.json();
  }

  // ─── Kanban Board API ─────────────────────────────────────────

  public async fetchBoard(project?: string): Promise<BoardData> {
    const res = await fetch(apiUrl(`/api/board`, project), {
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) throw new Error(`Board fetch failed (${res.status})`);
    return res.json();
  }

  public async createBoardTask(params: {
    title: string;
    description?: string;
    column?: string;
    assignee?: string;
    priority?: string;
    labels?: string[];
    createdBy?: string;
  }, project?: string): Promise<BoardTask> {
    const res = await fetch(apiUrl(`/api/board/tasks`, project), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(params)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Create failed' }));
      throw new Error(err.error || 'Create failed');
    }
    const data = await res.json();
    return data.task;
  }

  public async createBoardTasksBulk(tasks: Array<{
    title: string;
    description?: string;
    column?: string;
    assignee?: string;
    priority?: string;
    labels?: string[];
  }>, createdBy?: string): Promise<BoardTask[]> {
    const res = await fetch(apiUrl(`/api/board/tasks/bulk`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ tasks, createdBy })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Bulk create failed' }));
      throw new Error(err.error || 'Bulk create failed');
    }
    const data = await res.json();
    return data.tasks;
  }

  public async updateBoardTask(taskId: string, updates: Partial<BoardTask> & { updatedBy?: string }, project?: string): Promise<BoardTask> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}`, project), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify(updates)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Update failed' }));
      throw new Error(err.error || 'Update failed');
    }
    const data = await res.json();
    return data.task;
  }

  public async moveBoardTask(taskId: string, column: string, movedBy?: string, project?: string): Promise<BoardTask> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}/move`, project), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ column, movedBy })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Move failed' }));
      throw new Error(err.error || 'Move failed');
    }
    const data = await res.json();
    return data.task;
  }

  public async addBoardTaskComment(taskId: string, text: string, author?: string, project?: string): Promise<BoardComment> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}/comment`, project), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getAuthToken()}`
      },
      body: JSON.stringify({ text, author })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Comment failed' }));
      throw new Error(err.error || 'Comment failed');
    }
    const data = await res.json();
    return data.comment;
  }

  /** Links a Git branch and/or pull request to a card. An empty string unlinks. `hint` is a naming tip or null. */
  public async linkBoardTask(taskId: string, links: { branch?: string; prUrl?: string }, project?: string): Promise<{ task: BoardTask; hint: string | null }> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}/link`, project), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: JSON.stringify(links)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not link the card');
    return { task: data.task, hint: data.hint || null };
  }

  /** Adds proof of work to a card (how it was tested, a commit, a link). The url is optional and must be https. */
  public async addBoardEvidence(taskId: string, evidence: { kind: BoardEvidenceKind; text: string; url?: string }, project?: string): Promise<BoardTask> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}/evidence`, project), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: JSON.stringify(evidence)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not add the evidence');
    return data.task;
  }

  /** Sets (or clears, with '') the project's code folder. Owner only, and only on the computer running MailSocket. */
  public async setProjectWorkingDir(projectId: string, workingDir: string): Promise<{ id: string; workingDir: string | null }> {
    // Same shape as deleteProject: the project id is in the path, so no ?project= is added
    const res = await fetch(`${API_BASE}/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: JSON.stringify({ workingDir })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Could not save the code folder (${res.status})`);
    return data.project;
  }

  // ── App gateway (Apps tab) and the owner buttons in Needs You ──
  private async ownerCall(method: string, path: string, body?: any): Promise<any> {
    const res = await fetch(apiUrl(path), {
      method,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getAuthToken()}` },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Keep the HTTP status on the error so views can tell "not the owner" (403) from other problems
      const err: any = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      // The full answer too (e.g. the 409 "already part of a team" asks the user to confirm)
      err.data = data;
      throw err;
    }
    return data;
  }

  // ── Other computers (per-computer agent keys). Owner only: anyone else gets a 403 error. ──
  /** Every computer key, with online / last seen. `problem` is a plain-language note from the server, if any. */
  public async listAgentKeys(): Promise<AgentKeysResponse> {
    const data = await this.ownerCall('GET', '/api/agent-keys');
    return {
      keys: Array.isArray(data.keys) ? (data.keys as AgentKey[]) : [],
      problem: data.problem || null,
      hostAddress: typeof data.hostAddress === 'string' && data.hostAddress ? data.hostAddress : null
    };
  }
  /** Adds a computer: one key per ticked AI helper. The joinFile comes back once and is never shown again.
   *  hostAddress (optional) is saved as "Address other computers use" before the join text is made. */
  public async addComputer(label: string, agents: string[], hostAddress?: string): Promise<AddComputerResponse> {
    return this.ownerCall('POST', '/api/agent-keys', hostAddress ? { label, agents, hostAddress } : { label, agents });
  }
  /** Replaces one computer key; the old key stops working right away */
  public async newComputerKey(id: string, hostAddress?: string): Promise<NewComputerKeyResponse> {
    return this.ownerCall('POST', `/api/agent-keys/${encodeURIComponent(id)}/rotate`, hostAddress ? { hostAddress } : {});
  }
  /** Saves "Address other computers use" on this computer ("" clears it). Returns the saved address (null when cleared). */
  public async setHostAddress(hostAddress: string): Promise<{ ok: true; hostAddress: string | null }> {
    const data = await this.ownerCall('PUT', '/api/agent-keys/host-address', { hostAddress });
    return { ok: true, hostAddress: typeof data.hostAddress === 'string' && data.hostAddress ? data.hostAddress : null };
  }
  /** Checks whether other computers can reach this computer at its address. check.message says why not. */
  public async checkHostAddress(): Promise<CheckAddressResponse> {
    const data = await this.ownerCall('POST', '/api/agent-keys/check-address', {});
    const check = data && data.check && typeof data.check.ok === 'boolean'
      ? { ok: data.check.ok, message: typeof data.check.message === 'string' ? data.check.message : undefined }
      : { ok: false, message: 'The check did not give an answer. Try again.' };
    return { ok: !!data.ok, hostAddress: typeof data.hostAddress === 'string' && data.hostAddress ? data.hostAddress : null, check };
  }

  /** Turns remote access (zrok) on or off. Owner only, on this computer only.
   *  token is sent only when the owner pasted one; it is never returned or shown.
   *  Turning on answers quickly with status STARTING; the address shows up in the snapshot a few seconds later.
   *  Errors keep err.status and err.data (err.data.needsToken = true when a zrok token is needed). */
  public async setZrok(enabled: boolean, token?: string): Promise<{ ok: true; zrok: NonNullable<SystemSnapshot['zrok']> | null }> {
    const body: { enabled: boolean; token?: string } = { enabled };
    if (enabled && token && token.trim()) body.token = token.trim();
    const data = await this.ownerCall('POST', '/api/zrok', body);
    return { ok: true, zrok: data && data.zrok ? data.zrok : null };
  }

  // ── Team (this computer joins another computer's MailSocket). Owner only, on this computer only. ──
  /** Whether this computer is part of a team. No network call; never returns keys. */
  public async getTeam(): Promise<TeamStatus> {
    const d = await this.ownerCall('GET', '/api/team');
    return { joined: !!d.joined, host: d.host || null, agents: Array.isArray(d.agents) ? d.agents : [], fileProblem: d.fileProblem || null };
  }
  /** Joins with the pasted join text. Errors keep err.status and err.data (409 = needs confirm, 400 = {state, error}). */
  public async joinTeam(text: string, replace = false): Promise<TeamTestResult> {
    return this.ownerCall('POST', '/api/team/join', replace ? { text, replace: true } : { text });
  }
  /** Tests the saved team settings against the host */
  public async testTeam(): Promise<TeamTestResult> {
    return this.ownerCall('POST', '/api/team/test', {});
  }
  /** Leaves the team (deletes this computer's team settings; the key on the host is not revoked) */
  public async leaveTeam(): Promise<void> {
    await this.ownerCall('DELETE', '/api/team');
  }
  /** Joined computer: the host's projects and where their code lives (repo null = not shared) */
  public async getTeamProjects(): Promise<TeamProjectsResponse> {
    const d = await this.ownerCall('GET', '/api/team/projects');
    return {
      ok: !!d.ok,
      joined: !!d.joined,
      projects: Array.isArray(d.projects) ? d.projects : [],
      error: typeof d.error === 'string' ? d.error : undefined
    };
  }
  /** Starts downloading one host project's code with Git into folder. Errors keep the server's words (400/409). */
  public async startTeamClone(projectId: string, folder: string): Promise<TeamClone | null> {
    const d = await this.ownerCall('POST', '/api/team/clone', { projectId, folder });
    return d && d.clone ? (d.clone as TeamClone) : null;
  }
  /** The latest code download on this computer (null = none) */
  public async getTeamClone(): Promise<TeamClone | null> {
    const d = await this.ownerCall('GET', '/api/team/clone');
    return d && d.clone ? (d.clone as TeamClone) : null;
  }
  // ── Join by the host's address (no join text to copy). This computer's broker makes the network calls. ──
  /** Looks up the host: its name and its AI helpers. Errors keep the server's plain words. */
  public async teamLookup(hostUrl: string): Promise<TeamLookupResult> {
    return this.ownerCall('POST', '/api/team/lookup', { hostUrl });
  }
  /** Asks the host to let this computer join. Answers with the code both computers show. */
  public async teamRequest(hostUrl: string, computer: string, agents: string[], replace = false): Promise<TeamRequestCheck> {
    return this.ownerCall('POST', '/api/team/request', { hostUrl, computer, agents, ...(replace ? { replace: true } : {}) });
  }
  /** Checks whether the host approved, said no, or the request ran out. 404 = no request waiting. */
  public async teamRequestCheck(): Promise<TeamRequestCheck> {
    return this.ownerCall('POST', '/api/team/request/check', {});
  }
  /** Host side: computers asking to join this one */
  public async listJoinRequests(): Promise<JoinRequest[]> {
    const data = await this.ownerCall('GET', '/api/join-requests');
    return Array.isArray(data.requests) ? (data.requests as JoinRequest[]) : [];
  }
  /** Host side: lets the computer join (one key per AI helper). 409 = this computer has no address yet. */
  public async approveJoinRequest(id: string): Promise<{ ok: true; keys: { id: string; agent: string }[] }> {
    return this.ownerCall('POST', `/api/join-requests/${encodeURIComponent(id)}/approve`, {});
  }
  /** Host side: says no to the request */
  public async denyJoinRequest(id: string): Promise<void> {
    await this.ownerCall('POST', `/api/join-requests/${encodeURIComponent(id)}/deny`, {});
  }
  public async removeComputer(id: string): Promise<void> {
    await this.ownerCall('DELETE', `/api/agent-keys/${encodeURIComponent(id)}`);
  }

  public async fetchApps(): Promise<{ apps: any[] }> { return this.ownerCall('GET', '/api/apps'); }
  public async createApp(name: string): Promise<{ app: string; token: string }> { return this.ownerCall('POST', '/api/apps', { name }); }
  public async rotateApp(name: string): Promise<{ app: string; token: string }> { return this.ownerCall('POST', `/api/apps/${encodeURIComponent(name)}/rotate`, {}); }
  public async revokeApp(name: string): Promise<any> { return this.ownerCall('POST', `/api/apps/${encodeURIComponent(name)}/revoke`, {}); }
  public async deleteApp(name: string): Promise<any> { return this.ownerCall('DELETE', `/api/apps/${encodeURIComponent(name)}`); }
  public async setAppHeadless(name: string, enabled: boolean): Promise<any> { return this.ownerCall('POST', `/api/apps/${encodeURIComponent(name)}/headless`, { enabled }); }
  public async fetchAppRequestLog(app?: string): Promise<{ requests: any[] }> {
    return this.ownerCall('GET', `/api/app-requests/log${app ? '?app=' + encodeURIComponent(app) : ''}`);
  }
  public async resumeLoop(agentA: string, agentB: string): Promise<any> { return this.ownerCall('POST', '/api/loops/resume', { agentA, agentB }); }
  public async acceptIntegrity(): Promise<any> { return this.ownerCall('POST', '/api/integrity/accept', {}); }

  // ── Profile (house, character, look) and chat. Owner only. ──
  /** This computer's profile plus the houses, each house's cast and the names already taken in this Room */
  /** The owner's own footer quotes (quotes.txt on this computer), or null when there is no such file */
  public async getQuotes(): Promise<string[] | null> {
    const r: any = await this.ownerCall('GET', '/api/theme/quotes');
    return r && Array.isArray(r.quotes) ? r.quotes : null;
  }

  public async getProfile(): Promise<ProfileResponse> {
    const d = await this.ownerCall('GET', '/api/profile');
    return {
      ok: !!d.ok,
      profile: d.profile || null,
      houses: Array.isArray(d.houses) ? d.houses : [],
      cast: d.cast && typeof d.cast === 'object' ? d.cast : {},
      taken: Array.isArray(d.taken) ? d.taken : [],
      crests: d.crests && typeof d.crests === 'object' ? d.crests : {}
    };
  }
  /** Saves house / character / look. A house without a character gets one assigned by the server. */
  public async setProfile(changes: { house?: HouseId; character?: string; theme?: ThemeLook }): Promise<{ ok: true; profile: Profile }> {
    return this.ownerCall('PUT', '/api/profile', changes);
  }
  /** Room and one-to-one messages newer than `since` (message id), plus the Room's members */
  public async getChat(since?: number): Promise<ChatResponse> {
    const q = typeof since === 'number' && since > 0 ? `?since=${encodeURIComponent(String(since))}` : '';
    const d = await this.ownerCall('GET', `/api/chat${q}`);
    return {
      ok: !!d.ok,
      me: typeof d.me === 'string' ? d.me : 'host',
      members: Array.isArray(d.members) ? d.members : [],
      messages: Array.isArray(d.messages) ? d.messages : []
    };
  }
  /** Sends a message to the Room (to omitted) or to one member */
  public async sendChat(text: string, to?: string | null): Promise<{ ok: true; message: ChatMessage }> {
    return this.ownerCall('POST', '/api/chat', to ? { text, to } : { text });
  }

  public async deleteBoardTask(taskId: string, project?: string): Promise<void> {
    const res = await fetch(apiUrl(`/api/board/tasks/${encodeURIComponent(taskId)}`, project), {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${getAuthToken()}` }
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Delete failed' }));
      throw new Error(err.error || 'Delete failed');
    }
  }
}

export const client = new ControlCenterClient();
