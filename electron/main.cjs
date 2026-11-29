// ManimUI – Electron main process
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mcp = require('./mcp-server.cjs');

// IPC handlers stay callable from the main process itself: the project service (MCP) reuses the
// same rename / duplicate / trash / version-history code as the window.
const localHandlers = new Map();
{
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => { localHandlers.set(channel, fn); return handle(channel, fn); };
}
const invokeLocal = (channel, ...args) => localHandlers.get(channel)({ sender: null }, ...args);

// When an AppImage update is installed on quit, electron-updater runs the NEW AppImage once with
// this set so it can finish installing; there is nothing to install, so leave at once instead of
// opening a second window while the old one is quitting.
if (process.env.APPIMAGE_EXIT_AFTER_INSTALL === 'true') process.exit(0);

const ROOT = path.join(__dirname, '..');
// A packaged build (Linux AppImage / .deb, Mac .app, Windows install) carries the engine, a
// standalone Python with ManimGL, ffmpeg and the search model next to app.asar in resources/; from
// source they live in engine/.
const WIN = process.platform === 'win32';
const BUNDLED = app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'python'));
const RES = BUNDLED ? process.resourcesPath : null;
const ENGINE_DIR = BUNDLED ? path.join(RES, 'engine') : path.join(ROOT, 'engine');
// python-build-standalone keeps python.exe (and our ffmpeg.exe) at the top on Windows, in bin/ elsewhere
const PY_BIN = BUNDLED ? (WIN ? path.join(RES, 'python') : path.join(RES, 'python', 'bin')) : null;
const PYTHON = process.env.MANIMUI_PYTHON || (BUNDLED ? path.join(PY_BIN, WIN ? 'python.exe' : 'python3')
  : path.join(ENGINE_DIR, '.venv', WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python'));
// Windows builds also carry Mesa's software OpenGL (llvmpipe), used only when the PC has no working
// OpenGL 3.3 driver (VMs, remote desktop, very old GPUs): the engine then says GLFAIL and is
// restarted on it. MANIMUI_SOFTWARE_GL=1 forces it.
const MESA_DIR = BUNDLED && WIN ? path.join(RES, 'mesa') : null;
let softwareGL = WIN && process.env.MANIMUI_SOFTWARE_GL === '1';
// "Install LaTeX" (electron/latex.cjs): TinyTeX in its standard per-user folder, which the engine
// also searches (MANIMUI_TINYTEX_DIR tells it the exact folder)
const latex = require('./latex.cjs').createLatexInstaller({
  python: PYTHON,
  fetch: (url, opts) => require('electron').net.fetch(url, opts), // system proxy + certificates
  onState: (s) => send('latex:state', s),
});
// AppImages can't ship the setuid chrome-sandbox, and Ubuntu 24.04+ blocks the user-namespace
// sandbox for unconfined apps, so Electron would abort at launch. The app only loads its own files.
if (process.platform === 'linux' && process.env.APPIMAGE) app.commandLine.appendSwitch('no-sandbox');
const DATA_DIR = process.env.MANIMUI_DATA || path.join(app.getPath('userData'), 'engine-data');
const AUTOSAVE = path.join(app.getPath('userData'), 'autosave.manimui');

let win = null;
let engine = null;
let enginePort = null;
let engineReady = null;
let quitting = false;
let restarts = 0;

nativeTheme.themeSource = 'dark';

// ------------------------------------------------------------------ account / plan
// Free or Pro. Until accounts exist this comes from MANIMUI_PLAN or userData/account.json
// ({"plan": "pro"}). The engine gets it too and enforces it: on Free every mobject made from a
// project is public.
const ACCOUNT_FILE = path.join(app.getPath('userData'), 'account.json');
function account() {
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8')) || {}; } catch (e) { /* none */ }
  const plan = String(process.env.MANIMUI_PLAN || stored.plan || 'free').toLowerCase() === 'pro' ? 'pro' : 'free';
  let name = stored.name;
  if (!name) try { name = require('os').userInfo().username; } catch (e) { name = 'me'; }
  return { plan, name };
}

function startEngine() {
  engineReady = new Promise((resolve, reject) => {
    if (!fs.existsSync(PYTHON)) {
      reject(new Error(`Python environment not found at ${PYTHON}. ${BUNDLED ? 'The installation looks incomplete — reinstall ManimUI.' : 'Run ./setup.sh first.'}`));
      return;
    }
    const env = { ...process.env, PYTHONWARNINGS: 'ignore', MANIMUI_PLAN: account().plan, MANIMUI_AUTHOR: account().name, MANIMUI_TINYTEX_DIR: latex.dir };
    // Windows spells it "Path", and a spread copy of process.env is case-sensitive: setting PATH
    // next to it would leave the child with two (which one wins is undefined)
    const PK = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    // files without an explicit encoding (scene.py with "π", JSON…) would be cp1252 there
    if (WIN) env.PYTHONUTF8 = '1';
    let cwd = ENGINE_DIR;
    if (BUNDLED) {
      // the install dir is read-only: manimgl writes videos/ etc. relative to the cwd
      fs.mkdirSync(DATA_DIR, { recursive: true });
      cwd = DATA_DIR;
      env[PK] = `${PY_BIN}${path.delimiter}${env[PK] || ''}`; // bundled ffmpeg
      env.PYTHONNOUSERSITE = '1';
      env.PYTHONDONTWRITEBYTECODE = '1'; // precompiled at build time; never write into the (signed) bundle
      // apps opened from Finder/Dock get PATH=/usr/bin:/bin:… — add MacTeX (LaTeX for Tex) and Homebrew
      if (process.platform === 'darwin') env[PK] += ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin'].map((d) => path.delimiter + d).join('');
      if (softwareGL && MESA_DIR && fs.existsSync(path.join(MESA_DIR, 'opengl32.dll'))) {
        env.GLCONTEXT_WIN_LIBGL = path.join(MESA_DIR, 'opengl32.dll'); // read by glcontext (moderngl)
        env.GALLIUM_DRIVER = 'llvmpipe';
        env[PK] = `${MESA_DIR}${path.delimiter}${env[PK]}`; // where Mesa's opengl32.dll finds libgallium_wgl.dll
      }
      delete env.PYTHONHOME;
      delete env.PYTHONPATH;
      const model = path.join(RES, 'models', 'bge-small-en-v1.5');
      if (!env.MANIMUI_EMBED_MODEL && fs.existsSync(model)) env.MANIMUI_EMBED_MODEL = model;
    }
    const proc = spawn(PYTHON, ['-u', path.join(ENGINE_DIR, 'server.py'), '--port', '0', '--data', DATA_DIR], { cwd, env });
    engine = proc;
    let buf = '';
    let resolved = false;
    let glFailed = false;
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      if (/GLFAIL/.test(buf)) glFailed = true;
      const m = buf.match(/READY (\d+)/);
      if (m && !resolved) {
        resolved = true;
        enginePort = Number(m[1]);
        resolve(enginePort);
        if (win) win.webContents.send('engine:port', enginePort);
      }
    });
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      if (process.env.MANIMUI_VERBOSE) process.stderr.write(s);
    });
    proc.on('exit', (code) => {
      engine = null;
      if (!resolved && glFailed && !softwareGL && MESA_DIR && fs.existsSync(path.join(MESA_DIR, 'opengl32.dll')) && !quitting) {
        console.error('[main] no usable OpenGL driver: restarting the engine on software rendering (Mesa llvmpipe)');
        softwareGL = true;
        startEngine().then(resolve, reject);
        return;
      }
      if (!resolved) {
        const why = glFailed ? ` OpenGL 3.3 is not available: ${(buf.match(/GLFAIL ([^\n]*)/) || [])[1] || ''}. Update the graphics driver.` : '';
        reject(new Error(`Engine exited before it was ready (code ${code}).${why}`));
      }
      if (!quitting && restarts < 5) {
        restarts += 1;
        console.error(`[main] engine exited (${code}), restarting…`);
        if (win) win.webContents.send('engine:status', 'restarting');
        setTimeout(startEngine, 500);
      }
    });
  });
  return engineReady;
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Project', accelerator: 'CmdOrCtrl+N', click: () => send('menu', 'new') },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => send('menu', 'open') },
        { label: 'Projects…', accelerator: 'CmdOrCtrl+P', click: () => send('menu', 'projects') },
        { label: 'Open Example Project', click: () => send('menu', 'example') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send('menu', 'save') },
        { label: 'Save As…', accelerator: 'Shift+CmdOrCtrl+S', click: () => send('menu', 'saveAs') },
        { type: 'separator' },
        { label: 'Import Media…', accelerator: 'CmdOrCtrl+I', click: () => send('menu', 'import') },
        { label: 'Export Video…', accelerator: 'CmdOrCtrl+E', click: () => send('menu', 'export') },
        { label: 'Export ManimGL Code…', click: () => send('menu', 'exportCode') },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit' }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => send('menu', 'undo') },
        { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: () => send('menu', 'redo') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Code Panel', accelerator: 'CmdOrCtrl+Shift+C', click: () => send('menu', 'toggleCode') },
        { label: 'AI Agent', accelerator: 'CmdOrCtrl+L', click: () => send('menu', 'agent') },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => send('menu', 'settings') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1680,
    height: 1020,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#15161a',
    title: 'ManimUI',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    ...(process.platform === 'linux' ? { icon: path.join(ROOT, 'packaging', 'icon.png') } : {}),
    trafficLightPosition: { x: 14, y: 22 }, // centred on the project tabs (Chrome-style)
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  if (process.env.VITE_DEV_URL) win.loadURL(process.env.VITE_DEV_URL);
  else win.loadFile(path.join(ROOT, 'dist', 'index.html'));
  win.once('ready-to-show', () => {
    if (!process.env.MANIMUI_HIDDEN) win.show();
  });
  win.on('close', (e) => {
    // Let the renderer write the project to disk before the window goes away.
    const w = win;
    if (!w || w.__msFlushed || w.webContents.isCrashed()) return;
    e.preventDefault();
    flushRenderer(w).then(() => { if (!w.isDestroyed()) w.close(); });
  });
  win.on('closed', () => { win = null; mcp.rendererGone(); });
  // a reload drops the renderer's tool handler until it announces itself again
  win.webContents.on('did-start-navigation', (_e, _url, inPlace, isMain) => { if (isMain && !inPlace) mcp.rendererGone(); });
}

/** Ask the renderer to write the open project to disk (at most 2.5 s); afterwards the window closes without asking again. */
function flushRenderer(w) {
  if (w.__msFlushing) return w.__msFlushing;
  w.__msFlushing = new Promise((resolve) => {
    const done = () => {
      ipcMain.removeListener('app:flushed', onFlushed);
      w.__msFlushed = true;
      resolve();
    };
    const onFlushed = (ev) => { if (ev.sender === w.webContents) done(); };
    ipcMain.on('app:flushed', onFlushed);
    setTimeout(done, 2500);
    if (!w.isDestroyed()) w.webContents.send('app:closing');
    else done();
  });
  return w.__msFlushing;
}

// ------------------------------------------------------------------ IPC
ipcMain.handle('engine:port', async () => {
  try {
    return await engineReady;
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

ipcMain.handle('project:open', async () => {
  if (process.env.MANIMUI_TEST_OPEN_PATH) {
    const p = process.env.MANIMUI_TEST_OPEN_PATH;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    touchRecent(p);
    return { path: p, data };
  }
  const r = await dialog.showOpenDialog(win, {
    title: 'Open project',
    filters: [{ name: 'ManimUI Project', extensions: ['manimui', 'json'] }],
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const p = r.filePaths[0];
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  touchRecent(p);
  return { path: p, data };
});

/** macOS privacy protection (TCC) refuses Documents/Desktop/Downloads/iCloud access with EPERM even
 *  though the POSIX permissions are fine — typically after the Electron binary changed (npm install,
 *  update) and lost its earlier grant. Say so instead of a raw "operation not permitted". */
const BLOCKED_MSG = 'macOS is blocking ManimUI from reading this folder. Allow it in System Settings → Privacy & Security → Files & Folders (or Full Disk Access), then reopen the Projects panel.';
function isPrivacyBlock(e) { return process.platform === 'darwin' && e && e.code === 'EPERM'; }
function readProjectFile(p) {
  try { return fs.readFileSync(p, 'utf8'); }
  catch (e) { if (isPrivacyBlock(e)) throw new Error(BLOCKED_MSG); throw e; }
}

ipcMain.handle('project:read', async (_e, p) => {
  const data = JSON.parse(readProjectFile(p));
  touchRecent(p);
  return { path: p, data };
});

ipcMain.handle('project:save', async (_e, { path: p, data, saveAs }) => {
  let target = p || process.env.MANIMUI_TEST_SAVE_PATH;
  if (!target && !saveAs && fileAutosave()) target = uniqueProjectPath(projectsDir(true), safeFileName(data && data.settings && data.settings.name));
  if (!target || saveAs) {
    const r = await dialog.showSaveDialog(win, {
      title: 'Save project',
      defaultPath: path.join(projectsDir(true), safeFileName(data && data.settings && data.settings.name) + '.manimui'),
      filters: [{ name: 'ManimUI Project', extensions: ['manimui'] }],
    });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  // Save As to another file is a copy: it starts with its own history (branched from this one)
  let out = withHid(data, p || null);
  if (p && target !== p && out && out.historyId) out = { ...out, historyId: forkHistory(out.historyId) };
  else if (!p) out = withHid(data, target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeAtomic(target, JSON.stringify(out, null, 2));
  app.addRecentDocument(target);
  touchRecent(target);
  return target;
});

// ------------------------------------------------------------------ projects browser
// Recent projects (most recent first) live in userData; every .manimui in the projects folder
// (~/Documents/ManimUI) is listed too. Thumbnails are cached per path, keyed by file mtime.
const RECENTS = process.env.MANIMUI_RECENTS || path.join(app.getPath('userData'), 'recent-projects.json');
const THUMBS = path.join(path.dirname(RECENTS), 'project-thumbs');
const MAX_RECENTS = 60;
// Liked projects (paths), shown with a heart and listed first; follows renames, dropped on trash.
const FAVORITES = path.join(path.dirname(RECENTS), 'favorite-projects.json');

function readFavorites() {
  try {
    const j = JSON.parse(fs.readFileSync(FAVORITES, 'utf8'));
    return Array.isArray(j) ? j.filter((p) => typeof p === 'string') : [];
  } catch (e) {
    return [];
  }
}

function writeFavorites(list) {
  try {
    fs.mkdirSync(path.dirname(FAVORITES), { recursive: true });
    fs.writeFileSync(FAVORITES, JSON.stringify([...new Set(list)], null, 2));
  } catch (e) { /* ignore */ }
}

/** A liked file moved (rename / autosave following the project name): keep the like. */
function moveFavorite(from, to) {
  const f = readFavorites();
  if (f.includes(from)) writeFavorites(f.map((p) => (p === from ? to : p)));
}

function projectsDir(create = false) {
  const d = process.env.MANIMUI_PROJECTS_DIR || path.join(app.getPath('documents'), 'ManimUI');
  if (create) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* read-only */ } }
  return d;
}

function safeFileName(name) {
  const n = String(name || 'Untitled').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  return n || 'Untitled';
}

/** Projects are saved automatically into the projects folder. Tests that disable autosave
 *  (and don't point MANIMUI_PROJECTS_DIR somewhere temporary) never touch ~/Documents. */
function fileAutosave() {
  return !process.env.MANIMUI_NO_AUTOSAVE || !!process.env.MANIMUI_PROJECTS_DIR;
}

/** "<stem>.manimui" in dir, or "<stem> 2.manimui", … — `self` (the file being renamed) counts as free. */
function uniqueProjectPath(dir, stem, self) {
  for (let n = 1; ; n++) {
    const p = path.join(dir, `${stem}${n > 1 ? ' ' + n : ''}.manimui`);
    if (p === self || !fs.existsSync(p)) return p;
  }
}

function writeAtomic(target, text) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, target);
}

/**
 * Autosave the open project. A project without a file gets one in the projects folder, named
 * after the project; a project in that folder follows its name (renaming the file). Files
 * opened from elsewhere are saved in place.
 */
/** Autosave write (shared by the window and the project service, which passes `own` for its files). */
function autosaveTo(p, data, own = false) {
  if (!fileAutosave()) return { disabled: true };
  // the project service (MCP agents) owns this file: the tab links to it and sends its edits there
  if (p && !own && mcp.isServicePath(p)) return { linked: true };
  try {
    const dir = projectsDir(true);
    const stem = safeFileName(data && data.settings && data.settings.name);
    let target = p;
    if (!p) target = uniqueProjectPath(dir, stem);
    else if (path.dirname(p) === dir && path.basename(p, '.manimui') !== stem) target = uniqueProjectPath(dir, stem, p);
    writeAtomic(target, JSON.stringify(withHid(data, p || null), null, 2));
    if (p && target !== p) {
      try { fs.unlinkSync(p); } catch (e) { /* already gone */ }
      const opened = (readRecents().find((r) => r.path === p) || {}).opened || Date.now();
      writeRecents([{ path: target, opened }, ...readRecents().filter((r) => r.path !== p && r.path !== target)].sort((a, b) => b.opened - a.opened));
      try { fs.renameSync(thumbFile(p), thumbFile(target)); } catch (e) { /* no thumb */ }
      moveFavorite(p, target);
      moveChats(p, target);
    } else if (!p) {
      touchRecent(target);
    }
    return { path: target };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

ipcMain.handle('project:autosave', async (_e, { path: p, data }) => autosaveTo(p, data));

ipcMain.handle('project:autosaveEnabled', () => fileAutosave());

function readRecents() {
  try {
    const j = JSON.parse(fs.readFileSync(RECENTS, 'utf8'));
    return Array.isArray(j) ? j.filter((r) => r && typeof r.path === 'string') : [];
  } catch (e) {
    return [];
  }
}

function writeRecents(list) {
  try {
    fs.mkdirSync(path.dirname(RECENTS), { recursive: true });
    fs.writeFileSync(RECENTS, JSON.stringify(list.slice(0, MAX_RECENTS), null, 2));
  } catch (e) { /* ignore */ }
}

function touchRecent(p) {
  const abs = path.resolve(p);
  writeRecents([{ path: abs, opened: Date.now() }, ...readRecents().filter((r) => r.path !== abs)]);
}

function thumbFile(p) {
  return path.join(THUMBS, require('crypto').createHash('sha1').update(path.resolve(p)).digest('hex') + '.json');
}

function projectInfo(p, opened) {
  const info = { path: p, name: path.basename(p).replace(/\.(manimui|json)$/i, ''), opened: opened || 0, exists: false, inFolder: false };
  try {
    const st = fs.statSync(p);
    info.exists = true;
    info.mtime = st.mtimeMs;
    info.size = st.size;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    const set = data.settings || {};
    info.title = set.name || info.name;
    info.duration = set.duration || 0;
    info.clips = Array.isArray(data.clips) ? data.clips.length : 0;
    info.background = set.background || '#1e1e1e';
    if (HID_RE.test(String(data.historyId))) info.versions = readLog(data.historyId).length;
    try {
      const t = JSON.parse(fs.readFileSync(thumbFile(p), 'utf8'));
      info.thumb = t.png;
      if (t.mtime !== st.mtimeMs) info.thumbStale = true;
    } catch (e) { /* no thumb yet */ }
  } catch (e) {
    if (isPrivacyBlock(e)) { info.blocked = true; info.error = 'Blocked by macOS privacy settings'; }
    else if (info.exists) info.error = 'Unreadable project file';
  }
  return info;
}

ipcMain.handle('projects:list', async () => {
  const dir = projectsDir();
  const seen = new Map();
  for (const r of readRecents()) if (!seen.has(r.path)) seen.set(r.path, r.opened);
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.manimui$/i.test(f) || f.startsWith('.')) continue;
      const p = path.join(dir, f);
      if (!seen.has(p)) seen.set(p, 0);
    }
  } catch (e) { /* no folder yet */ }
  const favs = new Set(readFavorites());
  const out = [...seen.entries()].map(([p, opened]) => {
    const info = projectInfo(p, opened);
    info.inFolder = path.dirname(p) === dir;
    if (favs.has(p)) info.favorite = true;
    return info;
  });
  return { dir, projects: out };
});

ipcMain.handle('projects:saveThumb', async (_e, { path: p, png }) => {
  try {
    const st = fs.statSync(p);
    fs.mkdirSync(THUMBS, { recursive: true });
    fs.writeFileSync(thumbFile(p), JSON.stringify({ mtime: st.mtimeMs, png }));
    return true;
  } catch (e) {
    return false;
  }
});

ipcMain.handle('projects:favorite', async (_e, { path: p, on }) => {
  const f = readFavorites().filter((x) => x !== p);
  writeFavorites(on ? [p, ...f] : f);
  return !!on;
});

ipcMain.handle('projects:forget', async (_e, p) => {
  writeRecents(readRecents().filter((r) => r.path !== p));
  return true;
});

// ---- ManimUI Trash: deleting a project never destroys it. The file moves into
// <state>/project-trash/<id>/ with a meta.json (where it came from, when, liked, thumbnail) and can
// be restored for TRASH_DAYS days. After that — or on "Delete now" / "Empty Trash" — it goes to
// the macOS Trash (still recoverable from Finder), never straight to unlink.
const TRASH = path.join(path.dirname(RECENTS), 'project-trash');
const TRASH_DAYS = Number(process.env.MANIMUI_TRASH_DAYS) || 30;
const DAY = 86400e3;

/** rename, or copy + verify + unlink across volumes */
function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(from, to);
    if (fs.statSync(to).size !== fs.statSync(from).size) { fs.unlinkSync(to); throw new Error('copy to the trash was incomplete'); }
    fs.unlinkSync(from);
  }
}

function trashItems() {
  let ids = [];
  try { ids = fs.readdirSync(TRASH).filter((d) => !d.startsWith('.')); } catch (e) { return []; }
  const out = [];
  for (const id of ids) {
    const dir = path.join(TRASH, id);
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { continue; }
    const file = files.find((f) => /\.(manimui|json)$/i.test(f) && f !== 'meta.json' && f !== 'thumb.json');
    if (!file) {
      // nothing left to restore (meta only) — tidy up the empty slot
      if (!files.some((f) => f !== 'meta.json')) try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* */ }
      continue;
    }
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (e) { /* rebuilt below */ }
    const deletedAt = meta.deletedAt || (() => { try { return fs.statSync(dir).mtimeMs; } catch (e) { return Date.now(); } })();
    out.push({ id, dir, file: path.join(dir, file), original: meta.path || path.join(projectsDir(), file), deletedAt, favorite: !!meta.favorite, opened: meta.opened || 0 });
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

/** Send one trashed project on to the macOS Trash. Keeps it here if that fails. */
async function purgeTrashItem(it) {
  if (process.env.MANIMUI_TEST_TRASH_UNLINK) fs.unlinkSync(it.file);
  else await shell.trashItem(it.file);
  fs.rmSync(it.dir, { recursive: true, force: true });
}

async function purgeExpired() {
  for (const it of trashItems()) {
    if (Date.now() - it.deletedAt < TRASH_DAYS * DAY) continue;
    try { await purgeTrashItem(it); } catch (e) { console.error('[trash] could not move expired project to the system Trash:', e.message); }
  }
}

ipcMain.handle('projects:trash', async (_e, p) => {
  try {
    if (!fs.existsSync(p)) return { error: 'That project file no longer exists' };
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const dir = path.join(TRASH, id);
    fs.mkdirSync(dir, { recursive: true });
    const meta = { path: p, deletedAt: Date.now(), favorite: readFavorites().includes(p), opened: (readRecents().find((r) => r.path === p) || {}).opened || 0 };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    try {
      moveFile(p, path.join(dir, path.basename(p)));
    } catch (e) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* */ }
      throw e;
    }
    try { moveFile(thumbFile(p), path.join(dir, 'thumb.json')); } catch (e) { /* no thumb */ }
    writeRecents(readRecents().filter((r) => r.path !== p));
    writeFavorites(readFavorites().filter((x) => x !== p));
    mcp.fileMoved(p, null);
    return { ok: true, id };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

ipcMain.handle('projects:trashList', async () => {
  await purgeExpired();
  return {
    days: TRASH_DAYS,
    items: trashItems().map((it) => {
      const info = projectInfo(it.file, it.opened);
      try { info.thumb = JSON.parse(fs.readFileSync(path.join(it.dir, 'thumb.json'), 'utf8')).png; } catch (e) { delete info.thumb; }
      delete info.thumbStale;
      info.name = path.basename(it.original).replace(/\.(manimui|json)$/i, '');
      return { ...info, id: it.id, original: it.original, deletedAt: it.deletedAt, expires: it.deletedAt + TRASH_DAYS * DAY, favorite: it.favorite, inFolder: path.dirname(it.original) === projectsDir() };
    }),
  };
});

/** Put a trashed project back where it was (or "<name> 2" if that name is taken now). */
ipcMain.handle('projects:restore', async (_e, id) => {
  try {
    const it = trashItems().find((x) => x.id === id);
    if (!it) return { error: 'That project is no longer in the Trash' };
    const home = fs.existsSync(path.dirname(it.original)) ? path.dirname(it.original) : projectsDir(true);
    const stem = path.basename(it.original).replace(/\.(manimui|json)$/i, '');
    const target = home === path.dirname(it.original) && !fs.existsSync(it.original) ? it.original : uniqueProjectPath(home, stem);
    moveFile(it.file, target);
    try {
      const t = JSON.parse(fs.readFileSync(path.join(it.dir, 'thumb.json'), 'utf8'));
      fs.mkdirSync(THUMBS, { recursive: true });
      fs.writeFileSync(thumbFile(target), JSON.stringify({ mtime: fs.statSync(target).mtimeMs, png: t.png }));
    } catch (e) { /* no thumb */ }
    fs.rmSync(it.dir, { recursive: true, force: true });
    touchRecent(target);
    if (it.favorite) writeFavorites([target, ...readFavorites()]);
    return { path: target };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

/** "Delete now" (one id) or "Empty Trash" (no id): on to the macOS Trash. */
ipcMain.handle('projects:purge', async (_e, id) => {
  const items = trashItems().filter((x) => !id || x.id === id);
  const errors = [];
  for (const it of items) {
    try { await purgeTrashItem(it); } catch (e) { errors.push(`${path.basename(it.file)}: ${e.message || e}`); }
  }
  return errors.length ? { error: errors.join('\n') } : { ok: true, count: items.length };
});

/** Copy a project next to itself as "<name> copy[ n].manimui" and rename it inside. */
ipcMain.handle('projects:duplicate', async (_e, p) => {
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    const dir = path.dirname(p);
    const stem = path.basename(p).replace(/\.(manimui|json)$/i, '');
    let n = 1;
    let target;
    do target = path.join(dir, `${stem} copy${n > 1 ? ' ' + n : ''}.manimui`); while (fs.existsSync(target) && ++n);
    data.settings = { ...(data.settings || {}), name: path.basename(target, '.manimui') };
    if (data.historyId) data.historyId = forkHistory(HID_RE.test(String(data.historyId)) ? data.historyId : null);
    fs.writeFileSync(target, JSON.stringify(data, null, 2));
    touchRecent(target);
    return { path: target };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

/** Rename the file on disk (and the project name stored inside it). */
ipcMain.handle('projects:rename', async (_e, { path: p, name }) => {
  try {
    const target = path.join(path.dirname(p), safeFileName(name) + '.manimui');
    if (target !== p && fs.existsSync(target)) return { error: `A project called "${path.basename(target)}" already exists there.` };
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.settings = { ...(data.settings || {}), name: String(name).trim() || 'Untitled' };
    fs.writeFileSync(target, JSON.stringify(data, null, 2));
    if (target !== p) fs.unlinkSync(p);
    const opened = (readRecents().find((r) => r.path === p) || {}).opened || Date.now();
    writeRecents([{ path: target, opened }, ...readRecents().filter((r) => r.path !== p && r.path !== target)].sort((a, b) => b.opened - a.opened));
    moveFavorite(p, target);
    if (target !== p) moveChats(p, target);
    mcp.fileMoved(p, target);
    try {
      // same picture, new file: carry the thumbnail over to the new path / mtime
      const t = JSON.parse(fs.readFileSync(thumbFile(p), 'utf8'));
      if (target !== p) fs.unlinkSync(thumbFile(p));
      fs.writeFileSync(thumbFile(target), JSON.stringify({ mtime: fs.statSync(target).mtimeMs, png: t.png }));
    } catch (e) { /* none */ }
    return { path: target };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

/** Read a project without marking it as recently opened (thumbnails). */
ipcMain.handle('projects:peek', async (_e, p) => {
  try { return { data: JSON.parse(fs.readFileSync(p, 'utf8')) }; } catch (e) { return { error: String(e.message || e) }; }
});

ipcMain.handle('projects:dir', async () => projectsDir(true));

// ------------------------------------------------------------------ version history (⌘S)
// Autosave keeps the file current; ⌘S additionally records a *version* — a git-like commit of the
// whole project plus a small looping GIF of it. Each project file carries a stable `historyId`
// (managed only here: the renderer never sees it, autosave keeps it, Duplicate / Save As fork it)
// so the history follows renames, moves and trash/restore. Layout:
//   <state>/project-history/<hid>/log.json   {commits:[{id,parent,time,message,label?,hash,…}]} oldest first
//   <state>/project-history/<hid>/<cid>.json.gz / .gif / .png
const zlib = require('zlib');
const HISTORY = process.env.MANIMUI_HISTORY || path.join(path.dirname(RECENTS), 'project-history');
const HID_RE = /^h[0-9a-z]{6,40}$/;
const CID_RE = /^[0-9a-f]{12}$/;

const newHid = () => 'h' + Date.now().toString(36) + require('crypto').randomBytes(5).toString('hex');
const histDir = (hid) => {
  if (!HID_RE.test(String(hid))) throw new Error('bad history id');
  return path.join(HISTORY, hid);
};

function readHid(file) {
  try {
    const h = JSON.parse(fs.readFileSync(file, 'utf8')).historyId;
    return HID_RE.test(String(h)) ? h : null;
  } catch (e) {
    return null;
  }
}

function readLog(hid) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(histDir(hid), 'log.json'), 'utf8'));
    return Array.isArray(j.commits) ? j.commits : [];
  } catch (e) {
    return [];
  }
}

function writeLog(hid, commits) {
  const d = histDir(hid);
  fs.mkdirSync(d, { recursive: true });
  writeAtomic(path.join(d, 'log.json'), JSON.stringify({ commits }, null, 1));
}

/** the project as committed: everything but the history id itself */
function contentOf(data) {
  const { historyId, ...rest } = data || {};
  return JSON.stringify(rest);
}
const sha1 = (s) => require('crypto').createHash('sha1').update(s).digest('hex');

function readVersion(hid, cid) {
  if (!CID_RE.test(String(cid))) throw new Error('bad version id');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(histDir(hid), cid + '.json.gz'))).toString('utf8'));
}

/** A copy of a project (Duplicate, Save As, "Open as copy") gets its own history, starting with
 *  the original's versions — like a git branch. `upTo` stops at that version. */
function forkHistory(hid, upTo) {
  const fresh = newHid();
  if (!hid) return fresh;
  try {
    let commits = readLog(hid);
    if (upTo) {
      const i = commits.findIndex((c) => c.id === upTo);
      if (i >= 0) commits = commits.slice(0, i + 1);
    }
    if (!commits.length) return fresh;
    const from = histDir(hid);
    const to = histDir(fresh);
    fs.mkdirSync(to, { recursive: true });
    for (const c of commits) {
      for (const ext of ['.json.gz', '.gif', '.png']) {
        try { fs.copyFileSync(path.join(from, c.id + ext), path.join(to, c.id + ext)); } catch (e) { /* no preview yet */ }
      }
    }
    writeLog(fresh, commits);
  } catch (e) { /* the copy simply starts without history */ }
  return fresh;
}

/** Autosave / Save write what the renderer has, which never includes the history id: keep it. */
function withHid(data, file) {
  if (!data || typeof data !== 'object' || data.historyId) return data;
  const hid = file && readHid(file);
  return hid ? { ...data, historyId: hid } : data;
}

const clipLabel = (c) => String(c.name || c.item || 'clip');
function listNames(names) {
  const u = [...new Set(names)];
  return u.length <= 3 ? u.join(', ') : `${u.slice(0, 3).join(', ')} +${u.length - 3} more`;
}

/** "Added Circle, Title · Edited Graph · Removed Arrow" — what a version changed since its parent. */
function summarize(prev, next) {
  const clips = Array.isArray(next.clips) ? next.clips : [];
  if (!prev) return { message: `First version · ${clips.length} clip${clips.length === 1 ? '' : 's'}`, stats: { added: clips.length, edited: 0, removed: 0 } };
  const before = new Map((prev.clips || []).map((c) => [c.id, c]));
  const after = new Map(clips.map((c) => [c.id, c]));
  const added = clips.filter((c) => !before.has(c.id));
  const removed = (prev.clips || []).filter((c) => !after.has(c.id));
  const edited = clips.filter((c) => before.has(c.id) && JSON.stringify(before.get(c.id)) !== JSON.stringify(c));
  const parts = [];
  if (added.length) parts.push(`Added ${listNames(added.map(clipLabel))}`);
  if (edited.length) parts.push(`Edited ${listNames(edited.map(clipLabel))}`);
  if (removed.length) parts.push(`Removed ${listNames(removed.map(clipLabel))}`);
  const ps = prev.settings || {};
  const ns = next.settings || {};
  if (ps.name !== ns.name) parts.push(`Renamed to “${ns.name}”`);
  if (ps.duration !== ns.duration && !added.length && !removed.length) parts.push(`Length ${+(+ps.duration || 0).toFixed(2)}s → ${+(+ns.duration || 0).toFixed(2)}s`);
  const { name: _a, duration: _b, ...pRest } = ps;
  const { name: _c, duration: _d, ...nRest } = ns;
  if (JSON.stringify(pRest) !== JSON.stringify(nRest)) parts.push('Scene settings');
  if (JSON.stringify(prev.globals || []) !== JSON.stringify(next.globals || [])) parts.push('Globals');
  if (JSON.stringify(prev.tracks || []) !== JSON.stringify(next.tracks || [])) parts.push('Tracks');
  if (JSON.stringify(prev.imports || []) !== JSON.stringify(next.imports || []) || JSON.stringify(prev.assets || []) !== JSON.stringify(next.assets || [])) parts.push('Imports');
  return { message: parts.join(' · ') || 'Small changes', stats: { added: added.length, edited: edited.length, removed: removed.length } };
}

/**
 * Record a version of the project file at `p` (call after the file was written). Returns the new
 * commit, or `unchanged` with the version it matches when nothing changed since the last one.
 */
ipcMain.handle('history:commit', (_e, { path: p, message, note }) => queued(async () => {
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    let hid = HID_RE.test(String(data.historyId)) ? data.historyId : null;
    if (!hid) {
      hid = newHid();
      const st = fs.statSync(p);
      writeAtomic(p, JSON.stringify({ ...data, historyId: hid }, null, 2));
      // the picture didn't change: keep the project thumbnail fresh for the new mtime
      try {
        const t = JSON.parse(fs.readFileSync(thumbFile(p), 'utf8'));
        if (t.mtime === st.mtimeMs) fs.writeFileSync(thumbFile(p), JSON.stringify({ ...t, mtime: fs.statSync(p).mtimeMs }));
      } catch (e) { /* no thumb */ }
    }
    const content = contentOf(data);
    const hash = sha1(content);
    const commits = readLog(hid);
    const head = commits[commits.length - 1];
    if (head && head.hash === hash && !message) return { hid, unchanged: true, version: commits.length, commit: head };
    let parent = null;
    try { if (head) parent = readVersion(hid, head.id); } catch (e) { /* parent unreadable: summarize from scratch */ }
    const sum = summarize(parent, JSON.parse(content));
    const id = sha1(hash + Date.now() + Math.random()).slice(0, 12);
    const set = data.settings || {};
    const commit = {
      id, parent: head ? head.id : null, time: Date.now(), hash,
      message: String(message || sum.message) + (note ? ` · ${note}` : ''),
      stats: sum.stats,
      name: set.name || path.basename(p, '.manimui'),
      clips: Array.isArray(data.clips) ? data.clips.length : 0,
      duration: set.duration || 0,
      background: set.background || '#1e1e1e',
    };
    fs.mkdirSync(histDir(hid), { recursive: true });
    fs.writeFileSync(path.join(histDir(hid), id + '.json.gz'), zlib.gzipSync(content));
    writeLog(hid, [...commits, commit]);
    return { hid, commit, version: commits.length + 1 };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}));

/** Versions of the project at `p`, newest first, with their poster frames. */
ipcMain.handle('history:list', async (_e, p) => {
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    const hid = HID_RE.test(String(data.historyId)) ? data.historyId : null;
    if (!hid) return { hid: null, commits: [] };
    const curHash = sha1(contentOf(data));
    const dir = histDir(hid);
    const commits = readLog(hid).map((c, i) => {
      const out = { ...c, version: i + 1, hasGif: fs.existsSync(path.join(dir, c.id + '.gif')) };
      try { out.poster = 'data:image/png;base64,' + fs.readFileSync(path.join(dir, c.id + '.png')).toString('base64'); } catch (e) { /* not rendered yet */ }
      return out;
    });
    let cur = -1;
    for (let i = commits.length - 1; i >= 0; i--) if (commits[i].hash === curHash) { cur = i; break; }
    if (cur >= 0) commits[cur].current = true;
    return { hid, commits: commits.reverse(), changedSinceLast: !!commits.length && commits[0].hash !== curHash };
  } catch (e) {
    return { error: String(e.message || e), commits: [] };
  }
});

ipcMain.handle('history:gif', async (_e, { hid, id }) => {
  try {
    if (!CID_RE.test(String(id))) return null;
    return 'data:image/gif;base64,' + fs.readFileSync(path.join(histDir(hid), id + '.gif')).toString('base64');
  } catch (e) {
    return null;
  }
});

/** The renderer drew a version's preview (engine /project-gif): store it next to the version. */
ipcMain.handle('history:attach', async (_e, { hid, id, gif, png }) => {
  try {
    if (!CID_RE.test(String(id))) throw new Error('bad version id');
    const dir = histDir(hid);
    if (!fs.existsSync(path.join(dir, id + '.json.gz'))) return false;
    const b64 = (u) => Buffer.from(String(u).replace(/^data:[^,]*,/, ''), 'base64');
    if (png) fs.writeFileSync(path.join(dir, id + '.png'), b64(png));
    if (gif) fs.writeFileSync(path.join(dir, id + '.gif'), b64(gif));
    return true;
  } catch (e) {
    return false;
  }
});

ipcMain.handle('history:read', async (_e, { hid, id }) => {
  try { return { data: readVersion(hid, id) }; } catch (e) { return { error: String(e.message || e) }; }
});

/** Give a version your own name (git: amend the message); empty = back to the automatic one. */
ipcMain.handle('history:label', (_e, { hid, id, label }) => queued(async () => {
  try {
    const commits = readLog(hid);
    const c = commits.find((x) => x.id === id);
    if (!c) return { error: 'That version no longer exists' };
    const l = String(label || '').trim().slice(0, 120);
    if (l) c.label = l;
    else delete c.label;
    writeLog(hid, commits);
    return { ok: true };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}));

/** "Open as copy": a new project file holding that version, with the history up to it. */
ipcMain.handle('history:checkout', (_e, { hid, id, path: p }) => queued(async () => {
  try {
    const data = readVersion(hid, id);
    const version = readLog(hid).findIndex((c) => c.id === id) + 1;
    const base = safeFileName(`${(data.settings && data.settings.name) || path.basename(p || 'Untitled', '.manimui')} v${version}`);
    const dir = p && fs.existsSync(path.dirname(p)) ? path.dirname(p) : projectsDir(true);
    const target = uniqueProjectPath(dir, base);
    data.settings = { ...(data.settings || {}), name: path.basename(target, '.manimui') };
    data.historyId = forkHistory(hid, id);
    writeAtomic(target, JSON.stringify(data, null, 2));
    touchRecent(target);
    return { path: target };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}));


ipcMain.handle('account:get', async () => account());

ipcMain.handle('autosave:write', async (_e, data) => {
  try {
    fs.writeFileSync(AUTOSAVE, JSON.stringify(data));
    return true;
  } catch (e) {
    return false;
  }
});

// Show the Projects browser when the app opens. Tests (which all disable
// autosave) skip it so the popup doesn't cover the UI they drive.
ipcMain.handle('app:startupProjects', () => {
  if (process.env.MANIMUI_STARTUP_PROJECTS) return process.env.MANIMUI_STARTUP_PROJECTS !== '0';
  return !process.env.MANIMUI_NO_AUTOSAVE;
});

ipcMain.handle('autosave:read', async () => {
  try {
    if (process.env.MANIMUI_NO_AUTOSAVE) return null;
    return JSON.parse(fs.readFileSync(AUTOSAVE, 'utf8'));
  } catch (e) {
    return null;
  }
});

ipcMain.handle('media:choose', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Import media',
    filters: [{ name: 'Images & SVG', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (r.canceled) return [];
  return r.filePaths;
});

ipcMain.handle('export:choosePath', async (_e, { name, format }) => {
  const ext = format || 'mp4';
  if (process.env.MANIMUI_TEST_EXPORT_DIR) return path.join(process.env.MANIMUI_TEST_EXPORT_DIR, `${name}.${ext}`);
  const r = await dialog.showSaveDialog(win, {
    title: 'Export video',
    defaultPath: path.join(app.getPath('videos'), `${name || 'ManimUI'}.${ext}`),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath;
});

ipcMain.handle('export:chooseDir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a folder for the ManimGL project',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

ipcMain.handle('shell:reveal', async (_e, p) => { shell.showItemInFolder(p); });
ipcMain.handle('shell:open', async (_e, p) => { await shell.openPath(p); });
ipcMain.handle('privacy:openSettings', async () => {
  if (process.platform === 'darwin') await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
});
// links from the UI (Settings → "Get a key"); only https pages on an allowlist
ipcMain.handle('open-external', async (_e, url) => {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'https:' && ['openrouter.ai', 'github.com'].includes(u.hostname)) await shell.openExternal(u.href);
  } catch (e) { /* ignore bad urls */ }
});
ipcMain.handle('window:setTitle', async (_e, t) => { if (win) win.setTitle(t); });

ipcMain.handle('confirm', async (_e, { message, detail, buttons }) => {
  if (process.env.MANIMUI_TEST_CONFIRM) {
    (global.__msConfirms = global.__msConfirms || []).push(message);
    return Number(process.env.MANIMUI_TEST_CONFIRM);
  }
  const r = await dialog.showMessageBox(win, {
    type: 'question', message, detail, buttons: buttons || ['OK', 'Cancel'], defaultId: 0, cancelId: (buttons || []).length - 1,
  });
  return r.response;
});

// ------------------------------------------------------------------ agent checkpoints (git)
// A private git repo holding one file, project.manimui. A commit is made before every message
// sent to the agent, so any earlier state can be restored with `git show <hash>:project.manimui`.
const { execFile } = require('child_process');
const CHECKPOINTS = process.env.MANIMUI_CHECKPOINTS || path.join(app.getPath('userData'), 'checkpoints');
const CP_FILE = 'project.manimui';
let gitQueue = Promise.resolve();

function git(args) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.name=ManimUI', '-c', 'user.email=agent@manimui.local', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: CHECKPOINTS, maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(stdout)),
    );
  });
}

/** git calls are serialized: two commits must never race on the index. */
function queued(fn) {
  const p = gitQueue.then(fn, fn);
  gitQueue = p.catch(() => {});
  return p;
}

async function ensureRepo() {
  if (fs.existsSync(path.join(CHECKPOINTS, '.git'))) return;
  fs.mkdirSync(CHECKPOINTS, { recursive: true });
  await git(['init', '-q']);
}

ipcMain.handle('checkpoint:create', (_e, { data, message }) => queued(async () => {
  try {
    await ensureRepo();
    fs.writeFileSync(path.join(CHECKPOINTS, CP_FILE), JSON.stringify(data, null, 2));
    await git(['add', CP_FILE]);
    await git(['commit', '-q', '--allow-empty', '-m', String(message || 'Checkpoint')]);
    return { hash: (await git(['rev-parse', 'HEAD'])).trim() };
  } catch (e) {
    console.error('[checkpoint]', e.message);
    return { error: String(e.message || e) };
  }
}));

ipcMain.handle('checkpoint:read', (_e, hash) => queued(async () => {
  try {
    if (!/^[0-9a-f]{7,64}$/.test(String(hash))) throw new Error('bad checkpoint id');
    return { data: JSON.parse(await git(['show', `${hash}:${CP_FILE}`])) };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}));

ipcMain.handle('checkpoint:dir', async () => CHECKPOINTS);

// ---------------------------------------------------------------- agent chat history
// Every agent chat is saved (after each turn) so the user can resume it later, like Claude Code's
// /resume. One gzipped JSON per chat + a small index with what the history list shows. Chats
// belong to a project file (`path`); a chat of a project that has no file yet is matched by `sid`.
const CHATS = process.env.MANIMUI_CHATS || path.join(app.getPath('userData'), 'agent-chats');
const CHAT_ID_RE = /^c[a-z0-9]{6,40}$/;
const chatIndexFile = () => path.join(CHATS, 'index.json');
function readChatIndex() {
  try {
    const list = JSON.parse(fs.readFileSync(chatIndexFile(), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}
function writeChatIndex(list) {
  fs.mkdirSync(CHATS, { recursive: true });
  writeAtomic(chatIndexFile(), JSON.stringify(list));
}
let chatQueue = Promise.resolve();
function chatQueued(fn) {
  const p = chatQueue.then(fn, fn);
  chatQueue = p.catch(() => {});
  return p;
}

ipcMain.handle('chats:list', () => chatQueued(async () => readChatIndex().sort((a, b) => b.updated - a.updated)));

ipcMain.handle('chats:save', (_e, chat) => chatQueued(async () => {
  try {
    if (!chat || !CHAT_ID_RE.test(String(chat.id))) return { error: 'bad chat id' };
    const meta = {
      id: chat.id,
      path: typeof chat.path === 'string' ? chat.path : null,
      sid: typeof chat.sid === 'string' ? chat.sid : null,
      project: String(chat.project || ''),
      title: String(chat.title || '').slice(0, 300),
      created: +chat.created || Date.now(),
      updated: Date.now(),
      messages: +chat.messages || 0,
      cost: +chat.cost || 0,
    };
    fs.mkdirSync(CHATS, { recursive: true });
    const body = JSON.stringify({ ...meta, items: chat.items || [], history: chat.history || [] });
    writeAtomic(path.join(CHATS, chat.id + '.json.gz'), zlib.gzipSync(body));
    writeChatIndex([meta, ...readChatIndex().filter((c) => c.id !== chat.id)]);
    return { ok: true, meta };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}));

ipcMain.handle('chats:read', async (_e, id) => {
  try {
    if (!CHAT_ID_RE.test(String(id))) return { error: 'bad chat id' };
    return { chat: JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(CHATS, id + '.json.gz'))).toString('utf8')) };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});

ipcMain.handle('chats:delete', (_e, id) => chatQueued(async () => {
  if (!CHAT_ID_RE.test(String(id))) return { error: 'bad chat id' };
  try { fs.unlinkSync(path.join(CHATS, id + '.json.gz')); } catch (e) { /* already gone */ }
  writeChatIndex(readChatIndex().filter((c) => c.id !== id));
  return { ok: true };
}));

/** A project file was renamed: its chats follow it. */
function moveChats(from, to) {
  return chatQueued(async () => {
    const list = readChatIndex();
    if (!list.some((c) => c.path === from)) return;
    writeChatIndex(list.map((c) => (c.path === from ? { ...c, path: to } : c)));
  });
}

// ------------------------------------------------------------------ AI agent (OpenRouter or any OpenAI-compatible API)
// Keys never reach the renderer: requests are proxied from here. The provider and its model
// options live in settings.json (`ai`); OpenRouter is the default.
const DEFAULT_OR_MODEL = process.env.MANIMUI_AI_MODEL || 'anthropic/claude-haiku-5.5';
// MANIMUI_OPENROUTER_URL points it at a local mock (tests)
const OR_BASE = (process.env.MANIMUI_OPENROUTER_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high'];
const aiRequests = new Map(); // reqId -> AbortController

function readEnvFile() {
  const out = {};
  for (const p of [path.join(ROOT, '.env'), path.join(app.getPath('userData'), '.env')]) {
    try {
      for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!m || m[1] in out) continue;
        out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
      }
    } catch (e) { /* missing file */ }
  }
  return out;
}

// App settings (Settings popup): render quality + the OpenRouter key typed in the app. Stored as
// plain JSON with owner-only permissions in userData, like a .env file would be.
const SETTINGS_FILE = process.env.MANIMUI_SETTINGS || path.join(app.getPath('userData'), 'settings.json');
const QUALITIES = ['auto', 'high', 'balanced', 'low'];

function readSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) {
    return {};
  }
}

function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === null) delete next[k];
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
  try { fs.chmodSync(SETTINGS_FILE, 0o600); } catch (e) { /* best effort */ }
  return next;
}

/** The key in use and where it came from. A key typed in Settings wins over the environment and .env files. */
function aiKeyInfo() {
  const typed = String(readSettings().openrouterKey || '').trim();
  if (typed) return { key: typed, source: 'settings' };
  const envKey = process.env.OPENROUTER_KEY || process.env.OPENROUTER_API_KEY;
  if (envKey) return { key: envKey, source: 'environment' };
  const env = readEnvFile(); // re-read so editing .env needs no restart
  const fileKey = env.OPENROUTER_KEY || env.OPENROUTER_API_KEY;
  if (fileKey) return { key: fileKey, source: 'env-file' };
  return { key: '', source: null };
}

function aiKey() {
  return aiKeyInfo().key;
}

function maskKey(k) {
  if (!k) return '';
  return k.length <= 12 ? '•'.repeat(k.length) : `${k.slice(0, 6)}…${k.slice(-4)}`;
}

/** Turn what the user pasted into an API base URL (".../v1"): trims slashes and a pasted endpoint path. */
function normBaseUrl(u) {
  let t = String(u || '').trim().replace(/\/+$/, '');
  t = t.replace(/\/(chat\/completions|completions|models)$/, '');
  return t;
}

function numOrNull(v, min, max) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

/**
 * The AI configuration with defaults filled in:
 *   provider  'openrouter' | 'custom'
 *   openrouter { model, reasoning, maxTokens, temperature }
 *   custom     { name, baseUrl, apiKey, model, reasoning, maxTokens, temperature, vision, cache }
 * reasoning = thinking effort ('off' sends nothing); maxTokens / temperature null = the default
 * (OpenRouter: the agent's own large cap; custom: whatever the server does).
 */
function aiConfig() {
  const a = readSettings().ai || {};
  const o = a.openrouter || {};
  const c = a.custom || {};
  return {
    provider: a.provider === 'custom' ? 'custom' : 'openrouter',
    openrouter: {
      model: String(o.model || '').trim() || DEFAULT_OR_MODEL,
      reasoning: EFFORTS.includes(o.reasoning) ? o.reasoning : 'medium',
      maxTokens: typeof o.maxTokens === 'number' ? o.maxTokens : null,
      temperature: typeof o.temperature === 'number' ? o.temperature : null,
    },
    custom: {
      name: String(c.name || '').trim(),
      baseUrl: normBaseUrl(c.baseUrl),
      apiKey: String(c.apiKey || '').trim(),
      model: String(c.model || '').trim(),
      reasoning: EFFORTS.includes(c.reasoning) ? c.reasoning : 'off',
      maxTokens: typeof c.maxTokens === 'number' ? c.maxTokens : null,
      temperature: typeof c.temperature === 'number' ? c.temperature : null,
      vision: c.vision !== false,
      cache: c.cache === true,
    },
  };
}

function providerLabel(cfg = aiConfig()) {
  if (cfg.provider === 'openrouter') return 'OpenRouter';
  if (cfg.custom.name) return cfg.custom.name;
  try { return new URL(cfg.custom.baseUrl).host || 'Custom provider'; } catch (e) { return 'Custom provider'; }
}

/** What the agent will call: endpoint, key, model and how to shape the request. */
function aiTarget() {
  const cfg = aiConfig();
  if (cfg.provider === 'custom') {
    const c = cfg.custom;
    return { kind: 'custom', label: providerLabel(cfg), base: c.baseUrl, key: c.apiKey, model: c.model, opts: c, configured: !!(c.baseUrl && c.model) };
  }
  const key = aiKey();
  return { kind: 'openrouter', label: 'OpenRouter', base: OR_BASE, key, model: cfg.openrouter.model, opts: cfg.openrouter, configured: !!key };
}

function publicSettings() {
  const s = readSettings();
  const info = aiKeyInfo();
  const cfg = aiConfig();
  const { apiKey, ...custom } = cfg.custom;
  const t = aiTarget();
  return {
    quality: QUALITIES.includes(s.quality) ? s.quality : 'auto',
    key: { set: !!info.key, source: info.source, masked: maskKey(info.key) },
    model: t.model,
    ai: {
      provider: cfg.provider,
      label: t.label,
      configured: t.configured,
      defaultModel: DEFAULT_OR_MODEL,
      openrouter: cfg.openrouter,
      custom: { ...custom, key: { set: !!apiKey, masked: maskKey(apiKey) } },
    },
    file: SETTINGS_FILE,
  };
}

/** Validate a settings patch for `ai` against the stored config; returns { ai } or { error }. */
function aiPatch(patch) {
  const cur = readSettings().ai || {};
  const next = { ...cur, openrouter: { ...(cur.openrouter || {}) }, custom: { ...(cur.custom || {}) } };
  if ('provider' in patch) {
    if (!['openrouter', 'custom'].includes(patch.provider)) return { error: `unknown provider ${patch.provider}` };
    next.provider = patch.provider;
  }
  const opts = (src, dst) => {
    if (!src) return null;
    if ('model' in src) {
      const m = String(src.model || '').trim();
      if (m.length > 200 || /\s/.test(m)) return 'A model id has no spaces.';
      dst.model = m || undefined;
    }
    if ('reasoning' in src) {
      if (!EFFORTS.includes(src.reasoning)) return `unknown thinking effort ${src.reasoning}`;
      dst.reasoning = src.reasoning;
    }
    if ('maxTokens' in src) {
      const n = numOrNull(src.maxTokens, 1, 10000000);
      if (n === undefined || (n != null && !Number.isInteger(n))) return 'Max output must be a whole number of tokens (or empty for the default).';
      dst.maxTokens = n ?? undefined;
    }
    if ('temperature' in src) {
      const n = numOrNull(src.temperature, 0, 2);
      if (n === undefined) return 'Temperature must be between 0 and 2 (or empty for the default).';
      dst.temperature = n ?? undefined;
    }
    return null;
  };
  const e1 = opts(patch.openrouter, next.openrouter);
  if (e1) return { error: e1 };
  const c = patch.custom;
  const e2 = opts(c, next.custom);
  if (e2) return { error: e2 };
  if (c) {
    if ('baseUrl' in c) {
      const u = normBaseUrl(c.baseUrl);
      if (u) {
        let ok = false;
        try { ok = ['http:', 'https:'].includes(new URL(u).protocol); } catch (e) { /* invalid */ }
        if (!ok) return { error: 'The base URL must start with http:// or https:// (for example https://api.openai.com/v1).' };
      }
      next.custom.baseUrl = u || undefined;
    }
    if ('name' in c) next.custom.name = String(c.name || '').trim().slice(0, 60) || undefined;
    if ('apiKey' in c) {
      const k = c.apiKey == null ? '' : String(c.apiKey).trim();
      if (k && !/^[\x21-\x7e]{4,500}$/.test(k)) return { error: 'That does not look like an API key (no spaces).' };
      next.custom.apiKey = k || undefined;
    }
    if ('vision' in c) next.custom.vision = !!c.vision;
    if ('cache' in c) next.custom.cache = !!c.cache;
  }
  for (const o of [next.openrouter, next.custom]) for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return { ai: next };
}

ipcMain.handle('settings:get', async () => publicSettings());

ipcMain.handle('settings:set', async (_e, patch) => {
  const p = {};
  if (patch && 'quality' in patch) {
    if (!QUALITIES.includes(patch.quality)) return { error: `unknown quality ${patch.quality}` };
    p.quality = patch.quality;
  }
  if (patch && 'openrouterKey' in patch) {
    const k = patch.openrouterKey == null ? '' : String(patch.openrouterKey).trim();
    if (k && !/^[\x21-\x7e]{8,300}$/.test(k)) return { error: 'That does not look like an API key (no spaces, at least 8 characters).' };
    p.openrouterKey = k || null;
  }
  if (patch && patch.ai) {
    const r = aiPatch(patch.ai);
    if (r.error) return { error: r.error };
    p.ai = r.ai;
  }
  try {
    writeSettings(p);
  } catch (e) {
    return { error: `Could not save settings: ${e.message}` };
  }
  return publicSettings();
});

/** Check a key against OpenRouter (GET /key: free, no tokens). No argument = the key in use. */
ipcMain.handle('settings:testKey', async (_e, candidate) => {
  const key = String(candidate || '').trim() || aiKey();
  if (!key) return { ok: false, error: 'No key to test.' };
  if (process.env.MANIMUI_TEST_KEYCHECK) return { ok: key === process.env.MANIMUI_TEST_KEYCHECK, label: 'test', error: key === process.env.MANIMUI_TEST_KEYCHECK ? undefined : 'OpenRouter rejected this key (401).' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(`${OR_BASE}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: ctl.signal });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `OpenRouter rejected this key (${r.status}).` };
    if (!r.ok) return { ok: false, error: `OpenRouter answered ${r.status}.` };
    const j = await r.json().catch(() => ({}));
    const d = j.data || {};
    return { ok: true, label: d.label || '', usage: d.usage, limit: d.limit, freeTier: d.is_free_tier };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'No answer from OpenRouter (timeout) — check your connection.' : `Could not reach OpenRouter: ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
});

/**
 * The models a provider offers (GET <base>/models) — also the connection test for a custom
 * provider. `draft` may carry an unsaved baseUrl / apiKey; anything missing comes from settings.
 */
ipcMain.handle('settings:models', async (_e, draft = {}) => {
  const cfg = aiConfig();
  const provider = draft.provider || cfg.provider;
  let base;
  let key;
  if (provider === 'custom') {
    base = normBaseUrl(draft.baseUrl != null ? draft.baseUrl : cfg.custom.baseUrl);
    key = String(draft.apiKey || '').trim() || cfg.custom.apiKey;
    if (!base) return { ok: false, error: 'Set the base URL first.' };
  } else {
    base = OR_BASE;
    key = aiKey();
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  const who = provider === 'custom' ? (() => { try { return new URL(base).host; } catch (e) { return base; } })() : 'OpenRouter';
  try {
    // OpenRouter lists hundreds of models: only the ones that can call tools are any use here
    const url = provider === 'custom' ? `${base}/models` : `${base}/models?supported_parameters=tools`;
    const r = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: ctl.signal });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `${who} rejected the key (${r.status}).` };
    if (!r.ok) return { ok: false, error: `${who} answered ${r.status} for ${url}.` };
    const j = await r.json().catch(() => null);
    const list = Array.isArray(j) ? j : Array.isArray(j && j.data) ? j.data : Array.isArray(j && j.models) ? j.models : null;
    if (!list) return { ok: false, error: `${who} did not return a model list — is this an OpenAI-compatible base URL (usually ending in /v1)?` };
    const models = [...new Set(list.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name || m.model))).filter((m) => typeof m === 'string' && m))].sort();
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? `No answer from ${who} (timeout).` : `Could not reach ${who}: ${e.cause && e.cause.code ? e.cause.code : e.message}` };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('ai:status', async () => {
  const t = aiTarget();
  return { configured: t.configured, model: t.model, provider: t.kind, label: t.label, vision: t.kind === 'custom' ? t.opts.vision !== false : true };
});

/** Text of an all-text content array (for servers that only take string content). */
function flattenText(content) {
  if (!Array.isArray(content) || !content.every((p) => p && p.type === 'text')) return content;
  return content.map((p) => p.text).join('\n\n');
}

/**
 * The request body the agent built (OpenRouter-flavoured: cache_control breakpoints, reasoning
 * details, `reasoning`, `usage`) shaped for the target provider, with its model options applied.
 */
function shapeBody(body, t) {
  const o = t.opts;
  const out = { ...body, model: t.model, stream: true };
  if (t.kind === 'openrouter') {
    out.usage = { include: true };
    if (o.reasoning === 'off') delete out.reasoning;
    else out.reasoning = { effort: o.reasoning };
    if (o.maxTokens) out.max_tokens = o.maxTokens;
    if (o.temperature != null) out.temperature = o.temperature;
    return out;
  }
  delete out.reasoning;
  delete out.usage;
  delete out.max_tokens;
  out.stream_options = { include_usage: true };
  if (o.reasoning !== 'off') out.reasoning_effort = o.reasoning;
  // OpenAI's own API wants max_completion_tokens (its reasoning models refuse max_tokens)
  if (o.maxTokens) out[/(^|\.)openai\.com$/.test((() => { try { return new URL(t.base).hostname; } catch (e) { return ''; } })()) ? 'max_completion_tokens' : 'max_tokens'] = o.maxTokens;
  if (o.temperature != null) out.temperature = o.temperature;
  out.messages = (body.messages || []).map((m) => {
    const { reasoning_details: _rd, reasoning: _r, ...rest } = m;
    let content = rest.content;
    if (Array.isArray(content)) {
      if (!o.vision) {
        const n = content.filter((p) => p && p.type === 'image_url').length;
        content = content.filter((p) => !p || p.type !== 'image_url');
        if (n) content.push({ type: 'text', text: `(${n} image${n > 1 ? 's' : ''} left out: image input is off for this model)` });
      }
      if (!o.cache) {
        content = content.map((p) => {
          if (!p || !p.cache_control) return p;
          const { cache_control: _c, ...q } = p;
          return q;
        });
        content = flattenText(content);
      }
    }
    return { ...rest, content };
  });
  return out;
}

ipcMain.handle('ai:abort', async (_e, reqId) => {
  const c = aiRequests.get(reqId);
  if (c) c.abort();
  return true;
});

/**
 * One streamed chat-completions call. Text / tool-call deltas are forwarded as `ai:event`
 * messages; the promise resolves with the assembled assistant message.
 */
ipcMain.handle('ai:chat', async (e, { reqId, body }) => {
  const t = aiTarget();
  if (!t.configured) {
    return t.kind === 'openrouter'
      ? { error: 'No OpenRouter key. Add one in Settings (⌘,).', code: 'nokey' }
      : { error: `${t.label}: set the base URL and model in Settings (⌘,).`, code: 'nokey' };
  }
  const key = t.key;
  const sender = e.sender;
  const emit = (ev) => { if (!sender.isDestroyed()) sender.send('ai:event', { reqId, ...ev }); };
  const ctrl = new AbortController();
  aiRequests.set(reqId, ctrl);
  const msg = { role: 'assistant', content: '', tool_calls: [], reasoning_details: [] };
  let finish = null;
  let usage = null;
  let provider = null;
  try {
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers.Authorization = `Bearer ${key}`;
      if (t.kind === 'openrouter') headers['X-Title'] = 'ManimUI';
      res = await fetch(`${t.base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers,
        body: JSON.stringify(shapeBody(body, t)),
      });
      if (res.ok || ![429, 500, 502, 503, 504].includes(res.status)) break;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
    if (!res.ok) {
      const text = await res.text();
      let detail = text;
      try { detail = JSON.parse(text).error?.message || text; } catch (_) { /* not json */ }
      if (t.kind === 'custom' && (res.status === 401 || res.status === 403)) return { error: `${t.label} rejected the API key (${res.status}) — check it in Settings (⌘,).`, code: 'http' };
      if (t.kind === 'custom' && res.status === 404) return { error: `${t.label} 404 for ${t.base}/chat/completions — check the base URL and the model id "${t.model}". ${String(detail).slice(0, 200)}`, code: 'http' };
      return { error: `${t.label} ${res.status}: ${String(detail).slice(0, 400)}`, code: res.status === 401 ? 'nokey' : 'http' };
    }
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch (_) { continue; }
        if (j.error) return { error: `${t.label}: ${j.error.message || JSON.stringify(j.error)}`, code: 'stream', partial: msg };
        if (j.usage) usage = j.usage;
        if (j.provider) provider = j.provider;
        const ch = j.choices && j.choices[0];
        if (!ch) continue;
        if (ch.finish_reason) finish = ch.finish_reason;
        const d = ch.delta || {};
        if (d.content) {
          msg.content += d.content;
          emit({ type: 'text', text: d.content });
        }
        // `reasoning` (OpenRouter) or `reasoning_content` (vLLM, LM Studio, llama.cpp …)
        const think = typeof d.reasoning === 'string' ? d.reasoning : typeof d.reasoning_content === 'string' ? d.reasoning_content : '';
        if (think) emit({ type: 'reasoning', text: think });
        if (Array.isArray(d.reasoning_details)) msg.reasoning_details.push(...d.reasoning_details);
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? msg.tool_calls.length;
          const t = (msg.tool_calls[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) t.id = tc.id;
          if (tc.function?.name) t.function.name += tc.function.name;
          if (tc.function?.arguments) t.function.arguments += tc.function.arguments;
          emit({ type: 'tool', index: i, name: t.function.name, chars: t.function.arguments.length });
        }
      }
    }
  } catch (err) {
    if (ctrl.signal.aborted) return { aborted: true, partial: msg };
    return { error: `Network error: ${err.message || err}`, code: 'network', partial: msg };
  } finally {
    aiRequests.delete(reqId);
  }
  msg.tool_calls = msg.tool_calls.filter(Boolean);
  // some servers (Ollama) send calls without ids; tool results must point at one
  msg.tool_calls.forEach((c, i) => { if (!c.id) c.id = `call_${reqId}_${i}`; });
  if (!msg.tool_calls.length) delete msg.tool_calls;
  if (!msg.reasoning_details.length) delete msg.reasoning_details;
  // with the user's own provider key (BYOK) OpenRouter reports cost 0; show what the provider bills
  const upstream = usage && usage.cost_details && usage.cost_details.upstream_inference_cost;
  if (usage && !usage.cost && typeof upstream === 'number') usage.cost = upstream;
  // MANIMUI_AI_LOG=<file> appends one JSON line per call (provider, tokens, cache hits): for checking prompt caching
  if (process.env.MANIMUI_AI_LOG && usage) {
    const d = usage.prompt_tokens_details || {};
    const line = { t: new Date().toISOString(), provider, finish, prompt: usage.prompt_tokens, cached: d.cached_tokens || 0, written: d.cache_write_tokens || 0, out: usage.completion_tokens, cost: usage.cost };
    try { fs.appendFileSync(process.env.MANIMUI_AI_LOG, `${JSON.stringify(line)}\n`); } catch (_) { /* best effort */ }
  }
  if (!provider && t.kind === 'custom') provider = t.label;
  return { message: msg, finish, usage, provider };
});

// ------------------------------------------------------------------ updates
// New versions are GitHub Releases of the repo named in package.json "repository", published by
// .github/workflows/release.yml (+ scripts/release-mac.sh for the Mac files). Installs that can
// update themselves download only the changed blocks when they can:
//   AppImage → replaces itself · Windows (NSIS, per user) → runs the new installer silently ·
//   Mac (signed + notarized release build) → Squirrel swaps the .app from the zip.
// Any other install (.deb, a Mac build made locally with the non-commercial library) is only told
// that a new version exists, with a link to the download page; from source there is nothing to do.
// MANIMUI_UPDATE_URL points the updater at a plain folder of release files instead (tests);
// MANIMUI_UPDATE_MODE forces install|notify|source, MANIMUI_UPDATE_CACHE names the download
// cache folder, MANIMUI_UPDATE_DELAY_MS sets the first background check (default 10 s).
const PKG = require('../package.json');
const REPO = (() => {
  const m = String((PKG.repository && PKG.repository.url) || PKG.repository || '').match(/github(?:\.com[:/]|:)([^/\s]+)\/([^/.#\s]+)/);
  return m ? { owner: m[1], repo: m[2] } : null;
})();
const RELEASES_PAGE = REPO ? `https://github.com/${REPO.owner}/${REPO.repo}/releases/latest` : null;
const UPDATE_URL = process.env.MANIMUI_UPDATE_URL || '';
const UPDATE_FIRST_CHECK_MS = Number(process.env.MANIMUI_UPDATE_DELAY_MS) || 10000;
const UPDATE_EVERY_MS = 6 * 3600 * 1000;

function updateMode() {
  const forced = process.env.MANIMUI_UPDATE_MODE;
  if (['install', 'notify', 'source'].includes(forced)) return forced;
  if (!app.isPackaged && !UPDATE_URL) return 'source';
  if (!UPDATE_URL && !REPO) return 'source';
  if (process.platform === 'linux' && process.env.APPIMAGE) return 'install';
  if (WIN && app.isPackaged) return 'install';
  // packaging/mac/build.sh marks builds that carry the non-commercial library (local installs
  // only): updating would swap them for the public build
  if (process.platform === 'darwin' && app.isPackaged && !PKG.manimuiLocalBuild) return 'install';
  return 'notify';
}

/** The electron-updater class that can install on this system; checking works with any of them
 *  (the feed file — latest-linux.yml / latest-mac.yml / latest.yml — follows process.platform). */
function updaterClass() {
  const eu = require('electron-updater');
  if (updateMode() === 'install') {
    if (process.env.APPIMAGE) return eu.AppImageUpdater; // (tests fake an AppImage on any OS)
    if (WIN) return eu.NsisUpdater;
    if (process.platform === 'darwin') return eu.MacUpdater;
  }
  return eu.AppImageUpdater;
}

let updater = null;
// state: idle | checking | latest | available | downloading | ready | error
let update = { state: 'idle' };

function publicUpdate() {
  const s = readSettings();
  return {
    ...update,
    mode: updateMode(),
    current: app.getVersion(),
    page: RELEASES_PAGE,
    autoCheck: s.autoCheckUpdates !== false,
    lastCheck: s.lastUpdateCheck || null,
  };
}

function setUpdate(next) {
  update = next;
  send('update:state', publicUpdate());
}

/** GitHub serves release notes as HTML; the panel shows plain text. */
function notesText(notes) {
  if (!notes) return '';
  const raw = Array.isArray(notes) ? notes.map((n) => `${n.version}\n${n.note || ''}`).join('\n\n') : String(notes);
  return raw
    .replace(/<\s*(br|\/p|\/li|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 4000);
}

function getUpdater() {
  if (updater) return updater;
  const Updater = updaterClass();
  const u = new Updater();
  // Our own config file only names the download cache; the feed comes from setFeedURL below, so
  // nothing depends on the app-update.yml electron-builder may or may not have written.
  const cfg = path.join(app.getPath('userData'), 'updater.yml');
  const cacheName = (process.env.MANIMUI_UPDATE_CACHE || 'manimui-updater').replace(/[^\w.-]/g, '');
  try { fs.writeFileSync(cfg, `updaterCacheDirName: ${cacheName}\n`); } catch (e) { /* read-only? cache falls back to app name */ }
  u.updateConfigPath = cfg;
  u.forceDevUpdateConfig = true; // we decide when the updater may run (updateMode), not electron-updater
  u.autoDownload = false;
  u.autoInstallOnAppQuit = updateMode() === 'install';
  u.allowPrerelease = false;
  u.disableDifferentialDownload = !!process.env.MANIMUI_UPDATE_NO_DIFF;
  u.logger = { info: (m) => console.log('[update]', m), warn: (m) => console.warn('[update]', m), error: (m) => console.error('[update]', m), debug: () => {} };
  // single-range requests for the differential download, like GitHub (which serves no multipart ranges)
  if (UPDATE_URL) u.setFeedURL({ provider: 'generic', url: UPDATE_URL, useMultipleRangeRequest: false });
  else u.setFeedURL({ provider: 'github', owner: REPO.owner, repo: REPO.repo });
  u.on('download-progress', (p) => {
    if (update.state !== 'downloading') return;
    setUpdate({ ...update, percent: p.percent, transferred: p.transferred, total: p.total, bytesPerSecond: p.bytesPerSecond });
  });
  updater = u;
  return u;
}

async function checkForUpdate({ silent } = {}) {
  const mode = updateMode();
  if (mode === 'source') return publicUpdate();
  if (['checking', 'downloading'].includes(update.state)) return publicUpdate();
  if (update.state === 'ready') return publicUpdate(); // already downloaded: just restart
  const before = update;
  setUpdate({ state: 'checking', silent: !!silent });
  try {
    const r = await getUpdater().checkForUpdates();
    try { writeSettings({ lastUpdateCheck: new Date().toISOString() }); } catch (e) { /* not fatal */ }
    if (r && r.isUpdateAvailable) {
      const info = r.updateInfo;
      setUpdate({ state: 'available', version: info.version, notes: notesText(info.releaseNotes), date: info.releaseDate || null, silent: !!silent });
      // Installs that can update themselves fetch it right away (only the changed blocks when a
      // previous download is cached); the user is asked once, when it is ready: "Restart".
      if (mode === 'install') return downloadUpdate({ silent });
    } else {
      setUpdate({ state: 'latest', version: r && r.updateInfo ? r.updateInfo.version : app.getVersion() });
    }
  } catch (e) {
    // A silent background check that fails (offline…) leaves the panel as it was.
    if (silent) setUpdate(before.state === 'checking' ? { state: 'idle' } : before);
    else setUpdate({ state: 'error', error: friendlyUpdateError(e) });
  }
  return publicUpdate();
}

function friendlyUpdateError(e) {
  const msg = String((e && e.message) || e);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|net::ERR_/i.test(msg)) return 'Could not reach the update server. Check your internet connection.';
  if (/sha512 checksum mismatch/i.test(msg)) return 'The download was corrupted (checksum mismatch). Try again.';
  if (/HttpError: 404|Cannot find latest|No published versions|Unable to find latest version/i.test(msg)) return 'No published release found yet.';
  const http = msg.match(/(?:HttpError: |^)([45]\d\d)\b/);
  if (http) return `The update server answered with an error (HTTP ${http[1]}). Try again later.`;
  if (/EACCES|EPERM|read-only/i.test(msg)) {
    const where = process.env.APPIMAGE ? 'Move the AppImage to a folder you can write to' : process.platform === 'darwin' ? 'Move ManimUI to the Applications folder' : 'Reinstall ManimUI';
    return `ManimUI cannot replace its own files (${msg.split('\n')[0]}). ${where}, or download the new version by hand.`;
  }
  return msg.split('\n')[0].slice(0, 300);
}

ipcMain.handle('update:get', async () => publicUpdate());
ipcMain.handle('update:check', async () => checkForUpdate({ silent: false }));

/** available → downloading → ready. A background download that fails falls back to "available"
 *  (Settings offers Download again) instead of showing an error nobody asked for. */
async function downloadUpdate({ silent } = {}) {
  if (update.state !== 'available') return publicUpdate();
  const avail = update;
  const { version, notes, date } = avail;
  setUpdate({ state: 'downloading', version, notes, date, percent: 0, silent: !!silent });
  try {
    await getUpdater().downloadUpdate();
    setUpdate({ state: 'ready', version, notes, date, silent: !!silent });
  } catch (e) {
    console.error('[update] download failed:', (e && e.message) || e);
    if (silent) setUpdate({ ...avail, silent: true });
    else setUpdate({ state: 'error', error: friendlyUpdateError(e), version });
  }
  return publicUpdate();
}

ipcMain.handle('update:download', async () => {
  if (updateMode() !== 'install') return { error: 'This installation cannot update itself — download the new version from the releases page.' };
  if (update.state !== 'available') return publicUpdate();
  // re-check first: the background download that failed may have had stale release info
  return checkForUpdate({ silent: false });
});

ipcMain.handle('update:install', async () => {
  if (update.state !== 'ready') return { error: 'No update downloaded yet.' };
  // Save the open project first: the new version starts before this window is gone.
  if (win && !win.isDestroyed()) await flushRenderer(win);
  quitting = true;
  if (engine) engine.kill();
  setImmediate(() => getUpdater().quitAndInstall(true, true));
  return { ok: true };
});

ipcMain.handle('update:setAuto', async (_e, on) => {
  writeSettings({ autoCheckUpdates: !!on });
  return publicUpdate();
});

ipcMain.handle('update:openPage', async () => {
  if (RELEASES_PAGE) await shell.openExternal(RELEASES_PAGE);
});

ipcMain.handle('latex:get', async () => latex.get());
ipcMain.handle('latex:install', async () => latex.install());

function scheduleUpdateChecks() {
  if (updateMode() === 'source') return;
  const tick = () => {
    if (readSettings().autoCheckUpdates === false) return;
    checkForUpdate({ silent: true }).catch(() => {});
  };
  setTimeout(tick, UPDATE_FIRST_CHECK_MS);
  setInterval(tick, UPDATE_EVERY_MS).unref();
}


// ------------------------------------------------------------------ project service host (MCP)
// What the project service (src/service, bundled to dist/service/service.cjs) may do with files,
// the engine and the version history — the same code paths the window uses.
function serviceHost() {
  const { nativeImage } = require('electron');
  const stripHid = (data) => { if (data && typeof data === 'object') { const { historyId: _h, ...rest } = data; return rest; } return data; };
  return {
    enginePort: async () => { await engineReady; return enginePort; },
    encodePng: async (rgba, w, h) => {
      const src = Buffer.from(rgba);
      const bgra = Buffer.alloc(src.length);
      for (let i = 0; i < src.length; i += 4) { bgra[i] = src[i + 2]; bgra[i + 1] = src[i + 1]; bgra[i + 2] = src[i]; bgra[i + 3] = src[i + 3]; }
      return nativeImage.createFromBitmap(bgra, { width: w, height: h }).toDataURL();
    },
    readProject: (file) => stripHid(JSON.parse(readProjectFile(file))),
    writeProject: (file, data) => {
      try {
        const r = autosaveTo(file, data, true);
        if (r.disabled) { writeAtomic(file, JSON.stringify(withHid(data, file), null, 2)); return { path: file }; }
        return r;
      } catch (e) { return { error: String(e.message || e) }; }
    },
    writeProjectAs: (file, data) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const hid = data && data.historyId;
        writeAtomic(file, JSON.stringify(hid ? { ...data, historyId: forkHistory(hid) } : data, null, 2));
        touchRecent(file);
        return { path: file };
      } catch (e) { return { error: String(e.message || e) }; }
    },
    newProjectPath: (name) => (fileAutosave() ? uniqueProjectPath(projectsDir(true), safeFileName(name)) : null),
    commitVersion: (file, message) => invokeLocal('history:commit', { path: file, message }),
    rename: (file, name) => invokeLocal('projects:rename', { path: file, name }),
    duplicate: (file) => invokeLocal('projects:duplicate', file),
    trash: (file) => invokeLocal('projects:trash', file),
    recentFiles: () => readRecents().filter((r) => fs.existsSync(r.path)).map((r) => ({ path: r.path, name: path.basename(r.path).replace(/\.manimui$/, ''), opened: r.opened })),
  };
}

// ------------------------------------------------------------------ lifecycle
app.whenReady().then(() => {
  buildMenu();
  startEngine().catch((e) => console.error('[main]', e.message));
  createWindow();
  mcp.start(() => win, serviceHost());
  setTimeout(() => purgeExpired().catch(() => {}), 15000);
  scheduleUpdateChecks();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => mcp.stop());

app.on('before-quit', () => {
  quitting = true;
  if (engine) engine.kill();
});

app.on('window-all-closed', () => {
  quitting = true;
  if (engine) engine.kill();
  app.quit();
});
