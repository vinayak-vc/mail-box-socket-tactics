/**
 * MailSocket desktop app - Electron main process (BT-24).
 *
 *  - single instance (a second launch focuses the first)
 *  - first run creates the home folder and .env (random tokens), see src/config/Paths.js
 *  - runs the broker as a child process (ELECTRON_RUN_AS_NODE) bound to 127.0.0.1 only
 *  - dashboard in a window (or the default browser: setting), tray with status / start on login / quit
 *  - copies the MCP server into <home>/mcp so updates never fight a running agent (McpLauncher.js)
 *  - clean quit: the broker is asked to shut down (watchers stopped, state saved) before the app exits
 *
 * Flags: --hidden (start in the tray only), --no-update (reserved for the updater, BT-26), --smoke-test (CI check).
 * Security: contextIsolation on, nodeIntegration off, sandbox on, no preload, no remote content (navigation is pinned
 * to the local dashboard origin), CSP on every dashboard response, all permission requests denied.
 */
const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, session, ipcMain } = require('electron');

// Decide packaged vs dev BEFORE anything loads src/config/Paths.js
if (app.isPackaged && !process.env.MAILSOCKET_PACKAGED) process.env.MAILSOCKET_PACKAGED = '1';

const Paths = require('../src/config/Paths');
const { ensureHome } = require('../src/config/EnvBootstrap');
const { BrokerProcess } = require('./BrokerProcess');
const { installLauncher } = require('./McpLauncher');
const appSettings = require('./settings');
const updaterGlue = require('./updaterGlue');

const argv = process.argv.slice(1);
const FLAGS = { hidden: argv.includes('--hidden'), noUpdate: argv.includes('--no-update'), smoke: argv.includes('--smoke-test') };
const CODE_ROOT = Paths.codeRoot();
const ICON = path.join(CODE_ROOT, 'build', 'icon.png');

let win = null;
let tray = null;
let broker = null;
let settings = null;
let quitting = false;
let origin = '';
let httpPort = 0; // real ports: set from the broker's 'ready' message (they differ from the preferred ones when those were busy)
let wsPort = 0;
let statusText = 'Starting...';
let updaterCtl = null;
let trayHintShown = false;

const log = (...a) => console.log('[MailSocket app]', ...a);

const { injectionCspHash } = require('../src/broker/ConfigInjection');

function readEnvToken(home) {
  try {
    const m = /^\s*MAILBOX_AUTH_TOKEN\s*=\s*(.+)$/m.exec(require('fs').readFileSync(path.join(home, 'config', '.env'), 'utf8'));
    return m ? m[1].trim() : '';
  } catch (_) { return ''; }
}

function csp(httpPort, wsPort, authToken) {
  return [
    "default-src 'self'",
    // Only the broker's own token-injection script is allowed inline (by hash)
    `script-src 'self' ${injectionCspHash(authToken)}`,
    // Google Fonts (stylesheet + font files) is the only external host; the UI works with fallbacks offline
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "img-src 'self' data: blob:",
    "font-src 'self' data: https://fonts.gstatic.com", `connect-src 'self' http://127.0.0.1:${httpPort} ws://127.0.0.1:${wsPort}`,
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"
  ].join('; ');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 600, show: false, title: 'MailSocket', icon: ICON, backgroundColor: '#0f1115',
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(CODE_ROOT, 'electron', 'preload.js'), sandbox: true, webSecurity: true, spellcheck: false }
  });
  win.removeMenu();
  // Pin navigation to the local dashboard; everything else opens in the system browser
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) { e.preventDefault(); openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide(); // keep running in the tray
    if (!trayHintShown && tray && typeof tray.displayBalloon === 'function') {
      trayHintShown = true;
      tray.displayBalloon({ title: 'MailSocket is still running', content: 'It keeps working in the system tray. Use the tray icon to open or quit it.' });
    }
  });
  win.once('ready-to-show', () => { if (!FLAGS.hidden && settings.openIn === 'window') win.show(); });
  // Broker slow, restarting or on another port: a message and an automatic retry instead of a blank dark window
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || quitting || code === -3) return; // -3: navigation aborted on purpose
    const page = '<body style="margin:0;background:#0f1115;color:#e5e7eb;font:15px system-ui;display:flex;align-items:center;justify-content:center;height:100vh">' +
      '<div style="text-align:center"><h2>MailSocket is starting...</h2><p style="color:#9ca3af">The broker is not reachable yet. Retrying automatically.</p></div></body>';
    win.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page)).catch(() => {});
    setTimeout(() => { if (win && !win.isDestroyed() && !quitting) win.loadURL(origin + '/').catch(() => {}); }, 2500);
  });
  win.loadURL(origin + '/');
}

ipcMain.handle('select-project-folder', async () => {
  const picked = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
  return picked.canceled ? null : (picked.filePaths[0] || null);
});

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.toString());
  } catch (_) { /* not a URL */ }
}

function openDashboard() {
  if (!settings || !broker) return; // a second launch during startup: the first instance opens its window when it is ready
  if (settings.openIn === 'browser') return openExternal(origin + '/');
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function buildMenu() {
  return Menu.buildFromTemplate([
    { label: 'Open MailSocket', click: openDashboard },
    { label: statusText, enabled: false },
    { type: 'separator' },
    { label: 'Open dashboard in', submenu: [
      { label: 'MailSocket window', type: 'radio', checked: settings.openIn === 'window', click: () => setSetting({ openIn: 'window' }) },
      { label: 'Default browser', type: 'radio', checked: settings.openIn === 'browser', click: () => setSetting({ openIn: 'browser' }) }
    ] },
    { label: 'Start on login', type: 'checkbox', checked: settings.startOnLogin, click: (i) => setSetting({ startOnLogin: i.checked }) },
    { label: 'Check for updates', click: () => updaterCtl && updaterCtl.checkNow(true) },
    { label: 'Restart broker', click: () => restartBroker() },
    { type: 'separator' },
    { label: 'Quit MailSocket', click: () => app.quit() }
  ]);
}

function setSetting(patch) {
  settings = appSettings.save(Paths.home(), { ...settings, ...patch });
  if (patch.startOnLogin !== undefined) {
    app.setLoginItemSettings({ openAtLogin: settings.startOnLogin, args: ['--hidden'] });
    if (settings.startOnLogin) {
      dialog.showMessageBox({ type: 'info', message: 'MailSocket will start when you sign in', detail: 'It starts hidden in the system tray. Use the tray icon to open the dashboard.', buttons: ['OK'] });
    }
  }
  refreshTray();
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(buildMenu());
  tray.setToolTip(`MailSocket - ${statusText}`);
}

async function pollStatus() {
  const s = await broker.status();
  statusText = s.up
    ? `Broker running${s.projectCount === null ? '' : ` - ${s.projectCount} project${s.projectCount === 1 ? '' : 's'}`}${broker.portsMoved ? ` (port ${broker.httpPort})` : ''}`
    : (broker.running ? 'Broker not answering' : 'Broker stopped');
  refreshTray();
}

/** Takes over the ports the broker really got: dashboard origin, CSP and tray text all follow them. */
function applyBrokerPorts() {
  httpPort = broker.httpPort;
  wsPort = broker.wsPort;
  origin = `http://127.0.0.1:${httpPort}`;
  if (broker.portsMoved) log(`preferred ports were busy; using HTTP ${httpPort}, WebSocket ${wsPort}`);
}

/** Native error dialog with a way out. Returns 'retry' or 'quit'. */
function showStartFailure(title, text) {
  const logsDir = path.dirname(brokerLogPath());
  const choice = dialog.showMessageBoxSync({
    type: 'error', title: 'MailSocket', message: title, detail: text + `\n\nDetails are saved in:\n${brokerLogPath()}`,
    buttons: ['Retry', 'Open log folder', 'Quit'], defaultId: 0, cancelId: 2, noLink: true
  });
  if (choice === 1) { shell.openPath(logsDir); return showStartFailure(title, text); }
  return choice === 0 ? 'retry' : 'quit';
}

function brokerLogPath() { return path.join(Paths.home(), 'logs', 'broker.log'); }

/** Starts the broker; on failure asks the user (Retry / open logs / Quit). Resolves false only when the user quits. */
async function startBroker() {
  for (;;) {
    try {
      // No "port in use" stop: a busy preferred port is skipped for the next free one inside the broker
      await broker.start();
      applyBrokerPorts();
      return true;
    } catch (err) {
      const msg = String(err.message);
      let title = 'MailSocket broker did not start';
      let extra = '';
      if (/already running with PID/i.test(msg)) {
        title = 'MailSocket is already running';
        extra = 'Another MailSocket broker (for example "npm start") is already running for this data folder. Close it, then retry.\n\n';
      } else if (/EADDRINUSE|already in use/i.test(msg)) {
        title = 'MailSocket cannot start';
        extra = 'A port that is fixed in your settings (MAILBOX_WS_PORT / MAILBOX_HTTP_PORT in config/.env, or "strictPorts") is already in use. ' +
          'Close the program using it, or remove the fixed port so MailSocket can pick a free one.\n\n';
      }
      log('broker start failed:', msg);
      if (showStartFailure(title, extra + msg.slice(0, 800)) === 'quit') return false;
    }
  }
}

let restarting = false;
const restartTimes = [];

async function restartBroker() {
  if (restarting) return;
  restarting = true;
  try {
    statusText = 'Restarting broker...';
    refreshTray();
    const before = origin;
    await broker.stop();
    await startBroker();
    // The new broker may have landed on other ports: point the open window at it
    if (origin !== before && win && !win.isDestroyed()) win.loadURL(origin + '/');
    else if (win && !win.isDestroyed()) win.webContents.reload();
  } finally {
    restarting = false;
  }
  pollStatus();
}

/** The broker died after it had started: restart it (at most 3 times in 5 minutes), then ask the user. */
async function recoverBroker(exitInfo) {
  if (quitting || restarting) return;
  const now = Date.now();
  while (restartTimes.length && now - restartTimes[0] > 5 * 60 * 1000) restartTimes.shift();
  if (restartTimes.length < 3) {
    restartTimes.push(now);
    log(`broker died (${JSON.stringify(exitInfo)}); restarting (${restartTimes.length}/3)`);
    statusText = 'Broker stopped unexpectedly - restarting...';
    refreshTray();
    await new Promise((r) => setTimeout(r, 1000 * restartTimes.length));
    if (!quitting) await restartBroker();
    return;
  }
  statusText = 'Broker stopped unexpectedly';
  refreshTray();
  const choice = dialog.showMessageBoxSync({
    type: 'error', title: 'MailSocket', message: 'The MailSocket broker keeps stopping',
    detail: `${broker.failureSummary()}\n\nDetails are saved in:\n${brokerLogPath()}`,
    buttons: ['Restart broker', 'Open log folder', 'Quit'], defaultId: 0, cancelId: 2, noLink: true
  });
  if (choice === 0) { restartTimes.length = 0; restartBroker(); }
  else if (choice === 1) { shell.openPath(path.dirname(brokerLogPath())); }
  else app.quit();
}

async function main() {
  const lock = app.requestSingleInstanceLock();
  if (!lock) { app.quit(); return; }
  app.on('second-instance', () => openDashboard());

  await app.whenReady();
  const home = Paths.home();
  ensureHome(); // data/, config/, .env with random tokens (kept if present)
  settings = appSettings.load(home);

  const { loadMergedConfig } = require('../src/config/ConfigLoader');
  const cfg = loadMergedConfig().broker || {};
  // PREFERRED ports only; the real ones come back from the broker (see applyBrokerPorts)
  const preferredHttp = Number(process.env.MAILBOX_HTTP_PORT || cfg.httpPort || 8766);
  const preferredWs = Number(process.env.MAILBOX_WS_PORT || cfg.port || 8765);
  httpPort = preferredHttp;
  wsPort = preferredWs;
  origin = `http://127.0.0.1:${httpPort}`;

  // No remote content: CSP on our own responses, deny every permission prompt
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    const headers = { ...details.responseHeaders };
    if (details.url.startsWith(origin)) headers['Content-Security-Policy'] = [csp(httpPort, wsPort, readEnvToken(home))];
    cb({ responseHeaders: headers });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  broker = new BrokerProcess({
    codeRoot: CODE_ROOT, httpPort: preferredHttp, wsPort: preferredWs, authToken: readEnvToken(home), logPath: brokerLogPath(),
    env: { MAILSOCKET_HOME: process.env.MAILSOCKET_HOME || '', MAILSOCKET_PACKAGED: process.env.MAILSOCKET_PACKAGED || '' }
  });
  let brokerStarted = false; // exits before the first successful start are handled by startBroker (dialog with Retry)
  broker.on('exit', (e) => {
    if (quitting || restarting || !brokerStarted) return;
    log('broker exited', e, broker.failureSummary());
    recoverBroker(e);
  });

  if (!(await startBroker())) { app.exit(1); return; }
  brokerStarted = true;

  try {
    const r = installLauncher({ codeRoot: CODE_ROOT, home, version: app.getVersion() });
    log(`MCP launcher ${r.copied ? 'installed' : 'up to date'}: ${r.launcher}`);
  } catch (err) {
    log('MCP launcher install failed:', err.message);
  }

  let trayImage = nativeImage.createFromPath(ICON);
  if (!trayImage.isEmpty()) trayImage = trayImage.resize({ width: process.platform === 'darwin' ? 18 : 16, height: process.platform === 'darwin' ? 18 : 16 });
  tray = new Tray(trayImage);
  tray.on('click', openDashboard);
  refreshTray();
  setInterval(pollStatus, 5000).unref();
  pollStatus();

  createWindow();
  updaterCtl = updaterGlue.start({
    app, dialog, getWindow: () => win, codeRoot: CODE_ROOT, home, noUpdate: FLAGS.noUpdate || FLAGS.smoke,
    quitApp: () => app.quit(), onStatus: (t) => { statusText = t; refreshTray(); }, log
  });
  if (settings.openIn === 'browser' && !FLAGS.hidden) openExternal(origin + '/');

  app.on('activate', openDashboard); // macOS dock click
  app.on('window-all-closed', () => { /* stay in the tray */ });

  if (FLAGS.smoke) smokeTest();
}

// Clean shutdown: stop the broker first, then exit
app.on('before-quit', (e) => {
  if (quitting || !broker) return;
  e.preventDefault();
  quitting = true;
  statusText = 'Quitting...'; // stopping the broker cleanly can take a few seconds
  refreshTray();
  broker.stop().then((r) => { log('broker stopped', r); app.exit(0); });
});

/** CI check: window loads the dashboard, no CSP violation, then exit 0 (non-zero on any problem). */
function smokeTest() {
  const problems = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (/Content Security Policy|violates|Refused to/i.test(message)) problems.push(message.slice(0, 200));
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => problems.push(`load failed ${code} ${desc}`));
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      const info = await win.webContents.executeJavaScript(
        'JSON.stringify({ title: document.title, root: !!document.getElementById("root") && document.getElementById("root").children.length > 0, node: typeof require, proc: typeof process })'
      ).catch((err) => `{"error":"${err.message}"}`);
      console.log('SMOKE', info, 'problems:', JSON.stringify(problems));
      const parsed = JSON.parse(info);
      const ok = problems.length === 0 && parsed.node === 'undefined' && parsed.proc === 'undefined';
      quitting = true;
      await broker.stop();
      app.exit(ok ? 0 : 2);
    }, 2500);
  });
}

main().catch((err) => { console.error('[MailSocket app] fatal:', err); app.exit(1); });
