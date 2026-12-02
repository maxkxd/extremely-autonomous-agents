// The desktop app (docs/packaging.md): starts this computer's agency (apps/server)
// with Electron's own Node (ELECTRON_RUN_AS_NODE), shows the app it serves, and keeps the agency
// running in the tray when the window closes - agents work in the background.
// Updates come from GitHub Releases; before one installs, the agency is put on
// standby and running agents finish, so no run is cut off. The Microsoft Store
// package (process.windowsStore) is updated by the Store instead.

const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, powerSaveBlocker, safeStorage, shell } = require('electron');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

// Fixed, not picked at random: a service's sign-in comes back to 127.0.0.1:5175,
// and that's the address people register with Google, Zoho and the like.
// (EAA_*_PORT only to try a build beside a running development server.)
const PORTS = { app: Number(process.env.EAA_APP_PORT) || 5175, hooks: Number(process.env.EAA_HOOKS_PORT) || 5176, hosted: Number(process.env.EAA_HOSTED_PORT) || 5185 };
const ORIGIN = `http://127.0.0.1:${PORTS.app}`;

// Packaged: everything is in resources. Run from the repo (npm start): the repo's own folders.
const RES = app.isPackaged ? process.resourcesPath : path.join(__dirname, 'build', 'stage');
const SERVER_DIR = app.isPackaged ? path.join(RES, 'server') : path.join(__dirname, '..', 'server');
const UI_DIR = app.isPackaged ? path.join(RES, 'ui') : path.join(__dirname, '..', 'desktop', 'dist');
// The EXTREMELY extension the agents' profiles load (apps/server/src/runner/agent-profiles.ts).
const EXTENSION_DIR = app.isPackaged ? path.join(RES, 'extension') : path.join(__dirname, '..', 'person-chrome');
// The browser the agents' profiles open in, shipped with the app (scripts/stage-browser.cjs).
const BROWSER_DIR = app.isPackaged ? path.join(RES, 'browser') : path.join(__dirname, 'build', 'stage', `browser-${process.arch}`);
// Electron is Node too: run as Node, it starts the agency - and whatever the agency
// starts with process.execPath (an organisation it hosts, the plugin sandbox),
// since they inherit ELECTRON_RUN_AS_NODE. One runtime shipped, not two.
const NODE = app.isPackaged ? process.execPath : 'node';

const DATA = path.join(app.getPath('userData'), 'data');
const LOGS = path.join(app.getPath('userData'), 'logs');
const RESUME_FILE = path.join(app.getPath('userData'), 'resume-after-update.json');
const PREFS_FILE = path.join(app.getPath('userData'), 'prefs.json');

// --- Keeping the computer awake ---------------------------------------------------------------
// Agents only work while the computer is on and awake, so by default the app keeps
// it from going to sleep by itself (the screen can still turn off). A switch in the
// tray turns it off; closing the lid or shutting down still stops the agents.
const prefs = (() => {
  try {
    return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
  } catch {
    return {};
  }
})();
const keepAwakeOn = () => prefs.keepAwake !== false;
let awakeBlock = null;
function applyKeepAwake() {
  if (keepAwakeOn() && awakeBlock == null) awakeBlock = powerSaveBlocker.start('prevent-app-suspension');
  if (!keepAwakeOn() && awakeBlock != null) {
    powerSaveBlocker.stop(awakeBlock);
    awakeBlock = null;
  }
}
function setKeepAwake(on) {
  prefs.keepAwake = on;
  try {
    fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2));
  } catch {
    // Not saved: it still applies until the app restarts.
  }
  applyKeepAwake();
}

// --- The PATH on a Mac or Linux --------------------------------------------------------------
// Opened from Finder or a launcher, the app gets a bare PATH (/usr/bin:/bin...), so the
// agency wouldn't find Claude Code, Homebrew's programs or anything else the person
// installed. Their login shell's PATH is the one they see in a terminal: use that,
// plus the usual install folders in case the shell says nothing.
function fixPath() {
  if (process.platform === 'win32' || !app.isPackaged) return;
  const home = app.getPath('home');
  let fromShell = '';
  try {
    const out = require('node:child_process').execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    fromShell = /__PATH__(.*)__PATH__/s.exec(out)?.[1] ?? '';
  } catch {
    // A slow or broken shell profile: the usual folders below still apply.
  }
  const usual = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const all = [...fromShell.split(':'), ...(process.env.PATH ?? '').split(':'), ...usual].filter(Boolean);
  process.env.PATH = [...new Set(all)].join(':');
}
fixPath();

let server = null;
let quitting = false;
let restarts = 0;
let win = null;
let tray = null;

// --- One copy only ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => show());
  app.whenReady().then(start);
}

// --- The agency ------------------------------------------------------------------------------

const portFree = port =>
  new Promise(done => {
    const s = net.createServer();
    s.once('error', () => done(false));
    s.once('listening', () => s.close(() => done(true)));
    s.listen(port, '0.0.0.0');
  });

function log() {
  fs.mkdirSync(LOGS, { recursive: true });
  return fs.createWriteStream(path.join(LOGS, 'agency.log'), { flags: 'a' });
}

// The agency's vault key (its API keys and the agents' passwords), locked to this
// Windows account: sealed with the system's own protection, never left on disk as
// plain text. The server made one beside the vault before: it's sealed and removed.
// (No system protection here: the server keeps its own key file, as before.)
const SEALED_KEY = path.join(app.getPath('userData'), 'vault-key.sealed');
function vaultKey() {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  const plain = path.join(DATA, 'vault.key');
  if (fs.existsSync(SEALED_KEY)) {
    try {
      return safeStorage.decryptString(fs.readFileSync(SEALED_KEY));
    } catch {
      return undefined; // can't open it here: the server falls back to its own file
    }
  }
  const key = fs.existsSync(plain) ? fs.readFileSync(plain, 'utf8').trim() : require('node:crypto').randomBytes(32).toString('base64');
  fs.writeFileSync(SEALED_KEY, safeStorage.encryptString(key));
  fs.rmSync(plain, { force: true });
  return key;
}

function startServer() {
  const out = log();
  out.write(`\n--- started ${new Date().toISOString()} ---\n`);
  server = spawn(NODE, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(PORTS.app),
      HOOKS_PORT: String(PORTS.hooks),
      EAA_HOSTED_PORT: String(PORTS.hosted),
      EAA_DATA_DIR: DATA,
      EAA_VAULT_KEY: vaultKey(),
      EAA_UI_DIR: UI_DIR,
      EAA_EXTENSION_DIR: EXTENSION_DIR,
      EAA_BROWSER_DIR: BROWSER_DIR,
      EAA_APP_PID: String(process.pid), // it stops if the app goes (hosting.ts)
      NODE_ENV: 'production',
      ELECTRON_RUN_AS_NODE: app.isPackaged ? '1' : undefined,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.pipe(out, { end: false });
  server.stderr.pipe(out, { end: false });
  server.on('exit', code => {
    server = null;
    out.write(`--- stopped (${code}) ${new Date().toISOString()} ---\n`);
    if (quitting) return;
    // It fell over: start it again, waiting longer each time; after five, say so.
    if (restarts++ < 5) setTimeout(startServer, 1000 * 2 ** restarts);
    else dialog.showErrorBox('The agency stopped', `It kept stopping. What it said is in:\n${path.join(LOGS, 'agency.log')}`);
  });
}

// Stopped with everything it started (an organisation's agency it hosts, tools' processes).
function stopServer() {
  if (!server) return Promise.resolve();
  const pid = server.pid;
  return new Promise(done => {
    server.once('exit', done);
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    else server.kill();
    setTimeout(done, 5000);
  });
}

async function api(pathname, body) {
  const res = await fetch(ORIGIN + pathname, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${pathname}: ${res.status}`);
  return res.json();
}

async function waitForServer(ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      await api('/api/runner/agency');
      return true;
    } catch {
      await new Promise(r => setTimeout(r, 300));
    }
  }
  return false;
}

// --- The window and tray ---------------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#141414',
    title: 'Extremely Autonomous Agents',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    // backgroundThrottling off: the page keeps its timers at full speed while it's
    // behind the browser or in the tray. A sign-in for an organization hosted
    // elsewhere waits on this page to pass it on (handOffSignIns in account.ts);
    // throttled, that took up to a minute per check and the sign-in page hung.
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  win.loadURL(ORIGIN);
  win.once('ready-to-show', () => {
    if (!process.argv.includes('--hidden')) show();
  });
  // Anything that isn't the app (a service's sign-in, a docs link) opens in the person's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN)) {
      e.preventDefault();
      if (/^https?:/.test(url)) void shell.openExternal(url);
    }
  });
  // Closing the window keeps the agency working; Quit (tray) stops it.
  win.on('close', e => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
      // The first time, say so: closing looked like quitting, and the agents kept working.
      if (!prefs.toldTray && tray) {
        tray.displayBalloon?.({ title: 'Your agents are still working', content: 'The app is in the tray. Right-click its icon and choose Quit to stop the agents.' });
        prefs.toldTray = true;
        try {
          fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2));
        } catch {
          // Said again next time, then.
        }
      }
    }
  });
}

// The first time it's shown it fills the screen (maximized, not full screen): the
// default size was small. After that it's however the person left it.
let shownOnce = false;
function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!shownOnce) win.maximize();
  shownOnce = true;
  win.show();
  win.focus();
}

// The Store package can't use the Run key: Windows starts it through the package's
// startup task (build/appx-extensions.xml), which only the person can turn on, in Settings.
const startWithWindows = () =>
  process.platform === 'linux'
    ? null // Electron can't set a login item on Linux: the desktop's own startup settings do it.
    : process.windowsStore
    ? { label: 'Start with Windows…', click: () => void shell.openExternal('ms-settings:startupapps') }
    : {
        label: process.platform === 'darwin' ? 'Open at login' : 'Start with Windows',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: item => {
          app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] });
          tray.setContextMenu(trayMenu());
        },
      };

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Open', click: show },
    ...[startWithWindows()].filter(Boolean),
    {
      label: 'Keep this computer awake while agents work',
      type: 'checkbox',
      checked: keepAwakeOn(),
      click: item => {
        setKeepAwake(item.checked);
        tray.setContextMenu(trayMenu());
      },
    },
    { type: 'separator' },
    { label: 'Quit (stops the agents)', click: () => quit() },
  ]);
}

function createTray() {
  // The icon is 512 px: a Mac's menu bar and Linux's panels show an image at its own size.
  const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
  tray = new Tray(process.platform === 'win32' ? icon : icon.resize({ height: process.platform === 'darwin' ? 18 : 22 }));
  tray.setToolTip('Extremely Autonomous Agents');
  tray.setContextMenu(trayMenu());
  tray.on('click', show);
}

async function quit() {
  quitting = true;
  await stopServer();
  app.quit();
}

// --- Updates ---------------------------------------------------------------------------------

// Both agencies this computer runs: its own, and an organisation's it hosts (if any).
const AGENCIES = ['/api', '/hosted/api'];

async function drainThenInstall(autoUpdater) {
  const before = {};
  for (const a of AGENCIES) {
    try {
      before[a] = (await api(`${a}/runner/agency`)).state;
      if (before[a] === 'active') await api(`${a}/runner/agency`, { state: 'standby' });
    } catch {
      // no organisation hosted here
    }
  }
  fs.writeFileSync(RESUME_FILE, JSON.stringify(before));
  // Running agents finish (at most half an hour).
  const end = Date.now() + 30 * 60_000;
  while (Date.now() < end) {
    let running = 0;
    for (const a of Object.keys(before)) {
      try {
        running += Object.values(await api(`${a}/runner/agents?days=1`)).filter(x => x.running).length;
      } catch {
        // gone
      }
    }
    if (!running) break;
    await new Promise(r => setTimeout(r, 5000));
  }
  quitting = true;
  await stopServer();
  autoUpdater.quitAndInstall(true, true);
}

// After an update: each agency back to how it was. The organization's agency this
// computer hosts (/hosted/api) starts after this computer's own, so it is tried until
// it answers: once, straight away, it wasn't up yet, the note was deleted anyway, and
// the organization was left on standby for good after every update.
async function resumeAfterUpdate() {
  if (!fs.existsSync(RESUME_FILE)) return;
  let before = {};
  try {
    before = JSON.parse(fs.readFileSync(RESUME_FILE, 'utf8'));
  } catch {
    fs.rmSync(RESUME_FILE, { force: true });
    return;
  }
  const left = new Set(Object.entries(before).filter(([, state]) => state === 'active').map(([a]) => a));
  const end = Date.now() + 3 * 60_000;
  while (left.size && Date.now() < end) {
    for (const a of [...left]) {
      try {
        await api(`${a}/runner/agency`, { state: 'active' });
        left.delete(a);
      } catch {
        // not up yet
      }
    }
    if (left.size) await new Promise(r => setTimeout(r, 2000));
  }
  if (left.size) log().write(`after the update, couldn't resume ${[...left].join(', ')}: it stays on standby\n`);
  fs.rmSync(RESUME_FILE, { force: true });
}

function watchForUpdates() {
  // The Store updates its own package.
  if (!app.isPackaged || process.windowsStore) return;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoInstallOnAppQuit = false; // only through drainThenInstall, never mid-run
  autoUpdater.on('update-downloaded', async info => {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      buttons: ['Restart and update', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'Update ready',
      message: `Version ${info.version} is ready.`,
      detail: 'Agents go on standby and any run in progress finishes first, then the app restarts. They carry on as before afterwards.',
    });
    if (response === 0) await drainThenInstall(autoUpdater);
  });
  autoUpdater.on('error', e => log().write(`update check failed: ${e.message}\n`));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * 3_600_000);
}

// --- Start -----------------------------------------------------------------------------------

// A Mac needs its menu bar for the keys everyone uses there (Cmd+C, Cmd+V, Cmd+Q...).
// Quit there stops the agents, as the tray's does. Elsewhere, no menu.
function appMenu() {
  if (process.platform !== 'darwin') return null;
  return Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { label: 'Quit (stops the agents)', accelerator: 'Cmd+Q', click: () => quit() }],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]);
}

async function start() {
  Menu.setApplicationMenu(appMenu());
  const busy = [];
  for (const [name, port] of Object.entries(PORTS)) if (!(await portFree(port))) busy.push(`${port} (${name})`);
  if (busy.length) {
    dialog.showErrorBox(
      'Another program is using the agency\'s ports',
      `Port ${busy.join(', ')} is in use - most likely another copy of the agency, or a development server. Close it and open the app again.`,
    );
    app.exit(1);
    return;
  }
  startServer();
  createTray();
  applyKeepAwake();
  createWindow();
  if (!(await waitForServer())) {
    dialog.showErrorBox('The agency didn\'t start', `What it said is in:\n${path.join(LOGS, 'agency.log')}`);
    return;
  }
  restarts = 0;
  win.loadURL(ORIGIN);
  void resumeAfterUpdate(); // may wait on the hosted agency: never holds up the rest
  watchForUpdates();
}

// A Mac: clicking the app in the Dock brings the window back.
app.on('activate', () => show());
app.on('window-all-closed', () => {
  // The tray keeps it running.
});
app.on('before-quit', () => {
  quitting = true;
});
// However it ends (signing out of Windows, a crash in here), the agency doesn't outlive it.
app.on('will-quit', () => {
  if (server && process.platform === 'win32') execFile('taskkill', ['/pid', String(server.pid), '/T', '/F'], () => {});
  else server?.kill();
});
