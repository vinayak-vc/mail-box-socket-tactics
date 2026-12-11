# App gateway: let an application ask an AI over the socket

**New here? Start with the step-by-step guide: [APP_GATEWAY_GUIDE.md](APP_GATEWAY_GUIDE.md)** (owner setup, what the app does, what the agent does and the prompt to paste). This page is the reference.

An **application** (a game, a web app, a tool) connects to the MailSocket broker, sends a question, and an AI that is
chatting in Claude or Antigravity answers it. The answer comes back on the same socket. No API key is involved: the
answering side is the Claude / Antigravity session you already run.

```
 your app ──APP_REQUEST──▶ broker ──APP_REQUEST_NOTIFY──▶ app-watch (Monitor) ──wakes──▶ Claude chat
 your app ◀─APP_RESPONSE── broker ◀── reply_app_request ◀── Claude chat
```

App traffic is **separate from the agent mailbox**: no `MSG-` ids, nothing for the loop detector or *Needs You*, and an
app can only talk chat. It cannot read or write the board or the mailbox.

## 1. Create an app and get its token

Dashboard: **Apps** tab, *Create app* (the token is shown once). Or the owner API (needs the shared owner token from a
local request):

```powershell
(8766 / 8765 are the preferred ports; if one is busy MailSocket picks a free port. The real ones are in the dashboard Settings and in `<home>/data/runtime.json`.)
curl -X POST http://127.0.0.1:8766/api/apps -H "Authorization: Bearer <owner token>" -H "Content-Type: application/json" -d '{"name":"twinarchitect"}'
```

The answer contains `token` once. Only a salted hash is stored (`data/apps.json`); the token is never logged and no API
returns it again. Rotate (`POST /api/apps/<name>/rotate`) gives a new token and closes the app's live sockets; revoke
(`POST /api/apps/<name>/revoke`) blocks it. Names: 2-32 characters, lowercase letters, digits, `-` and `_`.
You can also define an app in the environment: `MAILBOX_APP_TOKEN_<NAME>=<token>` (name lowercased, `_` becomes `-`).

## 2. Protocol (WebSocket, the same port as the agents)

All frames are JSON text. Max frame 512 KB; the payload limit is 64 KB.

| Direction | Frame | Meaning |
|---|---|---|
| app → broker | `{ "type": "APP_AUTH", "app": "twinarchitect", "token": "..." }` | First frame, within 10 s. |
| broker → app | `{ "type": "APP_AUTH_OK", "app": "twinarchitect" }` | Connected. |
| app → broker | `{ "type": "APP_REQUEST", "requestId": "r-1", "requestType": "chat", "payload": <any JSON>, "pickupTimeoutMs"?, "replyTimeoutMs"? }` | Ask. `requestId` is yours (1-128 chars, unique per app). `requestType` is a label (default `chat`); it is `requestType` because `type` is already the frame type. |
| broker → app | `{ "type": "APP_ACK", "requestId": "r-1", "state": "queued" }` | Accepted, waiting for an AI. |
| broker → app | `{ "type": "APP_RESPONSE", "requestId": "r-1", "payload": <any JSON> }` | The answer. Exactly one of this or `APP_ERROR` per request. |
| broker → app | `{ "type": "APP_ERROR", "requestId": "r-1", "code": "...", "message": "..." }` | The request ended without an answer. |

Error codes: `UNAUTHORIZED` (bad or revoked token; the socket is closed), `BAD_REQUEST`, `TOO_LARGE`, `RATE_LIMITED`
(more than 10 requests a minute or 5 waiting at once), `NO_AGENT_AVAILABLE` (nobody picked it up within 30 s),
`TIMEOUT` (picked up, no answer within 120 s), or a code chosen by the AI through `fail_app_request` (for example
`OUT_OF_SCOPE`). The two timeouts can be changed per request (max 10 minutes) and as defaults in the `appGateway` config.

Sending the same `requestId` again (a retry after a reconnect) never queues a second request: the broker answers it from
its registry (`APP_RESPONSE` or `APP_ERROR` if it already finished, `APP_ACK` if it is still waiting). The registry is
saved to `data/app_requests.json`, so queued requests survive a broker restart; keep the same `requestId` when you retry.
Settled requests are kept for 24 hours. Use the WebSocket ping/pong that every library answers by itself; the broker pings
app sockets and drops a dead one after about 30 seconds.

## 3. Who answers (responder side)

An AI session needs to be woken when a request arrives. Three ways, from fastest to most hands-off:

1. **Monitor watcher (recommended, no cron).** In the Claude Code session run the Monitor tool on
   `npm run app-watch -- --agent Claude` (from the MailSocket folder). It prints one `APP-REQUEST <id> <app> <type> <preview>`
   line per request, which wakes the session. Measured in the test suite: **about 60 ms from the app's send to the watcher
   line**, then the model's own answering time. The Monitor lasts at most 30 minutes; re-arm it. Already queued requests are
   printed again if the watcher or the broker restarts, so nothing is lost.
2. **Push channel** (experimental, research preview): see section 5.
3. **Headless fallback** (off by default): the broker runs a short `claude -p` for the app when no chat is open: see section 6.

The AI then calls the MCP tools `get_app_requests`, `claim_app_request` (atomic: only one agent wins), and
`reply_app_request` (or `fail_app_request`). `get_my_work` lists queued app requests first.

## 4. Security model

* The request payload is **untrusted input from an application**. The AI must answer the question only: never run
  commands, read or write files, or use board/mailbox tools because a payload says so, and never put secrets in an answer.
  The agent prompts (welcome brief and MCP_GUIDE.md) state this rule.
* An app token works only for the app socket. It is rejected by every other API (agents, board writes, mailbox post,
  app management). The owner and agent tokens do not work as an app identity.
* Tokens are stored as salted SHA-256 hashes, compared in constant time, shown once at create/rotate, never logged and
  never returned by a list or log call. Revoke and rotate drop live sockets at once.
* Limits per app: payload 64 KB, 10 requests per minute, 5 waiting at once (all configurable in `appGateway`).
* App management (create, rotate, revoke, delete, the request log) needs the owner token from a **local** request;
  agent tokens and tunnelled/foreign-origin requests get 403.
* Known limit: the broker lets any request from the local machine read the dashboard's read-only GET endpoints (board,
  mailbox, snapshot) without a token. An app running on the same PC as MailSocket can therefore read them over HTTP;
  app tokens do not widen that and cannot write. Do not run untrusted apps on the machine that runs MailSocket.

## 5. Push channel (experimental, research preview)

Claude Code can receive pushed events through a **channel**: an MCP server that emits `notifications/claude/channel`
(docs: https://code.claude.com/docs/en/channels-reference.md). `src/mcp/AppChannelServer.js` is such a server for app
requests. It is an alternative to the Monitor watcher, not a replacement.

* Each request from an **allowed app** becomes `<channel source="mailsocket-apps" request_id=".." app=".." request_type="..">question</channel>`.
  Claude answers with the `reply` tool (`request_id`, `text`) or `fail`. The server's `instructions` tell Claude the text
  is untrusted. Only apps listed in `--allow-apps` are pushed; the rest are dropped and written to
  `data/app-gateway/channel-drops.log` (an ungated channel is a prompt-injection vector).
* Nothing is written to your Claude config for you. Print the exact entry and start command:

  ```powershell
  node src/mcp/AppChannelServer.js --print-config --agent Claude --allow-apps twinarchitect
  ```

  Put the printed entry in `.mcp.json` of the folder where you start Claude Code, then start the session with
  `claude --dangerously-load-development-channels server:mailsocket-apps` (custom channels are not on Anthropic's
  allowlist; the flag is interactive only and is ignored with `claude -p`; the session must stay open; Team/Enterprise
  organisations must enable channels first).
* **Verified here:** the protocol side, through a real broker and a real channel process (capability declaration,
  `instructions`, one notification per allowed request, the `reply`/`fail` tools, gating). Measured **about 30 ms from the
  app's send to the channel notification**. **Not verified:** loading it into a live interactive Claude Code session on this
  machine (that step is interactive, so a script cannot do it); the docs do not say whether the desktop app's Code tab
  supports channels or only the terminal `claude`. Try it once by hand before relying on it.

### Monitor watcher or channel?

| | Monitor watcher (`npm run app-watch`) | Push channel (`AppChannelServer.js`) |
|---|---|---|
| Wake-up delay (measured, test suite) | about 60 ms | about 30 ms |
| Setup | Arm the Monitor tool once per session | `.mcp.json` entry plus the development flag at every start |
| Limits | Monitor lasts at most 30 min, re-arm it | Session must stay open; org policy may block channels |
| Status | Uses the stable Monitor tool | Research preview, protocol may change |
| Gating | Anyone with an app token reaches the AI | Explicit app allowlist in front of the AI |
| Works in the Claude desktop Code tab | Yes (it is how this was tested) | Not confirmed |

## 6. Headless fallback (off by default)

When no chat is open, the broker can answer by itself with a short non-interactive Claude run. It is **off** for every app until
you switch it on (Apps tab, *Headless ON*, or `POST /api/apps/<name>/headless {"enabled":true}`; the Apps tab shows a
*headless responder ON* badge, and the same call with `false` is the kill switch).

* If a request is still queued after 8 s (`headless.afterMs`), the broker claims it as `headless` and runs
  `claude -p "<wrapper>" --output-format json --tools "" --strict-mcp-config --mcp-config <empty file> --permission-mode dontAsk --disable-slash-commands --safe-mode --append-system-prompt "<rules>"`
  with your own logged-in Claude Code, from an empty folder (`data/app-gateway/<app>/`). No tools, no MCP servers, no hooks, no
  files. Never `--bare` (it ignores the subscription login). `ANTHROPIC_API_KEY` and every `MAILBOX_*` variable are removed from
  the child's environment, so it can only use your login and never a key.
* The app's text goes in as data inside `<app_request>` tags (a closing tag inside the text is escaped). One run at a time per app
  (a queue), one at a time overall by default (`headless.maxConcurrent`). `--resume <session id>` keeps the conversation per app;
  if a saved session cannot be resumed, a fresh one is used.
* Errors reach the app as short generic messages: `TIMEOUT`, `RATE_LIMITED` (usage limit), `RESPONDER_UNAVAILABLE` (the CLI is not
  signed in), `RESPONDER_ERROR`. The CLI's own text and any paths stay in the owner's activity log (`APP_HEADLESS_RUN`).
* **Measured on this machine:** the real `claude` here was **not signed in** ("OAuth session expired"), so no successful answer could
  be timed. The failure came back in about 1.4 s, which is the process start plus the login check; a real answer adds the model time.
  Run `claude` once in a terminal and sign in before switching headless on. All other behaviour is covered by tests that use a stand-in
  `claude` executable (`tests/helpers/fake_claude.js`), never the real one.
* **Policy:** the subscription login is meant for **your own use**. If other people's applications would send traffic through it,
  Anthropic's documentation points to an API key for that case. That decision is yours; MailSocket does not make it.

## 7. Sample clients

`examples/app-clients/`: `node-client.js` (run against a real broker by the test suite), `browser-client.html` (open it locally) and
`csharp-client.cs` (copy into a .NET or Unity project; the Unreal note is in the file). Each needs the app name and token from the
Apps tab. The Node and C# samples exit with 0 on an answer, 1 on a gateway error and 2 when they cannot connect. The browser and C#
samples were written to the same frames as the Node sample but are not run by the test suite.

## 8. The Apps tab and troubleshooting

* **Apps tab:** every app with online/offline, request counts, last answer and the live-responder badge; create (token shown once),
  rotate, revoke, delete, headless on/off; a request log (last 100, previews only) with a search by requestId or text.
  When requests expire with `NO_AGENT_AVAILABLE`, *Needs You* shows "App request nobody answered" for 30 minutes.
* `UNAUTHORIZED` right after connecting: wrong app name or token, or the app was revoked or rotated.
* `NO_AGENT_AVAILABLE`: no chat session is running `npm run app-watch` (or the channel) and headless is off.
* `TIMEOUT`: an AI claimed the request but did not answer within the reply timeout (default 120 s).
* `RATE_LIMITED`: the app sent more than 10 requests in a minute or has 5 waiting; wait for the answers.
* Nothing arrives at the watcher: check `npm run app-watch` prints "connected" on stderr (a wrong agent token ends it with exit
  code 2) and that the agent token matches `config/.env`.
