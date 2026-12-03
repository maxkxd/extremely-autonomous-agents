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

// On Windows a port held on one address still listens fine on another (another copy
// of the agency holds 5175 on "::", and a test on 0.0.0.0 passed), so: nothing
// answers on it, and it listens both ways the agency uses (all addresses, 127.0.0.1).
const answers = port =>
  new Promise(done => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.setTimeout(1000, () => (s.destroy(), done(false)));
    s.once('connect', () => (s.destroy(), done(true)));
    s.once('error', () => done(false));
  });
const listenable = (port, host) =>
  new Promise(done => {
    const s = net.createServer();
    s.once('error', () => done(false));
    s.once('listening', () => s.close(() => done(true)));
    s.listen(host ? { port, host } : { port });
  });
const portFree = async port => !(await answers(port)) && (await listenable(port)) && (await listenable(port, '127.0.0.1'));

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

// Before the agency stops (quit, update): every agent tab in the browsers closes, the
// hosted organization's agency's too. The agents' browsers stay open after the app, and
// a tab nothing knows any more would sit there for good. Pages kept for the person stay.
// A few seconds at most: quitting never waits on a browser that doesn't answer.
let tabsClosed = false;
async function closeAgentTabs() {
  if (tabsClosed || !server) return;
  tabsClosed = true;
  const post = p =>
    within(
      fetch(ORIGIN + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {}),
      4000,
    );
  await Promise.all([post('/api/browser/close-agent-tabs'), post('/hosted/api/browser/close-agent-tabs')]);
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
  // Gone (closed for an update that then didn't install, on a Mac): a new one.
  if (!win || win.isDestroyed()) {
    if (quitting || !app.isReady()) return;
    createWindow();
    win.once('ready-to-show', show);
    return;
  }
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
  await closeAgentTabs();
  await stopServer();
  app.quit();
}

// --- Updates ---------------------------------------------------------------------------------

// "Restart and update" restarts straight away: the window goes, the agency stops
// (as Quit does: a run in progress stops with it) and the update installs. The
// agency's state (active, on standby...) is kept, so it carries on as before.
// If the update can't install, the app comes back as it was and says so,
// rather than being left open with its agency stopped.
let updating = false;
let updateFailed = null; // called if the install doesn't happen
let notice = null; // the "downloading it again" box, closed once it's ready
let latest = null; // the newest update downloaded (electron-updater's info)
let stagedFor = null; // on a Mac: the version the system's updater has ready
let staged = () => {}; // on a Mac: called when the system's updater has one

// A box over the app window while it's showing, so clicking the app can't bury it
// behind (a box of its own went behind the window, out of reach); with the window
// in the tray, a box of its own.
const box = options => (win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));

const within = (promise, ms) => Promise.race([promise, new Promise(r => setTimeout(r, ms))]);

async function restartAndUpdate(autoUpdater) {
  if (updating) return;
  updating = true;
  if (win && !win.isDestroyed()) win.hide();
  tray?.setToolTip('Extremely Autonomous Agents - updating…');
  // Installed is what's newest now, not what was ready when the box first showed
  // (it can sit there for hours, and releases come out between): asked again, and
  // anything newer downloaded first. The agents keep working meanwhile.
  try {
    const before = latest?.version;
    const mac = process.platform === 'darwin';
    if (mac) stagedFor = null;
    const waitStaged = mac ? new Promise(r => (staged = r)) : null;
    const r = await within(autoUpdater.checkForUpdates(), 60_000);
    if (r?.isUpdateAvailable && r.downloadPromise) await within(r.downloadPromise, 20 * 60_000);
    // On a Mac the system's updater then takes it from electron-updater.
    if (mac) await within(waitStaged, 5 * 60_000);
    if (latest?.version !== before) log().write(`newer update found before installing: ${before} -> ${latest?.version}\n`);
  } catch (e) {
    log().write(`re-check before install failed: ${e?.message ?? e}\n`);
  }
  // The downloaded installer gone (an antivirus quarantined it, a clean-up removed
  // it): installing would quit the app and nothing would start again. Fetched anew.
  if (latest?.downloadedFile && !fs.existsSync(latest.downloadedFile)) {
    log().write(`update file gone (${latest.downloadedFile}): downloading it again\n`);
    updating = false;
    tray?.setToolTip('Extremely Autonomous Agents');
    show();
    notice = new AbortController();
    box({
      signal: notice.signal,
      type: 'warning',
      title: 'The update needs downloading again',
      message: 'The downloaded update is gone (an antivirus may have removed it).',
      detail: "It is being downloaded again; you'll be asked once it's ready. The app carries on as it is.",
    });
    return 'again';
  }
  quitting = true;
  await closeAgentTabs();
  await stopServer();
  // Still here a while later: the install didn't happen.
  const timer = setTimeout(() => updateFailed?.(new Error('The update did not start.')), 120_000);
  updateFailed = e => {
    clearTimeout(timer);
    updateFailed = null;
    updating = false;
    quitting = false;
    tabsClosed = false;
    log().write(`update failed: ${e?.message ?? e}\n`);
    tray?.setToolTip('Extremely Autonomous Agents');
    restarts = 0;
    startServer();
    void waitForServer().then(() => {
      if (win && !win.isDestroyed()) win.loadURL(ORIGIN);
      show();
      box({
        type: 'warning',
        title: "The update didn't install",
        message: "The update didn't install, so the app carried on as it was.",
        detail:
          process.platform === 'darwin'
            ? 'On a Mac this happens when the app runs from the downloaded disk image or Downloads: drag it to Applications, open it from there and update again.'
            : `What happened is in:\n${path.join(LOGS, 'agency.log')}`,
      });
    });
  };
  try {
    autoUpdater.quitAndInstall(true, true);
  } catch (e) {
    updateFailed?.(e);
  }
}

// Before this version, an update put the agencies on standby first and noted how they
// were: each one back to how it was. The organization's agency this computer hosts
// (/hosted/api) starts after this computer's own, so it is tried until it answers:
// once, straight away, it wasn't up yet, the note was deleted anyway, and the
// organization was left on standby for good after every update.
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
  // On a Mac this has the system's updater fetch the update as soon as it's
  // downloaded, so "Restart and update" doesn't wait for it then. Anywhere, an
  // update that's downloaded also installs when the app quits.
  autoUpdater.autoInstallOnAppQuit = true;
  const mac = process.platform === 'darwin';
  // On a Mac, asked once the system's updater has it too: then the restart is immediate.
  if (mac)
    require('electron').autoUpdater.on('update-downloaded', () => {
      stagedFor = latest?.version ?? null;
      staged();
      offer();
    });
  autoUpdater.on('update-downloaded', info => {
    latest = info;
    offer();
  });

  // One "Update ready" box, naming the newest: a newer one downloaded while it's
  // open replaces it rather than opening a second.
  let asked = null;
  let openBox = null; // { version, abort }
  function offer() {
    if (updating || !latest || (mac && stagedFor !== latest.version)) return;
    if (openBox) {
      if (openBox.version === latest.version) return;
      openBox.abort.abort(); // replaced: its answer is ignored
      openBox = null;
    } else if (asked === latest.version) return; // a later check found the same one
    void ask(latest.version);
  }
  async function ask(version) {
    asked = version;
    notice?.abort();
    notice = null;
    const mine = { version, abort: new AbortController() };
    openBox = mine;
    const { response } = await box({
      signal: mine.abort.signal,
      type: 'info',
      buttons: ['Restart and update', 'Later'],
      // It pops up over whatever the person is typing in: Enter there mustn't restart
      // the app and stop the agents' work, so Enter is Later. Restarting is a click.
      defaultId: 1,
      cancelId: 1,
      title: 'Update ready',
      message: `Version ${version} is ready.`,
      detail: 'The app restarts now; anything an agent is doing right now stops, and the agents carry on after the update. Later: it installs the next time the app quits.',
    });
    if (mine.abort.signal.aborted) return; // replaced by a newer one
    openBox = null;
    if (response === 0 && (await restartAndUpdate(autoUpdater)) === 'again') {
      asked = null;
      check();
    }
  }
  autoUpdater.on('error', e => {
    log().write(`update failed: ${e?.message ?? e}\n`);
    staged(); // a Mac: waiting for the system's updater ends there too
    updateFailed?.(e);
  });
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
app.on('before-quit', event => {
  quitting = true;
  // Quit some other way (an update installing on quit, the system menu): agent tabs
  // close first, then the quit goes on.
  if (server && !tabsClosed) {
    event.preventDefault();
    void closeAgentTabs().finally(() => app.quit());
  }
});
// However it ends (signing out of Windows, a crash in here), the agency doesn't outlive it.
app.on('will-quit', () => {
  if (server && process.platform === 'win32') execFile('taskkill', ['/pid', String(server.pid), '/T', '/F'], () => {});
  else server?.kill();
});
