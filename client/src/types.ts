/**
 * types.ts
 * Shared data types for MailSocketTactics Control Center
 */

export type AgentStatus = 'connected' | 'idle' | 'working' | 'waiting' | 'degraded' | 'offline' | 'disabled' | 'paused' | 'unknown';

export interface Agent {
  id: string;
  displayName: string;
  partyCode: string;
  vendor: string;
  integrationMethod: 'cli' | 'agentapi' | 'mcp' | 'custom';
  cliCommand?: string;
  cliArgs?: string[];
  conversationId?: string;
  workingDir?: string;
  enabled: boolean;
  paused: boolean;
  onboardingStatus: 'draft' | 'prompt_generated' | 'awaiting_setup' | 'configured' | 'ready' | 'disabled';
  role: string;
  capabilities: string[];
  isCore: boolean;
  createdAt?: string;

  // Live telemetry
  connected: boolean;
  status: AgentStatus;
  lastHeartbeat?: string | null;
  lastSeen?: string | null;
  currentTaskId?: string | null;
  currentTaskTitle?: string | null;
  completedCount: number;
  failedCount: number;
  lastError?: string | null;
}

export type TaskStatus = 'PENDING' | 'CLAIMED' | 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'RETRYABLE_FAILED' | 'DEAD_LETTER' | 'CANCELLED';

export interface Task {
  messageId: string;
  party: string;
  number: number;
  sender: string;
  recipient: string;
  status: TaskStatus;
  claimOwner?: string | null;
  attempts: number;
  maxAttempts: number;
  claimedAt?: number;
  leaseExpiresAt?: number;
  completedAt?: number;
  lastError?: string | null;
  evidence?: {
    workerId: string;
    completedAt: string;
    hash?: string;
  };
}

export interface MailboxMessage {
  id: string;
  party: string;
  number: number;
  sender: string;
  recipientRaw: string;
  timestamp: string;
  rawHeader?: string;
  /** Exact heading line from the mailbox file (broker or tel format) */
  headerLine?: string;
  /** STATUS column of tel-format headings (OPEN, ACK, REVIEW, ...) */
  status?: string;
  body: string;
}

export interface ActivityEvent {
  id: string;
  timestamp: string;
  sequence: number;
  level: 'INFO' | 'WARN' | 'ERROR';
  type: string;
  agentId?: string | null;
  messageId?: string | null;
  details?: any;
  summary: string;
}

/** One project served by the broker (GET /api/projects, snapshot.projects) */
export interface ProjectSummary {
  id: string;
  name: string;
  isDefault: boolean;
  /** True for the stand-in shown before any real project exists (first run) */
  placeholder?: boolean;
  mailboxPath: string | null;
  exists: boolean;
  headerFormat: 'broker' | 'tel' | string;
  watcherRunning: boolean;
  watcherError?: string | null;
  taskCounts: { pending: number; running: number; completed: number; deadLetters: number };
  /** Stable project id that survives renames; shown only on the details line */
  uuid?: string | null;
  /** Set when this project was copied in from somewhere else (shows a small "copy" badge) */
  importedAt?: string | null;
}

/** One AI helper on another computer (GET /api/agent-keys). `id` is the name messages go to, e.g. "Claude-Officelaptop". */
export interface AgentKey {
  id: string;
  /** The AI helper type, e.g. "Claude" */
  agent: string;
  /** What the owner calls that computer, e.g. "Office laptop" */
  label: string;
  createdAt: string;
  rotatedAt: string | null;
  /** Seen in the last 2 minutes */
  online: boolean;
  lastSeenAt: string | null;
}

export interface AgentKeysResponse {
  keys: AgentKey[];
  problem: string | null;
  /** The address other computers use to reach this host (zrok address or the saved one); null when not set yet */
  hostAddress: string | null;
}

/** Answer to "Add a computer". joinFile is the remote.json text, shown only once. */
export interface AddComputerResponse {
  ok: true;
  computer: string;
  keys: { id: string; agent: string }[];
  joinFile: string;
  hostAddressKnown: boolean;
  /** helpers whose keys are in joinFile */
  agents?: string[];
  /** Whether other computers can reach this computer at the saved address (message says why not) */
  addressCheck?: AddressCheck;
}

/** Result of checking "This computer's address" (POST /api/agent-keys/check-address) */
export interface AddressCheck {
  ok: boolean;
  message?: string;
}

export interface CheckAddressResponse {
  ok: boolean;
  hostAddress: string | null;
  check: AddressCheck;
}

/** One of the host's projects, seen from a joined computer (GET /api/team/projects). repo = where its code lives, or null. */
export interface TeamProject {
  id: string;
  name: string;
  repo: string | null;
}

export interface TeamProjectsResponse {
  ok: boolean;
  joined: boolean;
  projects: TeamProject[];
  error?: string;
}

/** Getting a project's code onto this computer with Git (GET/POST /api/team/clone) */
export interface TeamClone {
  state: 'running' | 'done' | 'failed';
  project: string;
  folder: string;
  repo: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

/** Answer to "New key" for one computer key */
export interface NewComputerKeyResponse {
  ok: true;
  id: string;
  joinFile: string;
  hostAddressKnown: boolean;
  agents?: string[];
}

/** This computer's team (GET /api/team). Never holds keys or the full address. */
export interface TeamStatus {
  joined: boolean;
  /** The host's "name:port", e.g. "office-pc.tailnet.ts.net" */
  host: string | null;
  /** AI helpers that use the team on this computer */
  agents: string[];
  /** Plain-language note when the team settings file is damaged */
  fileProblem?: string | null;
}

export type TeamTestState = 'connected' | 'unreachable' | 'key_refused' | 'host_too_old' | 'project_replaced' | 'error';

/** Answer to Join / Test connection (POST /api/team/join and /api/team/test) */
export interface TeamTestResult {
  ok?: boolean;
  state: TeamTestState;
  host: string | null;
  version?: string | null;
  agents: { agent: string; connectedAs: string | null; ok: boolean; error: string | null }[];
  /** Names of projects the host replaced or removed */
  replaced: string[];
}

/** Answer to Look up (POST /api/team/lookup): the host's name and its AI helpers */
export interface TeamLookupResult {
  ok: true;
  host: string;
  name: string;
  agents: string[];
  version?: string | null;
}

/** Where an "Ask to join" request stands (POST /api/team/request and /api/team/request/check) */
export type TeamRequestCheck =
  | { ok: true; state: 'pending'; code: string; name?: string }
  | { ok: true; state: 'denied' }
  | { ok: true; state: 'expired' }
  | ({ ok: true; state: 'joined'; testState?: TeamTestState } & Omit<TeamTestResult, 'ok' | 'state'>);

/** A computer asking to join this one (GET /api/join-requests). Never holds keys. */
export interface JoinRequest {
  id: string;
  computer: string;
  agents: string[];
  /** 4-digit code the other computer also shows */
  code: string;
  createdAt: string;
}

export interface CreateProjectInput {
  name: string;
  id?: string;
  headerFormat?: 'tel' | 'broker';
  /** Advanced: custom locations on the machine running MailSocket */
  mailboxPath?: string;
  docsDir?: string;
  workingDir?: string;
  statePath?: string;
  boardPath?: string;
  welcome?: boolean;
}

export interface ProjectInspection {
  folder: string;
  suggestedName: string;
  headerFormat: 'tel' | 'broker' | string;
  detected: boolean;
  mailbox: { path: string; messageCount: number | null; format: string; candidates: string[] } | null;
  board: { path: string; taskCount: number | null; candidates: string[] } | null;
  progress: { files: string[]; statePath: string | null; stateCount: number | null };
  sourceConfig: { path: string; projectIds: string[] } | null;
}

export interface CreateProjectResponse {
  success: boolean;
  project: ProjectSummary;
  createdMailbox: boolean;
  welcomePosted: boolean;
  welcomeError?: string | null;
  /** Text to paste into an agent chat to bring it into the project */
  brief: string;
}

export interface AgentConfigFile {
  path: string;
  exists: boolean;
  installed: boolean;
  invalid: boolean;
}

export interface AgentSetupInfo {
  key: string;
  agent: string;
  label: string;
  format: 'json' | 'toml';
  files: AgentConfigFile[];
  snippet: string;
}

export interface AgentSetupResponse {
  projectRoot: string;
  setupCommand: string;
  claudeCodeCommand: string;
  agents: AgentSetupInfo[];
}

export interface ProjectsResponse {
  defaultProject: string;
  projects: ProjectSummary[];
}

export interface SystemSnapshot {
  timestamp: string;
  /** MailSocket version running on this computer, e.g. "1.2.2" */
  appVersion?: string;
  /** Project this snapshot is scoped to */
  project?: { id: string; name: string; isDefault: boolean; headerFormat: string };
  defaultProject?: string;
  projects?: ProjectSummary[];
  broker: {
    status: 'UP' | 'DOWN';
    host: string;
    port: number;
    httpPort: number;
    /** The ports asked for; they differ from port/httpPort when a preferred port was busy and the broker moved. */
    preferredPort?: number;
    preferredHttpPort?: number;
    uptimeSeconds: number;
    startTime: string;
    metrics: {
      connectionsAccepted: number;
      authFailures: number;
      notificationsSent: number;
      acksReceived: number;
      renewalsReceived: number;
      retriesTriggered: number;
      deadLettersCount: number;
    };
    lastError?: string | null;
  };
  zrok?: {
    enabled: boolean;
    status: 'CONNECTED' | 'DISCONNECTED' | 'ERROR' | 'STARTING' | 'DISABLED';
    publicUrl: string | null;
    target?: string;
    tokenConfigured?: boolean;
    tokenMasked?: string | null;
    /** true when this computer's zrok is already signed in (no token needed to turn it on) */
    signedIn?: boolean;
    lastError?: string | null;
  };
  services: {
    brokerRunning: boolean;
    watcherRunning: boolean;
    watcherPath?: string | null;
    stateStoreHealthy: boolean;
  };
  mailbox: {
    path?: string | null;
    exists: boolean;
    headerFormat?: string;
    mutexName?: string | null;
    totalMessages: number;
    messages: MailboxMessage[];
  };
  agents: Agent[];
  tasks: {
    all: Task[];
    deadLetters: Task[];
    pendingCount: number;
    runningCount: number;
    completedCount: number;
    failedCount: number;
    deadLetterCount: number;
    stalledCount?: number;
    stalledMessages?: Array<{
      messageId: string;
      project: string | null;
      agentId: string;
      sender: string;
      recipient: string;
      deliveredAt: number | null;
      stalledAt: number | null;
    }>;
  };
  logs: ActivityEvent[];
  usage?: UsageSummary | null;
  board?: BoardData | null;
  needsYouCount?: number;
  /** Branches and pull requests for this project's cards (Phase 4) */
  git?: GitSignals | null;
  /** Set when this computer has joined another computer's team (no keys, no full address) */
  team?: {
    joined: boolean;
    host: string | null;
    agents: string[];
    /** true when the team settings file exists but cannot be used (joined is false then) */
    damaged?: boolean;
  } | null;
  /** This computer's person (house, character, look). null = not chosen yet (the first-run "Which house?" dialog shows). */
  profile?: Profile | null;
}

// ─── Houses, characters and chat ─────────────────────────────────

export type HouseId = 'gryffindor' | 'slytherin' | 'ravenclaw' | 'hufflepuff';
export type ThemeLook = 'default' | 'hogwarts';

export interface House {
  id: HouseId;
  name: string;
  animal: string;
  colors: { primary: string; accent: string };
  founder: string;
  traits: string;
}

export interface CastMember {
  name: string;
  role: 'Student' | 'Professor' | 'Founder' | 'Ghost' | 'Alumnus' | string;
}

export interface Profile {
  house: HouseId;
  character: string;
  theme: ThemeLook;
}

export interface ProfileResponse {
  ok: boolean;
  profile: Profile | null;
  houses: House[];
  cast: Partial<Record<HouseId, CastMember[]>>;
  /** Character names already used by someone in this Room */
  taken: string[];
  /** Houses that have the owner's own crest image on this computer (served at /api/theme/crest/<house>) */
  crests?: Partial<Record<HouseId, boolean>>;
}

export interface ChatMember {
  member: string;
  name: string;
  house: HouseId | null;
  character: string | null;
  label: string;
  online: boolean;
}

export interface ChatMessage {
  id: number;
  at: string;
  from: string;
  fromName: string;
  fromHouse: HouseId | null;
  /** null = the Room (everyone) */
  to: string | null;
  text: string;
}

export interface ChatResponse {
  ok: boolean;
  me: string;
  members: ChatMember[];
  messages: ChatMessage[];
}

// ─── Kanban Board Types ───────────────────────────────────────────

export type BoardColumn = 'backlog' | 'todo' | 'in-progress' | 'review' | 'done';
export type BoardPriority = 'low' | 'medium' | 'high' | 'critical';

export interface BoardComment {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface BoardHistoryEntry {
  action: string;
  by: string;
  at: string;
  detail: string;
}

export interface BoardTask {
  id: string;
  title: string;
  description: string;
  column: BoardColumn;
  assignee: string | null;
  priority: BoardPriority;
  labels: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  comments: BoardComment[];
  history: BoardHistoryEntry[];
  /** Git branch linked to this card (null = unlinked). Older cards do not have it. */
  branch?: string | null;
  /** Linked pull request, e.g. https://github.com/owner/repo/pull/42 */
  prUrl?: string | null;
  /** Proof the work is done (how it was tested, a commit, a link) */
  evidence?: BoardEvidence[];
}

export type BoardEvidenceKind = 'test' | 'pr' | 'commit' | 'note' | 'link';

export interface BoardEvidence {
  kind: BoardEvidenceKind;
  text: string;
  url?: string;
  by: string;
  at: string;
}

/** Pull request facts read by the broker with the GitHub app 'gh' (kept in memory only) */
export interface GitPrInfo {
  url: string;
  number: number;
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  reviewDecision?: string | null;
}

/** What the broker found in the project's code folder for one card */
export interface GitCardSignal {
  branch: string | null;
  /** 'linked' = set by an agent or the owner, 'found' = found by the card id in the branch name */
  source: 'linked' | 'found';
  exists: boolean;
  merged: boolean;
  /** merged into main AND it had commits of its own (a branch just cut from main is "merged" but has no work) */
  mergedWork?: boolean;
  /** Unix seconds or an ISO date, whichever the broker sends */
  lastCommitAt: number | string | null;
  pr: GitPrInfo | null;
}

/** snapshot.git: the broker's last check of the code folder (null when git checks are off) */
export interface GitSignals {
  at: number | string | null;
  ok: boolean;
  /** Plain sentence explaining why branches are not shown (when ok is false) */
  reason: string | null;
  /** Main branch name, e.g. origin/main */
  base: string | null;
  gh: 'ok' | 'missing' | 'unavailable' | 'off' | 'unknown';
  cards: Record<string, GitCardSignal>;
}

export interface BoardData {
  columns: BoardColumn[];
  tasks: BoardTask[];
  taskCount: number;
}

export interface QuotaItem {
  state: 'Available' | 'Estimated' | 'Unavailable' | 'Stale';
  value: string | number | null;
  resetTime?: string | null;
  note: string;
}

export interface AgentQuota {
  agentId: string;
  displayName: string;
  vendor: string;
  tier: string;
  fiveHourQuota: QuotaItem;
  weeklyQuota: QuotaItem;
  taskMetrics: {
    state: 'Available' | 'Estimated' | 'Unavailable' | 'Stale';
    tasksExecuted: number;
    totalComputeMs: number;
    estimatedTokens: number;
    lastActiveAt?: string | null;
    source: string;
    confidence: string;
  };
}

export interface UsageSummary {
  timestamp: string;
  quotas: AgentQuota[];
  aggregated: {
    totalTasks: number;
    totalComputeDurationMs: number;
    totalEstimatedTokens: number;
  };
}

export type TaskBucket = 'done' | 'built' | 'doing' | 'blocked' | 'todo' | 'other';

export interface ProgressTask {
  id: string;
  title: string;
  owner: string;
  status: TaskBucket;
  statusText: string;
}

export interface ProgressData {
  generatedAt: string;
  docsAvailable: boolean;
  docsFolder: string | null;
  tasksUpdated: string | null;
  whole: { area: string; rows: string; done: string; percent: number | null; percentText: string; state: string } | null;
  areas: Array<{ area: string; rows: string; done: string; percent: number | null; percentText: string; state: string }>;
  remaining: string[];
  sections: Array<{ name: string; tasks: ProgressTask[]; counts: Record<TaskBucket, number> }>;
  counts: Record<TaskBucket, number>;
  totalTasks: number;
  knownIssues: { open: number; closed: number; total: number; recentOpen: Array<{ id: string; area: string; text: string; status: string }> };
  state: { heading: string | null; bullets: string[] };
  conversation: {
    total: number;
    lastBySender: Record<string, { id: string; timestamp: string }>;
    recent: Array<{ id: string; sender: string; recipient: string; timestamp: string; task: string; status: string; nextAction: string }>;
  };
  docs: Array<{ name: string; mtime: string | null; sizeKb: number | null; exists: boolean }>;
}
