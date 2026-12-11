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
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, session } = require('electron');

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
let statusText = 'Starting...';
let updaterCtl = null;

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
    width: 1280, height: 820, show: false, title: 'MailSocket', icon: ICON, backgroundColor: '#0f1115',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false }
  });
  win.removeMenu();
  // Pin navigation to the local dashboard; everything else opens in the system browser
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) { e.preventDefault(); openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } }); // keep running in the tray
  win.once('ready-to-show', () => { if (!FLAGS.hidden && settings.openIn === 'window') win.show(); });
  win.loadURL(origin + '/');
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.toString());
  } catch (_) { /* not a URL */ }
}

function openDashboard() {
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
    ? `Broker running${s.projectCount === null ? '' : ` - ${s.projectCount} project${s.projectCount === 1 ? '' : 's'}`}`
    : (broker.running ? 'Broker not answering' : 'Broker stopped');
  refreshTray();
}

async function startBroker() {
  const busy = await broker.portConflicts();
  if (busy.length) {
    dialog.showErrorBox('MailSocket cannot start',
      `Port${busy.length > 1 ? 's' : ''} ${busy.join(' and ')} ${busy.length > 1 ? 'are' : 'is'} already in use.\n\n` +
      'Another copy of the MailSocket broker (for example "npm start") or another program is using it. Close it and start MailSocket again.');
    return false;
  }
  try {
    await broker.start();
    return true;
  } catch (err) {
    dialog.showErrorBox('MailSocket broker did not start', String(err.message).slice(0, 800));
    return false;
  }
}

async function restartBroker() {
  statusText = 'Restarting broker...';
  refreshTray();
  await broker.stop();
  await startBroker();
  pollStatus();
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
  const httpPort = Number(process.env.MAILBOX_HTTP_PORT || cfg.httpPort || 8766);
  const wsPort = Number(process.env.MAILBOX_WS_PORT || cfg.port || 8765);
  origin = `http://127.0.0.1:${httpPort}`;

  // No remote content: CSP on our own responses, deny every permission prompt
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    const headers = { ...details.responseHeaders };
    if (details.url.startsWith(origin)) headers['Content-Security-Policy'] = [csp(httpPort, wsPort, readEnvToken(home))];
    cb({ responseHeaders: headers });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  broker = new BrokerProcess({
    codeRoot: CODE_ROOT, httpPort, wsPort, authToken: readEnvToken(home),
    env: { MAILSOCKET_HOME: process.env.MAILSOCKET_HOME || '', MAILSOCKET_PACKAGED: process.env.MAILSOCKET_PACKAGED || '' }
  });
  broker.on('exit', (e) => {
    if (quitting) return;
    statusText = 'Broker stopped unexpectedly';
    refreshTray();
    log('broker exited', e, broker.logTail.slice(-5));
  });

  if (!(await startBroker())) { app.exit(1); return; }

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
