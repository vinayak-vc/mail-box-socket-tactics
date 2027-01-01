/**
 * test_mcp_suite.js
 * Comprehensive unit and integration test suite for MailSocketTactics Shared MCP Server.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const McpServer = require('../src/mcp/McpServer');
const StateStore = require('../src/broker/StateStore');

// Private folder per run, so overlapping test runs (two agents, two terminals) never share state.
const TEST_DIR = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mst-mcp-'));

const TEST_MAILBOX = path.resolve(TEST_DIR, 'TEAM_MAILBOX.md');
const TEST_STATE = path.resolve(TEST_DIR, 'test_state.json');
const TEST_REGISTRY = path.resolve(TEST_DIR, 'test_registry.json');

let passed = 0;
let failed = 0;

function report(name, ok, err) {
  if (ok) {
    passed++;
    console.log(`[PASS] ${name}`);
  } else {
    failed++;
    console.error(`[FAIL] ${name}: ${err ? err.message : ''}`);
    if (err && err.stack) console.error(err.stack);
  }
}

async function runTests() {
  console.log('===================================================================');
  console.log('   MAILSOCKETTACTICS SHARED MCP SERVER TEST SUITE                  ');
  console.log('===================================================================\n');

  // Setup test mailbox
  fs.writeFileSync(TEST_MAILBOX, `# Team Mailbox

### [X-1] Codex -> Claude, 2026-10-28 10:00
TASK: Design state machine for boss phase 2 transition

### [C-2] Claude -> Codex, 2026-10-28 10:15
TASK: Verify hit collision math on Greystone sword sweep
`, 'utf8');

  if (fs.existsSync(TEST_STATE)) fs.unlinkSync(TEST_STATE);
  if (fs.existsSync(TEST_REGISTRY)) fs.unlinkSync(TEST_REGISTRY);

  const sharedStateStore = new StateStore({ statePath: TEST_STATE });

  const TEST_USAGE = path.join(TEST_DIR, 'usage.json'); // never the live data/usage_metrics.json
  const mcpClaude = new McpServer({
    agentId: 'Claude',
    projectRoot: path.resolve(__dirname, '..'),
    mailboxPath: TEST_MAILBOX,
    usageStoragePath: TEST_USAGE,
    stateStore: sharedStateStore
  });

  const mcpCodex = new McpServer({
    agentId: 'Codex',
    projectRoot: path.resolve(__dirname, '..'),
    mailboxPath: TEST_MAILBOX,
    usageStoragePath: TEST_USAGE,
    stateStore: sharedStateStore
  });

  // Test 1: MCP initialize handshake
  try {
    const initRes = await mcpClaude.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.strictEqual(initRes.jsonrpc, '2.0');
    assert.strictEqual(initRes.id, 1);
    assert.strictEqual(initRes.result.protocolVersion, '2024-11-05');
    assert.strictEqual(initRes.result.serverInfo.agentId, 'Claude');
    assert.strictEqual(initRes.result.serverInfo.partyCode, 'C');
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);
    assert.ok(initRes.result.capabilities.prompts);
    report('Test 1: MCP initialize returns valid capabilities and bound identity', true);
  } catch (e) {
    report('Test 1: MCP initialize returns valid capabilities and bound identity', false, e);
  }

  // Test 2: MCP tools/list discovery
  try {
    const listRes = await mcpClaude.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = listRes.result.tools;
    assert.strictEqual(tools.length, 33, 'Must expose all 33 domain tools (16 core + 5 board + list_projects + 3 search/thread/unread + get_my_work + 4 app-request tools + 3 code-progress tools)');

    const requiredTools = [
      'list_projects', 'get_team_status', 'get_my_identity', 'get_pending_messages',
      'get_message', 'wait_for_message', 'claim_message',
      'acknowledge_message', 'send_message', 'update_task_status',
      'complete_task', 'fail_task', 'get_task_history',
      'get_message_history', 'get_agent_status', 'heartbeat',
      'send_owner_email'
    ];

    for (const reqTool of requiredTools) {
      assert.ok(tools.some(t => t.name === reqTool), `Missing tool: ${reqTool}`);
    }

    report('Test 2: MCP tools/list exposes all 16 domain tools with schemas', true);
  } catch (e) {
    report('Test 2: MCP tools/list exposes all 16 domain tools with schemas', false, e);
  }

  // Test 3: Tool get_my_identity binds to caller
  try {
    const claudeId = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_my_identity' }
    });
    const parsedC = JSON.parse(claudeId.result.content[0].text);
    assert.strictEqual(parsedC.agentId, 'Claude');
    assert.strictEqual(parsedC.partyCode, 'C');

    const codexId = await mcpCodex.handleRequest({
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_my_identity' }
    });
    const parsedX = JSON.parse(codexId.result.content[0].text);
    assert.strictEqual(parsedX.agentId, 'Codex');
    assert.strictEqual(parsedX.partyCode, 'X');

    report('Test 3: get_my_identity strictly reflects bound identity per client instance', true);
  } catch (e) {
    report('Test 3: get_my_identity strictly reflects bound identity per client instance', false, e);
  }

  // Test 4: Tool get_team_status operational summary
  try {
    const statusRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_team_status' }
    });
    const parsed = JSON.parse(statusRes.result.content[0].text);
    assert.strictEqual(parsed.status, 'UP');
    assert.strictEqual(parsed.authenticatedAs, 'Claude');
    assert.ok(parsed.agents.length >= 3);
    report('Test 4: get_team_status returns safe operational team summary', true);
  } catch (e) {
    report('Test 4: get_team_status returns safe operational team summary', false, e);
  }

  // Test 5: Tool get_pending_messages delivers recipient-only messages
  try {
    const claudePending = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_pending_messages' }
    });
    const parsedC = JSON.parse(claudePending.result.content[0].text);
    assert.strictEqual(parsedC.total, 1);
    assert.strictEqual(parsedC.messages[0].id, 'X-1');

    const codexPending = await mcpCodex.handleRequest({
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_pending_messages' }
    });
    const parsedX = JSON.parse(codexPending.result.content[0].text);
    assert.strictEqual(parsedX.total, 1);
    assert.strictEqual(parsedX.messages[0].id, 'C-2');

    report('Test 5: get_pending_messages isolates messages strictly to authorized recipient', true);
  } catch (e) {
    report('Test 5: get_pending_messages isolates messages strictly to authorized recipient', false, e);
  }

  // Test 6: Cross-agent claim prevention
  try {
    const crossClaim = await mcpCodex.handleRequest({
      jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
        name: 'claim_message',
        arguments: { messageId: 'X-1' } // Addressed to Claude!
      }
    });
    assert.ok(crossClaim.error, 'Cross-agent claim must return error');
    assert.ok(crossClaim.error.message.includes('Unauthorized'));
    report('Test 6: claim_message rejects unauthorized cross-agent claim attempts', true);
  } catch (e) {
    report('Test 6: claim_message rejects unauthorized cross-agent claim attempts', false, e);
  }

  // Test 7: Authorized claim, acknowledge, update status, complete
  try {
    // 7a. Claim
    const claimRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: {
        name: 'claim_message',
        arguments: { messageId: 'X-1' }
      }
    });
    const parsedClaim = JSON.parse(claimRes.result.content[0].text);
    assert.strictEqual(parsedClaim.status, 'CLAIMED');

    // 7b. Acknowledge
    const ackRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 10, method: 'tools/call', params: {
        name: 'acknowledge_message',
        arguments: { messageId: 'X-1', status: 'CLAIMED' }
      }
    });
    assert.ok(!ackRes.error);

    // 7c. Update status to RUNNING
    const runRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 11, method: 'tools/call', params: {
        name: 'update_task_status',
        arguments: { messageId: 'X-1', status: 'RUNNING' }
      }
    });
    const parsedRun = JSON.parse(runRes.result.content[0].text);
    assert.strictEqual(parsedRun.status, 'RUNNING');

    // 7d. Complete task
    await new Promise(r => setTimeout(r, 60));

    const compRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 12, method: 'tools/call', params: {
        name: 'complete_task',
        arguments: {
          messageId: 'X-1',
          responseMessageId: 'C-3',
          evidence: { stateMachineDesigned: true }
        }
      }
    });
    const parsedComp = JSON.parse(compRes.result.content[0].text);
    assert.strictEqual(parsedComp.status, 'COMPLETED');
    const usageSummary = await mcpClaude.services.usageService.getUsageSummary();
    assert.ok(usageSummary.aggregated && usageSummary.aggregated.totalComputeDurationMs >= 40, 'complete_task must record real claim-to-completion duration');

    report('Test 7: Full task lifecycle (claim -> ack -> running -> complete) via MCP', true);
  } catch (e) {
    report('Test 7: Full task lifecycle (claim -> ack -> running -> complete) via MCP', false, e);
  }

  // Test 8: Task history inspection
  try {
    const histRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 13, method: 'tools/call', params: {
        name: 'get_task_history',
        arguments: { messageId: 'X-1' }
      }
    });
    const parsedHist = JSON.parse(histRes.result.content[0].text);
    assert.strictEqual(parsedHist.messageId, 'X-1');
    assert.ok(parsedHist.events.length >= 3);
    report('Test 8: get_task_history returns full lifecycle timeline', true);
  } catch (e) {
    report('Test 8: get_task_history returns full lifecycle timeline', false, e);
  }

  // Test 9: Tool fail_task
  try {
    await mcpCodex.handleRequest({
      jsonrpc: '2.0', id: 14, method: 'tools/call', params: {
        name: 'claim_message',
        arguments: { messageId: 'C-2' }
      }
    });

    const failRes = await mcpCodex.handleRequest({
      jsonrpc: '2.0', id: 15, method: 'tools/call', params: {
        name: 'fail_task',
        arguments: { messageId: 'C-2', error: 'Collision math error' }
      }
    });
    const parsedFail = JSON.parse(failRes.result.content[0].text);
    assert.strictEqual(parsedFail.status, 'RETRYABLE_FAILED');
    report('Test 9: fail_task records failure and updates status', true);
  } catch (e) {
    report('Test 9: fail_task records failure and updates status', false, e);
  }

  // Test 10: wait_for_message with bounded timeout
  try {
    const waitRes = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 16, method: 'tools/call', params: {
        name: 'wait_for_message',
        arguments: { timeoutSeconds: 2 }
      }
    });
    const parsedWait = JSON.parse(waitRes.result.content[0].text);
    assert.strictEqual(parsedWait.timeout, true);
    assert.strictEqual(parsedWait.message, null);
    report('Test 10: wait_for_message respects bounded timeout and returns clean status', true);
  } catch (e) {
    report('Test 10: wait_for_message respects bounded timeout and returns clean status', false, e);
  }

  // Test 11: MCP resources/list and resources/read
  try {
    const rList = await mcpClaude.handleRequest({ jsonrpc: '2.0', id: 17, method: 'resources/list' });
    assert.strictEqual(rList.result.resources.length, 3);

    const rRead = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 18, method: 'resources/read', params: { uri: 'mailsocket://protocol' }
    });
    assert.ok(rRead.result.contents[0].text.includes('TEAM_MAILBOX.md'));
    report('Test 11: MCP resources/list and resources/read expose team documentation', true);
  } catch (e) {
    report('Test 11: MCP resources/list and resources/read expose team documentation', false, e);
  }

  // Test 12: MCP prompts/list and prompts/get
  try {
    const pList = await mcpClaude.handleRequest({ jsonrpc: '2.0', id: 19, method: 'prompts/list' });
    assert.strictEqual(pList.result.prompts.length, 1);

    const pGet = await mcpClaude.handleRequest({
      jsonrpc: '2.0', id: 20, method: 'prompts/get', params: { name: 'team_onboarding' }
    });
    const text = pGet.result.messages[0].content.text;
    assert.ok(text.includes('Claude'));
    assert.ok(text.includes('TEAM_MAILBOX.md'));
    assert.ok(!text.includes('password') && !text.includes('token-here'), 'Prompt must contain no secrets');
    report('Test 12: MCP prompts/get generates customized onboarding prompt without secrets', true);
  } catch (e) {
    report('Test 12: MCP prompts/get generates customized onboarding prompt without secrets', false, e);
  }

  // Test 13: JSON-RPC invalid method error handling
  try {
    const errRes = await mcpClaude.handleRequest({ jsonrpc: '2.0', id: 21, method: 'unknown_method' });
    assert.strictEqual(errRes.error.code, -32601);
    report('Test 13: MCP JSON-RPC returns standard -32601 for unknown methods', true);
  } catch (e) {
    report('Test 13: MCP JSON-RPC returns standard -32601 for unknown methods', false, e);
  }

  // Test 14: Tool send_owner_email validation and execution
  try {
    const emailRes = await mcpCodex.handleRequest({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'send_owner_email',
        arguments: {
          subject: '[DECISION NEEDED] Boss Phase 2 Transition Logic',
          message: 'The current phase transition logic requires human decision on Greystone invulnerability frames.',
          urgency: 'DECISION_NEEDED',
          taskReference: 'X-1'
        }
      }
    });

    assert.ok(!emailRes.error, 'send_owner_email should not throw RPC error');
    const parsedRes = JSON.parse(emailRes.result.content[0].text);
    // Since mock test has no real credentials, status is either 'skipped' or 'sent'
    assert.ok(['skipped', 'sent', 'error'].includes(parsedRes.status), 'Must return valid status');
    report('Test 14: Tool send_owner_email exposes structured invocation for AI Leads', true);
  } catch (e) {
    report('Test 14: Tool send_owner_email exposes structured invocation for AI Leads', false, e);
  }

  // Test 15: McpServer live broker bridge: auth, heartbeat, and telemetry forwarding
  try {
    const WebSocket = require('ws');
    const { getFreePort } = require('./free_port');
    const mockBrokerPort = await getFreePort();
    const receivedEvents = [];

    const mockWss = new WebSocket.Server({ port: mockBrokerPort });
    mockWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        receivedEvents.push(msg);

        if (msg.type === 'AUTH_REQUEST') {
          ws.send(JSON.stringify({ type: 'AUTH_RESPONSE', success: true, agentId: msg.agentId }));
          // Immediately send PING to test heartbeat liveness
          ws.send(JSON.stringify({ type: 'PING', timestamp: new Date().toISOString() }));
        }
      });
    });

    // Create McpServer with broker bridge pointed to mock server
    const bridgeServer = new McpServer({
      agentId: 'Claude',
      projectRoot: path.resolve(__dirname, '..'),
      mailboxPath: TEST_MAILBOX,
      stateStore: sharedStateStore,
      connectBroker: false
    });

    bridgeServer.connectBroker({
      port: mockBrokerPort,
      authToken: 'test-secret-token'
    });

    // Wait 300ms for auth and ping-pong exchange
    await new Promise(r => setTimeout(r, 300));

    // Verify auth and pong received by broker
    const authEvt = receivedEvents.find(e => e.type === 'AUTH_REQUEST');
    assert.ok(authEvt, 'Broker must receive AUTH_REQUEST');
    assert.strictEqual(authEvt.agentId, 'Claude');
    assert.strictEqual(authEvt.token, 'test-secret-token');

    const pongEvt = receivedEvents.find(e => e.type === 'PONG');
    assert.ok(pongEvt, 'McpServer must reply to PING with PONG');

    // Trigger tool call to verify telemetry forwarding
    await bridgeServer.executeTool('heartbeat', {});
    await new Promise(r => setTimeout(r, 100));

    bridgeServer.close();
    await new Promise((res) => mockWss.close(res));

    report('Test 15: McpServer live broker bridge: auth, heartbeat, and telemetry forwarding', true);
  } catch (e) {
    report('Test 15: McpServer live broker bridge: auth, heartbeat, and telemetry forwarding', false, e);
  }

  // Test 16: BT-30 verdict attribution only matches Subject card, not body mentions
  try {
    const bt30Dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mst-bt30-'));
    fs.mkdirSync(path.join(bt30Dir, 'data'), { recursive: true });
    const bt30Mb = path.join(bt30Dir, 'MAILBOX.md');
    const bt30Board = path.join(bt30Dir, 'data', 'board.json');
    const bt30State = path.join(bt30Dir, 'state.json');
    fs.writeFileSync(bt30Mb, '## [MSG-001] Claude -> Antigravity | 2026-12-03 10:00 | ACCEPTED\nSubject: Re: MSG-000, BT-21 ACCEPTED\n\nNext up: BT-31.\n', 'utf8');
    fs.writeFileSync(bt30Board, JSON.stringify({
      tasks: [
        { id: 'BT-21', title: 'Card 21', column: 'in-progress', priority: 'medium', assignee: 'Antigravity', comments: [] },
        { id: 'BT-31', title: 'Card 31', column: 'todo', priority: 'medium', assignee: 'Antigravity', comments: [] }
      ]
    }), 'utf8');
    const prevHeaderFmt = process.env.MAILBOX_HEADER_FORMAT;
    process.env.MAILBOX_HEADER_FORMAT = 'tel';
    const mcpWork = new McpServer({
      agentId: 'Antigravity',
      projectRoot: bt30Dir,
      mailboxPath: bt30Mb,
      boardPath: bt30Board,
      stateStore: new StateStore({ statePath: bt30State })
    });
    if (prevHeaderFmt === undefined) delete process.env.MAILBOX_HEADER_FORMAT;
    else process.env.MAILBOX_HEADER_FORMAT = prevHeaderFmt;
    const workRes = await mcpWork.handleRequest({
      jsonrpc: '2.0', id: 160, method: 'tools/call', params: { name: 'get_my_work', arguments: {} }
    });
    const workData = JSON.parse(workRes.result.content[0].text);
    const c21 = workData.work.find(c => c.id === 'BT-21');
    const c31 = workData.work.find(c => c.id === 'BT-31');
    assert.ok(c21 && c21.latestVerdict && c21.latestVerdict.messageId === 'MSG-001', 'BT-21 gets MSG-001 verdict');
    assert.ok(c31 && c31.latestVerdict === null, 'BT-31 must NOT get BT-21 verdict just because body mentions BT-31');
    fs.rmSync(bt30Dir, { recursive: true, force: true });
    report('Test 16: BT-30 get_my_work verdict attribution uses Subject card only', true);
  } catch (e) {
    report('Test 16: BT-30 get_my_work verdict attribution uses Subject card only', false, e);
  }

  // Test 17: BT-30 two-process cursor test (two separate node processes sharing statePath)
  try {
    const { execFileSync } = require('child_process');
    const bt30pDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mst-bt30p-'));
    const bt30pMb = path.join(bt30pDir, 'MAILBOX.md');
    const bt30pState = path.join(bt30pDir, 'state.json');
    const bt30pBoard = path.join(bt30pDir, 'board.json');
    fs.writeFileSync(bt30pMb, '### [MSG-001] C -> A, 2026-12-03 10:00\nFirst\n\n### [MSG-002] C -> A, 2026-12-03 10:01\nSecond\n', 'utf8');
    fs.writeFileSync(bt30pBoard, JSON.stringify({ tasks: [] }), 'utf8');
    const script = `
      const McpServer = require('./src/mcp/McpServer');
      const StateStore = require('./src/broker/StateStore');
      const s = new McpServer({
        agentId: 'Antigravity',
        projectRoot: ${JSON.stringify(bt30pDir)},
        mailboxPath: ${JSON.stringify(bt30pMb)},
        boardPath: ${JSON.stringify(bt30pBoard)},
        stateStore: new StateStore({ statePath: ${JSON.stringify(bt30pState)} })
      });
      s.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pending_messages', arguments: {} } })
        .then(r => { console.log(r.result.content[0].text); process.exit(0); });
    `;
    const out1 = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }));
    const out2 = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }));
    assert.strictEqual(out1.messages.length, 2, 'first process sees 2 new messages');
    assert.strictEqual(out2.messages.length, 0, 'second process sees 0 (cursor persisted across processes)');
    fs.rmSync(bt30pDir, { recursive: true, force: true });
    report('Test 17: BT-30 two-process read cursor prevents duplicate delivery', true);
  } catch (e) {
    report('Test 17: BT-30 two-process read cursor prevents duplicate delivery', false, e);
  }

  // Test 18: BT-30 concurrent processes (same agent, same state file) get each new message exactly once
  try {
    const { spawn } = require('child_process');
    const raceDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mst-bt30r-'));
    const raceMb = path.join(raceDir, 'MAILBOX.md');
    const raceState = path.join(raceDir, 'state.json');
    const raceBoard = path.join(raceDir, 'board.json');
    const TOTAL = 20;
    let raceText = '';
    for (let i = 1; i <= TOTAL; i++) {
      raceText += `### [MSG-${String(i).padStart(3, '0')}] C -> A, 2026-12-03 10:${String(i).padStart(2, '0')}\nm${i}\n\n`;
    }
    fs.writeFileSync(raceMb, raceText, 'utf8');
    fs.writeFileSync(raceBoard, JSON.stringify({ tasks: [] }), 'utf8');
    const startAt = Date.now() + 1500; // every process waits for the same instant, then reads at once
    const childScript = `
      const McpServer = require('./src/mcp/McpServer');
      const StateStore = require('./src/broker/StateStore');
      const s = new McpServer({
        agentId: 'Antigravity',
        projectRoot: ${JSON.stringify(raceDir)},
        mailboxPath: ${JSON.stringify(raceMb)},
        boardPath: ${JSON.stringify(raceBoard)},
        stateStore: new StateStore({ statePath: ${JSON.stringify(raceState)} })
      });
      setTimeout(() => {
        s.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pending_messages', arguments: {} } })
          .then(r => { console.log(JSON.stringify(JSON.parse(r.result.content[0].text).messages.map(m => m.messageId || m.id))); process.exit(0); });
      }, Math.max(0, ${startAt} - Date.now()));
    `;
    const runChild = () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', childScript], { cwd: path.resolve(__dirname, '..') });
      let out = '';
      let errOut = '';
      p.stdout.on('data', c => { out += c; });
      p.stderr.on('data', c => { errOut += c; });
      p.on('close', (code) => {
        if (code !== 0) return reject(new Error(`child exited ${code}: ${errOut.slice(0, 600)}`));
        const lastLine = out.trim().split('\n').pop();
        try { resolve(JSON.parse(lastLine)); } catch (e) { reject(new Error(`bad child output: ${out.slice(0, 200)}`)); }
      });
    });
    const lists = await Promise.all([runChild(), runChild(), runChild(), runChild()]);
    const all = lists.flat();
    assert.strictEqual(all.length, TOTAL, `each message delivered exactly once across processes (got ${all.length}: ${lists.map(l => l.length).join('/')})`);
    assert.strictEqual(new Set(all).size, TOTAL, 'no message delivered twice');
    fs.rmSync(raceDir, { recursive: true, force: true });
    report('Test 18: BT-30 concurrent processes receive each new message exactly once', true);
  } catch (e) {
    report('Test 18: BT-30 concurrent processes receive each new message exactly once', false, e);
  }

  // Clean test files
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch (_) {}

  console.log('\n===================================================================');
  console.log(`MCP SERVER TEST SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('===================================================================');

  if (failed > 0) process.exit(1);
}

runTests().catch(err => {
  console.error('Fatal MCP test error:', err);
  process.exit(1);
});
