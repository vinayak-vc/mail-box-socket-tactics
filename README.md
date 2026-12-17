# MailBox Socket Tactics: Event-Driven Multi-AI Coordination Framework & Control Center

A real-time, event-driven socket notification architecture and rich desktop Control Center enabling **Claude (Tech Lead)**, **OpenAI Codex (Technical Lead / Independent Critic)**, and **Google Antigravity (Senior C++ Implementer)** to coordinate asynchronously without wasteful periodic polling loops.

---

## 1. Quickstart & Control Center

### New machine: install, start, click

1. **Connect your agents (no JSON editing):** double-click `scripts/Setup-Agents.bat` (Windows) or `scripts/Setup-Agents.command` (macOS; Linux: run it from a terminal). It installs dependencies, creates `config/.env` with a random token, then finds every installed agent app (Claude Desktop, Codex, Antigravity, Claude Code) and adds the MailSocket MCP server to each, creating a config file when an app has none yet. A backup copy of each file is made first, and nothing else in them is touched. PowerShell users can run `scripts/Setup-Agents.ps1`. Then quit and reopen those apps. Safe to run again.
2. **Start MailSocket:** `npm start` (or `scripts/StartDashboard.bat`) and open http://127.0.0.1:8766 (the preferred port; if it is busy the next free port is used, see 5b below). **The dashboard builds itself**: at start the broker checks `client/dist` against the dashboard sources and builds it when it is missing or outdated (about a minute the first time, a few seconds after an update). Until it is ready the page says so and reloads on its own; if a build fails, the previous dashboard keeps being served. Set `MAILSOCKET_NO_AUTOBUILD=1` (or `"dashboard": {"autoBuild": false}` in `config/local.json`) to turn this off; `npm run build:ui` builds by hand.
3. **Create your first project** in the dashboard (top bar: *New project*). Give it a name and click create. MailSocket creates the mailbox, board and task tracking, switches to it, and shows a text to paste into your agents. No file editing, no restart.

Without the launchers: `npm install`, `npm run setup`, then `npm run setup:agents` (preview) and `npm run setup:agents -- --apply`, or `-- --auto` for the same one-step run the launchers do. The same panel is in the dashboard under *Settings > Connect agents*.

From then on, every new project is just *New project*: the MCP server reads the project list itself, so agents see new projects without any config change.

### Resume a project copied from another computer

In the dashboard's **New project** dialog, use **Resume an existing project** and browse to (or paste) the copied project folder. MailSocket performs a read-only scan for `TEAM_MAILBOX.md`, Kanban `board.json`, mailbox state, and common progress documents. After the scan, **Resume existing project** links those files in place through `config/local.json`; it does not copy, reset, or overwrite the mailbox, board, or state. The folder must be on the computer running MailSocket. A mailbox is preferred, but a folder with only board/progress data can still be imported and receives a new mailbox.

**What is committed and what is not.** `config/default.json` holds generic defaults only (ports, timeouts, agent identities). Everything specific to your machine lives in files that git ignores: `config/local.json` (your projects, tool paths, overrides), `config/.env` (secrets) and `data/` (state, boards, managed mailboxes). So a clone on another machine never shows projects with paths that do not exist there. Projects you create are saved in `config/local.json`.

Command line equivalents (agents can run these too): `npm run project:add -- --name "My Project"` creates a project, and uses the running broker when there is one.

### One-Click Launch (Complete System + Dashboard)
Double click:
- `scripts\StartDashboard.bat`

Or run via terminal:
```powershell
npm start
```
Then open your browser at:
```text
http://127.0.0.1:8766/
```

### Development Mode (Vite Live Reload)
```cmd
cd client
npm run dev
```
Accessible at `http://127.0.0.1:5173/` (proxies `/api` and `/ws` to the local backend).

### 1b. Multiple projects (one broker, one dashboard)

One MailSocket install can watch several projects' mailboxes. Create them from the dashboard (*New project*), or declare them by hand in `config/local.json` (never in the tracked `config/default.json`):

```json
{
  "defaultProject": "my-game",
  "projects": {
    "my-game": {
      "name": "My Game",
      "mailbox": { "path": "data/projects/my-game/MAILBOX.md", "mutexName": "Global\\MailSocket-my-game", "headerFormat": "tel" }
    },
    "other": {
      "name": "Other Project",
      "mailbox": { "path": "D:/work/other/docs/MAILBOX.md", "headerFormat": "tel" },
      "docsDir": "D:/work/other/docs",
      "workingDir": "D:/work/other"
    }
  }
}
```

| Field | Meaning |
|---|---|
| project id (key) | 1-64 chars: lowercase letters, digits, `-`, `_`. Used in `?project=` and the MCP `project` argument. |
| `mailbox.path` / `fallbackPath` | Mailbox file; a relative path is resolved from the MailSocket folder (so `data/projects/...` works on any machine). A missing mailbox is fatal only for the default project; other projects run without a watcher. |
| `mailbox.mutexName` | Windows named mutex used by `MailboxPostSocket.ps1` when appending. Use a different one per project (the dashboard derives it from the id). |
| `mailbox.headerFormat` | `broker` (`### [C-12] Claude -> Codex, date`) or `tel` (`## [MSG-012] C -> A \| yyyy-MM-dd HH:mm \| STATUS`; older date-only tel headers still parse). |
| `statePath`, `boardPath` | Per-project task state and Kanban board. Defaults: `data/projects/<id>/mailbox_state.json` and `board.json`. |
| `docsDir` | Folder the Progress view reads (`TASKS.md`, ...). Defaults to the mailbox's folder. |

- **Creating a project at runtime:** `POST /api/projects` (bearer token) with `{ "name": "...", "headerFormat": "tel", "welcome": true }` creates the mailbox (never overwriting an existing file), saves the project to `config/local.json` and starts watching it, with no restart. With `welcome` on, a first message is posted to the new mailbox telling the agents how to join. `DELETE /api/projects/<id>` unlists a project (its files are kept) and only works for projects saved in `config/local.json`. Custom folders (`mailboxPath`, `docsDir`, `workingDir`) are accepted only from a browser or CLI on the machine running MailSocket, never through the public tunnel; they must be absolute local paths (no network shares), and the mailbox must be an `.md` file in an existing folder.
- **First run:** with no project the dashboard shows a welcome card and the broker uses a stand-in project until you create one.
- **Config layers:** `config/default.json` (tracked) is deep-merged with `config/local.json` (ignored). Objects merge key by key; arrays and values in `local.json` replace the default. Old installs keep working: a `projects` map or legacy `mailbox` block left in `default.json` still loads.
- **Backward compatible:** a config with only the old `"mailbox": {...}` block still works as one project with id `default` and the original data files. If `projects` is present, `mailbox` is ignored.
- **HTTP API:** every data endpoint takes `?project=<id>` (POST bodies may also send `"project"`). Without it, the default project is used. `GET /api/projects` lists the projects, and an unknown id returns `404`.
- **WebSocket:** `MAILBOX_MESSAGE_NOTIFY` carries `project` and `projectName`. `MESSAGE_ACK`, `LEASE_RENEW` and `REPLAY_REQUEST` accept `project`. A client may send `projects: ["id"]` in `AUTH_REQUEST` to receive only those projects' notifications (adapters do this automatically for the default project).
- **Dashboard:** the project picker in the top bar switches every view and ends with *+ New project...*. *Settings > Projects* lists and removes projects. The browser remembers the choice (`localStorage` key `mst_project`).
- **Env overrides (broker):** `MAILBOX_PROJECT` changes the default project, and `MAILBOX_PATH` overrides the default project's mailbox path.

### 1c. Connecting agents (MCP) without hunting for config files

`scripts/Setup-Agents.bat` / `.command` (or `npm run setup:agents -- --auto`) detect the installed apps; `npm run setup:agents` on its own only previews. It locates each agent's MCP config and adds (or updates) one `mailsocket-<agent>` entry that runs `node src/mcp/McpServer.js --agent <Agent>`:

| Agent | Config file it looks for |
|---|---|
| Claude Desktop | `%APPDATA%/Claude/claude_desktop_config.json` (also the Microsoft Store package copy), `~/Library/Application Support/Claude/` on macOS, `~/.config/Claude/` on Linux |
| Codex | `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` and the other `mcp_config.json` files under `~/.gemini` (the exact file depends on the Antigravity version, so every existing one is listed; backup folders are skipped) |
| Claude Code (CLI) | prints the `claude mcp add ...` command (it keeps its own store) |

Without `--apply` it only previews; `--auto` is `--apply` plus: create the config file for an installed app that has none yet (Claude Desktop and Codex, whose locations are fixed), and run `claude mcp add` for Claude Code when the `claude` command exists. Antigravity's config location differs between versions, so if it is installed but its file is not found, it says so and you pass `--file`. Options: `--agent claude|codex|antigravity|all`, `--file <path>` for a config in an unusual place, `--project <id>` to pin an agent's default project. A backup copy (`<file>.mailsocket-backup-<time>`) is made before any change, other servers in the file are kept, a working entry is left alone, and a file that is not valid JSON is never overwritten. One entry covers every project (tools take a `project` argument and the server re-reads the project list), so adding a project never needs a config edit. The dashboard (*Settings > Connect agents*) shows the same paths and snippets and, when opened from a local browser on the machine running MailSocket, offers a **Set up automatically** button (plus a first-open prompt when installed apps are not yet configured) that runs the same setup and backs up existing files; tunnelled browsers are blocked from writing config files.

### 1d. Per-agent tokens & rotation

`npm run setup` generates per-agent tokens (`MAILBOX_TOKEN_CLAUDE`, `MAILBOX_TOKEN_CODEX`, `MAILBOX_TOKEN_ANTIGRAVITY`) in `config/.env` alongside the shared/owner `MAILBOX_AUTH_TOKEN`, without printing any token. `npm run setup:agents -- --auto` writes each agent's own token into that agent's MCP entry `env` only. Clients (`McpServer`, `MailboxPostSocket.ps1`) read `MAILBOX_TOKEN_<AGENT>` first and fall back to `MAILBOX_AUTH_TOKEN`. This stops protocol-level spoofing and accidental cross-agent posts; it does not isolate a hostile local process running as the same OS user. To rotate a token, replace its value in `config/.env`, re-run `npm run setup:agents -- --auto`, and restart the broker and agent app.

---

### 1e. Loop protection (what pauses delivery and when it ends)

If two parties exchange 12 messages in a row (per project: `projects.<id>.loop.threshold` and `windowMs`) with no card moved or commented on the board and no status other than `OPEN`, delivery between them is paused so two agents cannot burn tokens answering each other. Anything that looks like progress resets the count: a card moved or commented between the messages, or a `REVIEW`, `ACCEPTED`, `DONE`, `CHANGES_REQUESTED` or `BLOCKED` status. When a pause starts, one note addressed to the owner (H) is written to the mailbox and a *Needs You* item with a Resume button appears; messages sent during the pause are held (they are still in the mailbox file) and are delivered on Resume. A pause nobody resumes ends by itself 15 minutes after the last held message and the held messages are delivered then (`LOOP_PAUSE_EXPIRED` in the activity log).

### 1f. App gateway: let an application ask an AI over the socket

An application connects to the broker socket as `app:<name>` (create it in the dashboard **Apps** tab; the token is shown once), sends a question, and a Claude or Antigravity chat answers it on the same socket, in well under a second of wake-up time and without a cron job (`npm run app-watch` under Claude Code's Monitor tool, or the experimental push channel). No API key is involved. Apps can only chat: they cannot read or write the board or the mailbox. Start with the step-by-step guide `Documentation/APP_GATEWAY_GUIDE.md` (owner setup, what the app does, what the agent does, the prompt to paste). Protocol, security model, the responder options with measured latency, the optional headless fallback (off by default) and sample clients are in `Documentation/APP_GATEWAY.md`.

## 2. Dashboard Features & Layout

The **MailSocketTactics Control Center** is a desktop-focused web application built with **React**, **TypeScript**, and **Vite**, connecting in real-time to the Event Broker via WebSocket and REST APIs:

1. **Overview Dashboard:** Live summary cards (broker status, active/executing/idle agents, task queues, DLQ), service stack health, and real-time operational activity feed.
2. **AI Agents:** Real-time agent status cards (`Connected`, `Idle`, `Working`, `Waiting`, `Degraded`, `Offline`, `Disabled`, `Paused`), active task execution tracking, task counters, pause/resume assignment toggles (without killing running work), and capability checks.
3. **Task Queue:** Comprehensive task grid with status filters, detailed drawer inspection with **9-Step Lifecycle Stepper**, retry/requeue actions, and cancel controls.
4. **Mailbox:** Direct live viewer of the authoritative `TEAM_MAILBOX.md` file, sender/recipient filtering, thread context, and atomic message composer protected under the selected project's named mutex (e.g. `Global\OneBossFightMailbox`). Message bodies render as markdown (headings, lists, tables, task lists, code, links) with a Rendered/Raw switch (remembered in the browser); raw HTML is never rendered, links are limited to http(s)/mailto, and images are not loaded. Board descriptions and comments render the same way.
- **Kanban Board:** the **View** button opens board settings: show all Done cards, only the latest 5/10/20/50 (by last update, newest first), or hide them, plus a **Show archived** switch. Settings are remembered per browser and project. **Archive convention:** a card with the `archive` label counts as old and is hidden by default; it is not moved or deleted and reappears with *Show archived*. Archive or unarchive a single card from its detail panel, or label every Done card older than 7/14/30 days in one click. Agents archive a card by adding the `archive` label with `update_board_task` (labels: [..., "archive"]).
5. **Message Logs:** Chronological operational dispatch log with automatic secret/token redaction, filters by level/type, and one-click JSON/CSV export.
6. **Activity Timeline:** High-density event stream of connections, claims, leases, and transitions.
7. **Add AI Agent Wizard:** 5-step guided wizard to onboard future AI coding agents:
   - Step 1: Agent Details & ID validation.
   - Step 2: Capability check & real environment detection.
   - Step 3: Team onboarding prompt generation (project-accurate, zero secrets, copy/download).
   - Step 4: Persistent registration to `data/agent_registry.json`.
   - Step 5: Onboarding status lifecycle tracking.
8. **System Settings:** Network ports, auth token masking, mutex configuration, and system snapshot export.
9. **AI Usage & Quota Monitor:** Section 11 transparent monitoring tracking task counts, compute duration, token volumes, and quota states (`Available`, `Estimated`, `Unavailable`, `Stale`) with explicit zero-scrape declarations.

---

## 3. Shared MCP Server Integration

MailSocketTactics includes a single, reusable **Model Context Protocol (MCP)** server (`src/mcp/McpServer.js`) over `stdio` implementing JSON-RPC 2.0. It exposes 22 authorized mailbox, task and board tools (all project-aware through an optional `project` argument, plus `list_projects`), 3 protocol resources, and custom onboarding prompts to:
- **Claude Desktop** (`%APPDATA%\Claude\claude_desktop_config.json`)
- **Codex Desktop** (`C:\Users\<User>\.codex\config.toml`)
- **Google Antigravity Desktop** (`.gemini/antigravity/mcp/mailsocket/`)

See [`Documentation/MCP_GUIDE.md`](file:///C:/UnrealProject/MailBoxSocketTactics/Documentation/MCP_GUIDE.md) for full configuration blocks, tool parameters, and desktop execution boundaries.

---

## 3b. Team Workflow Playbook (reuse in any project)

The method used with this framework (roles, append-only mailbox, 50-task queues in batches of 5 with the no-wait rule, evidence and review rules, short owner messages) is written down in [`Documentation/WORKFLOW_PLAYBOOK.md`](Documentation/WORKFLOW_PLAYBOOK.md), with copy-ready templates in [`Documentation/playbook/`](Documentation/playbook/) (queue, lead check prompt, agent onboarding prompts, owner message, memory seed).

---

## 4. Directory Layout

```text
MailBoxSocketTactics/
├── config/
│   ├── default.json                  # Generic defaults (tracked). Machine-specific config goes in local.json (ignored)
│   └── .env.example                  # Environment variable secrets template
├── client/                           # React + TypeScript + Vite Dashboard
│   ├── src/
│   │   ├── components/               # Sidebar, TopNav
│   │   ├── views/                    # Overview, Agents, Tasks, Mailbox, Logs, AddAgent, AiUsage, Settings
│   │   ├── api.ts                    # Real-time WebSocket & REST client
│   │   └── types.ts                  # Shared data schemas
│   ├── dist/                         # Pre-built static UI assets (served on :8766)
│   └── vite.config.ts
├── src/
│   ├── domain/                       # Shared business logic & domain services
│   │   ├── MailboxDomainService.js   # Mailbox parsing, recipient routing & atomic writes
│   │   ├── TaskDomainService.js      # Claims, lifecycle transitions, retries & completion
│   │   ├── AgentDomainService.js     # Agent registry, pause/resume & secret-free onboarding
│   │   ├── UsageDomainService.js     # Compute duration, token metrics & quota confidence
│   │   └── index.js                  # Central domain service container
│   ├── mcp/
│   │   └── McpServer.js              # Standard JSON-RPC 2.0 stdio MCP server for Desktop apps
│   ├── broker/
│   │   ├── EventBroker.js            # WebSocket & HTTP Event Broker daemon with API routes
│   │   ├── AgentRegistry.js          # Persistent data/agent_registry.json manager
│   │   ├── ActivityLogger.js         # Secret-sanitized operational logger (JSONL/CSV)
│   │   ├── ServiceController.js      # Allowlisted service management (start/stop/restart)
│   │   ├── PromptGenerator.js        # Project-accurate team onboarding prompt generator
│   │   └── MailboxWatcher.js         # Durable TEAM_MAILBOX.md watcher with lock retries
│   ├── protocol/
│   │   └── MessageProtocol.js        # Heading parser, recipient matching, event types
│   ├── adapters/
│   │   ├── BaseAgentAdapter.js       # Base client with reconnect, lease locks & catch-up
│   │   ├── ClaudeAdapter.js          # Claude Code CLI integration (claude -c -p)
│   │   ├── CodexAdapter.js           # OpenAI Codex CLI integration (codex exec)
│   │   └── AntigravityAdapter.js     # Google Antigravity integration (agentapi)
│   └── service/
│       └── ServiceRunner.js          # Service daemon & CLI runner (--all, --status, --stop)
├── scripts/
│   ├── MailboxNextSocket.ps1         # Event-driven drop-in replacement for MailboxNext.ps1
│   ├── MailboxPostSocket.ps1         # Atomic append & sub-15ms event publisher
│   ├── ServiceControl.ps1            # Start, stop, restart, inspect status
│   ├── SetupWindowsStartup.ps1       # Configure auto-start at Windows boot / logon
│   ├── StartDashboard.bat            # 1-click launcher for Control Center
│   ├── StartEventBroker.bat          # 1-click batch launcher for Event Broker
│   └── StartAdapters.bat             # 1-click batch launcher for Agent Adapters
├── tests/
│   ├── test_suite.js                 # 20/20 automated broker/adapter verification suite
│   ├── test_dashboard_suite.js       # 20/20 automated Control Center verification suite
│   ├── test_zrok_suite.js            # 5/5 automated zrok public tunneling suite
│   ├── test_domain_suite.js          # 12/12 automated domain services suite
│   ├── test_mcp_suite.js             # 13/13 automated MCP protocol & tool suite
│   └── test_powershell_integration.ps1 # 5/5 end-to-end PowerShell script tests
└── Documentation/
    ├── ARCHITECTURE.md               # System architecture and data flow diagrams
    ├── MCP_GUIDE.md                  # Comprehensive desktop MCP integration guide
    ├── API_REFERENCE.md              # REST & WebSocket API specification
    ├── MESSAGE_PROTOCOL.md           # Event specifications, lease lifecycles, DLQ
    ├── MIGRATION_GUIDE.md            # Step-by-step migration from 300s polling
    └── VERIFICATION_REPORT.md        # Comprehensive test execution evidence
```

---

## 5. Verification & Testing

Run all automated test suites:
```cmd
npm run test:all
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test_powershell_integration.ps1
```

**Running the suites in parallel:** two `npm run test:all` runs at the same time (two agents, two terminals) are safe. Every suite that listens on a port asks the OS for free ports (`tests/free_port.js`) and every suite that writes files uses its own `fs.mkdtempSync` folder under the system temp directory, never a fixed folder in the repo, the real `data/` folder or the live usage file. The one thing a test run does read from the real machine is `config/.env` (the zrok suite looks for a `ZROK_TOKEN`), and it only reads. Exception: `test_powershell_integration.ps1` uses a fixed folder and fixed ports, run it on its own.

- **App Gateway Suite (`tests/test_gateway_suite.js`, `npm run test:gateway`):** 30/30 Passed. Apps over the socket (auth, round trip, timeouts, limits, claim race with separate processes, restart, rotate/revoke, leak scan), the MCP responder tools, the app-watch watcher, the headless responder (with a stand-in claude executable), the push channel and the sample client.
- **Broker / Adapter Suite (`tests/test_suite.js`):** 20/20 Passed
- **Control Center Suite (`tests/test_dashboard_suite.js`):** 20/20 Passed
- **Zrok Dual-Mode Suite (`tests/test_zrok_suite.js`):** 5/5 Passed
- **Domain Services Suite (`tests/test_domain_suite.js`):** 13/13 Passed
- **Shared MCP Suite (`tests/test_mcp_suite.js`):** 15/15 Passed
- **Hardening Suite (`tests/test_hardening_suite.js`):** 15/15 Passed
- **Email Service Suite (`tests/test_email_service.js`):** 5/5 Passed
- **Multi-Project Suite (`tests/test_projects_suite.js`, `npm run test:projects`):** 32/32 Passed. Covers config loading (legacy + multi), the tel header format (date-only, date+time and ISO timestamps; the post script writes local time), per-project isolation (HTTP, WebSocket, board, logs), concurrent sessions of one agent, concurrent posters (8 processes, unique MSG numbers; an abandoned mutex), duplicate-id warnings, and the MCP `project` argument.
- **Board Concurrency Suite (`tests/test_board_concurrency.js`, `npm run test:board`):** 8/8 Passed. Separate Node processes move, comment on and create tasks on one `board.json` at the same moment; every write must persist, ids are never reissued, a corrupt file is never overwritten, and stale locks from dead processes are taken over. Board writes are a read-modify-write under `<board>.json.lock` with an atomic temp-file + rename (`src/domain/FileLock.js`).
- **State Concurrency Suite (`tests/test_state_concurrency.js`, `npm run test:state`):** 7/7 Passed. Separate Node processes create, claim and complete tasks in one `mailbox_state.json` at the same moment; every change persists and a message is claimed exactly once. `StateStore` changes are a read-modify-write under `<state>.json.lock`; a corrupt file is moved aside, not overwritten.
- **Project Setup Suite (`tests/test_project_setup_suite.js`, `npm run test:setup`):** 47/47 Passed. One-step agent setup (`--auto`, launchers), the dashboard building itself when missing or outdated, layered config and repository hygiene (no token, projects or machine paths in the tracked default), creating and removing projects at runtime (auth, safe paths, tunnel refusal, first-run placeholder, welcome message), MCP picking up new projects without a restart, and the agent MCP config installer (JSON and TOML, backups, idempotent, invalid files untouched).
- **PowerShell Integration Suite (`tests/test_powershell_integration.ps1`):** 5/5 Passed

---

## 5b. Ports (automatic, nothing to configure)

MailSocket **prefers** WebSocket port `8765` and HTTP/dashboard port `8766`. If one of them is already used by another program (or another MailSocket folder), MailSocket does **not** stop: it starts on the next free port instead, so two projects can run side by side.

- **Where you see the real ports:** the tray text (`Broker running ... (port 8771)`), the broker's start-up log, the dashboard *Settings* page, `npm run doctor`, and the file `<MailSocket folder>/data/runtime.json` (WebSocket port, HTTP port, process id). The file is removed when the broker stops, and a file left behind by a crash is ignored (its process is gone).
- **Nothing to update for your agents:** the MCP server, `scripts/post.js`, `scripts/app-watch.js`, the legacy PowerShell scripts, the dashboard and the tunnel all look the broker up at connection time, and again after a broker restart, so a moved port never breaks a connection. Only your own custom clients need the real port (see `examples/app-clients/node-client.js`, which reads `runtime.json`).
- **Keep a port fixed:** set `MAILBOX_WS_PORT` and/or `MAILBOX_HTTP_PORT` in `config/.env` (or the environment), or `"strictPorts": true` under `broker` in `config/local.json`. A fixed port is never moved: if it is busy, MailSocket stops with a clear message, as before.
- **Turn the automatic choice off:** `"autoPort": false` under `broker` in `config/local.json`. The preferred ports can be changed with `broker.port` and `broker.httpPort`.
- Ports are tried in this order: the preferred port, the port used last time, the next 50 ports, then any free port the operating system offers.

## 6. Windows Service Commands

| Action | PowerShell Command |
|---|---|
| **Start Service** | `powershell -File scripts\ServiceControl.ps1 -Action start -Mode all` |
| **Stop Service** | `powershell -File scripts\ServiceControl.ps1 -Action stop` |
| **Restart Service** | `powershell -File scripts\ServiceControl.ps1 -Action restart -Mode all` |
| **Inspect Status** | `powershell -File scripts\ServiceControl.ps1 -Action status` |
| **Enable Windows Auto-Start** | `powershell -File scripts\SetupWindowsStartup.ps1` |
| **Disable Windows Auto-Start** | `powershell -File scripts\SetupWindowsStartup.ps1 -RemoveTask` |

---

## 7. Security & Hardening Notes (2026-10-30)

- **Auth token:** set `MAILBOX_AUTH_TOKEN` in `config/.env` (random value). `ServiceRunner` refuses to start without it or with the old default; `config/default.json` carries no token. The PowerShell scripts read it from `-AuthToken`, `$env:MAILBOX_AUTH_TOKEN`, or `config/.env`.
- **Tunnel exposure:** `/api/config` and the served HTML only include the token for a browser on this machine (loopback `Host`, no forwarding headers). Remote/zrok viewers are prompted for the token and it is kept in their `localStorage`.
- **No history replay:** each adapter persists handled message IDs to `data/adapter_state_<Agent>.json`. On the first run the existing mailbox is baselined as handled, so restarts never re-run old messages through the headless CLI.
- **Broadcast gating:** messages addressed to several agents (or ALL) are not auto-dispatched to headless CLIs unless `"dispatchBroadcast": true` is set for that agent in `config/local.json`. `Claude,Owner` counts as a direct message.
- Tests: `npm run test:hardening` (9 checks).

---

## 8. Monitor-only mode (2026-10-30)

The dashboard is now a read-only project monitor. Agents run their own mailbox watchers; the service no longer launches headless CLIs.

- **Start:** `npm start` / `scripts\StartDashboard.bat` now run the broker only (`--broker`). Use `--all` yourself if you ever want the adapters back.
- **Progress page:** `GET /api/progress` parses `TASKS.md` (progress table, remaining work, every gate task table), `KNOWN_ISSUES.md`, the "Current state" bullets of `PROJECT_STATE.md`, doc freshness, and the latest AI messages from `TEAM_MAILBOX.md`. It never writes to the docs. Task status is bucketed from the first word of the Status column (Done/Verified, Built/Partial, Doing, Blocked, Todo, Other).
- **Agents show as connected** while their `MailboxNextSocket.ps1` watcher is waiting on the broker.
- **Navigation:** Progress, Mailbox, AI Agents, Activity, Settings. Start/Stop/Restart buttons were removed from the top bar.
- **Phones:** under 768 px the sidebar becomes a bottom tab bar and layouts collapse to one column. Remote viewers (zrok) enter the token once; all `/api/*`, `/health` and `/status` reads need it unless the browser is on this PC.

## Desktop app: building the installers (maintainers)

MailSocket ships as an Electron app for Windows (NSIS, per-user, no administrator rights) and macOS (dmg, separate arm64 and x64 builds, ad-hoc signed). There are no code-signing certificates: see `Documentation/SELF_UPDATE_DESIGN.md` for why and for how updates work.

1. Bump `version` in `package.json` (dotted numeric, e.g. `1.0.1`). The version is read from there only, never from a file name.
2. Push a tag `v<version>` (or run the **Build installers** workflow by hand; `dry_run` skips the tag check). GitHub Actions builds the dashboard, runs the display-free tests, builds the installers, installs the Windows one silently as a normal user and smoke-tests it, verifies the macOS ad-hoc signature, and stores the files as workflow **artifacts**. CI holds no R2 credentials and no signing key.
3. Download the artifacts (`installer-windows-x64`, `installer-macos-arm64`, `installer-macos-x64`; each has a `build-info.json` with size and SHA-256).
4. Publish from your own machine with the release tool (`npm run release`, card BT-29).

Local builds: `npm run dist:win`, `npm run dist:mac:arm64`, `npm run dist:mac:x64` (macOS builds need a Mac), output in `dist-app/`. `npm run electron:dev` starts the app from the source tree. `--smoke-test` loads the dashboard and exits 0 when it renders under the CSP without exposing Node to the page.

First-install warnings (unsigned app): Windows SmartScreen "More info" then "Run anyway"; macOS System Settings > Privacy & Security > "Open Anyway" (wording to be verified on a real Mac). Updates installed by the app itself do not trigger either.

### Releasing: Cloudflare R2 + signed update manifest (maintainers)

Design and threat model: `Documentation/SELF_UPDATE_DESIGN.md`. Installed apps check `<baseUrl>/<channel>/<platform>/latest.json`, verify its RSA signature with the public key bundled in `config/update.json`, then download and verify the installer themselves.

**One-time setup**
1. Cloudflare R2: create a bucket and give it a public custom domain (for example `updates.example.com`). The public base URL is `https://updates.example.com/<prefix>`. In the bucket's cache rules keep `latest.json` uncached (the release tool also sets `Cache-Control: no-cache` on it); installers are uploaded with `public, max-age=31536000, immutable`.
2. Create an R2 API token scoped to that ONE bucket (Object Read & Write). Never reuse an account-wide token.
3. Give the release tool credentials through an AWS profile (`AWS_PROFILE`, a profile in `~/.aws/credentials`) or the environment variables `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus `R2_ENDPOINT` (`https://<account id>.r2.cloudflarestorage.com`), `R2_BUCKET` and optionally `R2_PREFIX`. They are read from the environment only and never printed. (If you use the aws CLI v2.23+ elsewhere against R2, also set `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` and `AWS_RESPONSE_CHECKSUM_VALIDATION=when_required`; the release tool configures its own SDK client this way.)
4. `npm run gen-update-key -- --base-url https://updates.example.com/<prefix>` creates the signing key. The private key is written outside the repository (Windows `%APPDATA%\MailSocket-release`, macOS `~/Library/Application Support/MailSocket-release`) with owner-only access; only its path is printed. The public key and base URL go into `config/update.json`: commit that file, then build and ship that version.
5. **Back the private key up now**: an encrypted copy, offline. If it is lost, no installed app can ever accept an update again.

**Each release**
1. Bump `version` in `package.json`, push a tag `v<version>`, let CI build the installers and download the artifacts (see above).
2. `npm run release -- --channel staging --platform windows --installer dist-app/MailSocket-<version>-win-x64-setup.exe --notes "What changed" --dry-run` first: it prints the exact upload order (installer, `manifest.json`, `latest.json` last) and uploads nothing.
3. Run it without `--dry-run` (add `--mandatory` to force an update). It refuses a version that is not strictly higher than the live one, uploads, then re-reads everything through the public URL as a client would. Repeat per platform (`macos-arm64`, `macos-x64`) and per channel (`staging` first, then `prod`).
4. Optional release email through Brevo if `BREVO_API_KEY`, `SENDER_EMAIL` and `RECEIVER_EMAIL` are set; a failure never fails the release.

**Rollback** = publish a higher version containing the old code. Versions only move forward.

**Key rotation**: generate the next key one release ahead (`npm run gen-update-key -- --key-id k2`), ship a release (still signed with k1) that now trusts both, and only then sign with k2 (`--key-id k2`). Keep the old public key in `config/update.json` until no supported version needs it.

## Desktop app: install, first run, updating, uninstalling

**Install.** Download the installer for your system from the place your maintainer publishes it.
- *Windows*: `MailSocket-<version>-win-x64-setup.exe`. It installs for your user only (no administrator rights, under `%LOCALAPPDATA%\Programs`). The app is not code-signed, so SmartScreen may say "Windows protected your PC": choose **More info**, then **Run anyway**.
- *macOS*: `MailSocket-<version>-mac-arm64.dmg` (Apple Silicon) or `-mac-x64.dmg` (Intel). Drag MailSocket to Applications (or `~/Applications`). The app is not notarized, so the first start is blocked: open **System Settings > Privacy & Security** and choose **Open Anyway** next to the MailSocket message (the wording can differ between macOS versions). This warning appears only for the first, browser-downloaded install; later updates installed by the app itself do not trigger it.

**First run.** MailSocket creates its data folder with random access tokens by itself (Windows `%APPDATA%\MailSocket`, macOS `~/Library/Application Support/MailSocket`), starts the broker on `127.0.0.1` (ports 8765/8766; if they are taken the app tells you which) and opens the dashboard. Use **New project** to create a project and **Set up automatically** (or `npm run setup:agents` from a source checkout) to connect Claude, Codex and Antigravity. In the packaged app the agents run a stable launcher inside the data folder, so updating the app never breaks a running agent connection. The tray icon offers Open, status, where the dashboard opens, Start on login, Check for updates, Restart broker and Quit.

**Updating.** About 20 seconds after start and then every 6 hours the app asks the update server for a signed manifest, verifies the signature, size and SHA-256 itself, and offers **Update now** or **Later** (a mandatory update has only **Update now**). Start with `--no-update` to turn this off. If the update cannot be verified or downloaded, nothing changes and the running version keeps working.

**Uninstalling.** Windows: Settings > Apps > MailSocket > Uninstall. macOS: delete MailSocket from Applications. Your projects, mailboxes, tokens and settings stay in the data folder above (delete it by hand for a clean slate). `npm run doctor` (or the dashboard's Settings health card) reports packaged vs development mode, the active data folder, the app version, the update channel and the last update check.
