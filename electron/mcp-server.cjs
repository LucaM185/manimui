// ManimUI side of the Claude Code connection (see mcp-bridge.cjs, the MCP server Claude Code runs).
//
// The main process listens on 127.0.0.1 (random port) and accepts requests carrying the bearer
// token it wrote to <userData>/mcp/endpoint.json (0600). Requests with an Origin header (web pages)
// are refused. Each bridge (one per MCP client connection) sends its own client id.
// Project tools run in the project service (src/service → dist/service/service.cjs), here in the
// main process, on projects addressed by project_id — independent of the window. UI tools
// (screenshot, ui_*) are handed to the window (src/agent/mcp.ts), which also links its tabs to the
// service's projects (src/serviceSync.ts). launch.json remembers how to start the app, so the bridge can open ManimUI
// when Claude Code calls a tool while it is closed. MANIMUI_MCP=0 turns all of it off.
const { app, ipcMain, Menu } = require('electron');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const MCP_DIR = process.env.MANIMUI_MCP_DIR || path.join(app.getPath('userData'), 'mcp');
const ENDPOINT = path.join(MCP_DIR, 'endpoint.json');
const LAUNCH = path.join(MCP_DIR, 'launch.json');
const TOOLS_CACHE = path.join(MCP_DIR, 'tools.json');
const SERVER_NAME = 'manimui';
const MAX_BODY = 32 * 1024 * 1024;
const CALL_TIMEOUT_MS = 20 * 60 * 1000; // export_video waits for the render

let server = null;
let token = null;
let port = null;
let rendererTools = null; // set when the renderer is ready
let service = null;
let serviceError = null;
let screenPath = null;
const windowRequests = new Map();
let getWin = () => null;
const pending = new Map();
let seq = 0;

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) { /* best effort */ }
}

/** How to start this app again from a terminal-less process. */
function launchSpec() {
  const exe = process.execPath;
  if (app.isPackaged) {
    if (process.platform === 'darwin') {
      const bundle = exe.replace(/\/Contents\/MacOS\/[^/]+$/, '');
      if (bundle.endsWith('.app')) return { command: '/usr/bin/open', args: ['-a', bundle] };
    }
    if (process.env.APPIMAGE) return { command: process.env.APPIMAGE, args: [] };
    return { command: exe, args: [] };
  }
  return { command: exe, args: [path.join(__dirname, '..')], cwd: path.join(__dirname, '..') };
}

/** Where the bridge script is on disk (packaged builds: resources/scripts, a real file outside app.asar). */
function bridgePath() {
  if (__dirname.includes(`${path.sep}app.asar`)) return path.join(process.resourcesPath, 'scripts', 'mcp-bridge.cjs');
  return path.join(__dirname, 'mcp-bridge.cjs');
}

/** The stdio server config Claude Code stores (claude mcp add-json). */
function serverConfig() {
  return {
    type: 'stdio',
    command: process.execPath,
    args: [bridgePath()],
    env: { ELECTRON_RUN_AS_NODE: '1', MANIMUI_MCP_DIR: MCP_DIR },
  };
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function addCommand() {
  const json = JSON.stringify(serverConfig());
  return process.platform === 'win32'
    ? `claude mcp add-json -s user ${SERVER_NAME} "${json.replace(/"/g, '\\"')}"`
    : `claude mcp add-json -s user ${SERVER_NAME} ${shQuote(json)}`;
}

// ------------------------------------------------------------------ Claude Code registration
/** Claude Code's CLI: on PATH (login shell), the native installer, Homebrew, or the VS Code / Cursor extension. */
function findClaude() {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const cands = [
    path.join(home, '.local', 'bin', exe),
    path.join(home, '.claude', 'local', exe),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.npm-global', 'bin', exe),
  ];
  for (const p of (process.env.PATH || '').split(path.delimiter)) if (p) cands.push(path.join(p, exe));
  for (const ext of ['.cursor', '.vscode', '.windsurf', '.vscode-insiders']) {
    const dir = path.join(home, ext, 'extensions');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.startsWith('anthropic.claude-code-')).sort().reverse(); } catch (e) { /* none */ }
    for (const n of names) cands.push(path.join(dir, n, 'resources', 'native-binary', exe));
  }
  return cands.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;
}

function claudeConfigFile() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
}

/** Is ManimUI registered in Claude Code's user config, and with this app's current paths? */
function registration() {
  let entry = null;
  try { entry = (JSON.parse(fs.readFileSync(claudeConfigFile(), 'utf8')).mcpServers || {})[SERVER_NAME] || null; } catch (e) { /* none */ }
  const want = serverConfig();
  const current = !!entry && entry.command === want.command && JSON.stringify(entry.args || []) === JSON.stringify(want.args)
    && (entry.env || {}).MANIMUI_MCP_DIR === want.env.MANIMUI_MCP_DIR;
  return { added: !!entry, current };
}

function run(cmd, args) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    execFile(cmd, args, { timeout: 30000, env }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim(), err });
    });
  });
}

async function addToClaude() {
  if (process.env.MANIMUI_TEST_CLAUDE_CONFIG) {
    // tests: write the entry the CLI would write, without touching the real config
    const f = claudeConfigFile();
    let j = {};
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { /* new */ }
    j.mcpServers = { ...(j.mcpServers || {}), [SERVER_NAME]: serverConfig() };
    fs.writeFileSync(f, JSON.stringify(j, null, 2));
    return { ok: true, ...status() };
  }
  const claude = findClaude();
  if (!claude) return { ok: false, error: 'Claude Code was not found on this computer. Copy the command and run it in a terminal where `claude` works.', ...status() };
  if (registration().added) await run(claude, ['mcp', 'remove', '-s', 'user', SERVER_NAME]);
  const r = await run(claude, ['mcp', 'add-json', '-s', 'user', SERVER_NAME, JSON.stringify(serverConfig())]);
  if (!r.ok) return { ok: false, error: r.out.split('\n').slice(-3).join(' ') || String(r.err && r.err.message), ...status() };
  return { ok: true, ...status() };
}


// ------------------------------------------------------------------ Codex registration
// Codex (OpenAI's CLI / IDE extension) reads MCP servers from $CODEX_HOME/config.toml
// ([mcp_servers.<name>] tables). Its default tool timeout is 60 s: renders and exports need more.
const codexFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
const tomlStr = (v) => JSON.stringify(String(v)); // a JSON string is a valid TOML basic string

function codexToml() {
  const c = serverConfig();
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlStr(c.command)}`,
    `args = [${c.args.map(tomlStr).join(', ')}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 1200',
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...Object.entries(c.env).map(([k, v]) => `${k} = ${tomlStr(v)}`),
  ].join('\n');
}

/** config.toml without our tables (and the rest untouched). */
function withoutCodexEntry(text) {
  const out = [];
  let skip = false;
  for (const line of text.split('\n')) {
    const h = /^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/.exec(line);
    if (h) skip = h[1] === `mcp_servers.${SERVER_NAME}` || h[1].startsWith(`mcp_servers.${SERVER_NAME}.`);
    if (!skip) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function codexRegistration() {
  let text = '';
  try { text = fs.readFileSync(codexFile(), 'utf8'); } catch (e) { return { added: false, current: false }; }
  const added = new RegExp(`^\\s*\\[\\s*mcp_servers\\.${SERVER_NAME}\\s*\\]`, 'm').test(text);
  const c = serverConfig();
  const current = added && text.includes(`command = ${tomlStr(c.command)}`) && text.includes(tomlStr(c.args[0])) && text.includes(tomlStr(c.env.MANIMUI_MCP_DIR));
  return { added, current };
}

function addToCodex() {
  try {
    const f = codexFile();
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { /* new file */ }
    const base = withoutCodexEntry(text);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (text) fs.writeFileSync(`${f}.manimui-backup`, text);
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${base ? `${base}\n\n` : ''}${codexToml()}\n`);
    fs.renameSync(tmp, f);
    return { ok: true, ...status() };
  } catch (e) {
    return { ok: false, error: `Could not write ${codexFile()}: ${e.message}`, ...status() };
  }
}

ipcMain.handle('mcp:addToCodex', async () => addToCodex());

function status() {
  return {
    enabled: !!server,
    port,
    ready: !!rendererTools,
    command: addCommand(),
    ...registration(),
    codex: { ...codexRegistration(), file: codexFile(), toml: codexToml() },
  };
}

// ------------------------------------------------------------------ HTTP endpoint
function callRenderer(name, args) {
  const win = getWin();
  if (!win || win.isDestroyed() || !rendererTools) return Promise.reject(Object.assign(new Error('ManimUI is starting'), { starting: true }));
  const id = `m${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('The tool did not finish in time.')); }, CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    win.webContents.send('mcp:call', { id, name, args });
  });
}

ipcMain.on('mcp:result', (_e, { id, result }) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  p.resolve(result);
});

ipcMain.on('mcp:ready', () => { rendererTools = true; });


// ------------------------------------------------------------------ screenshots + real input (UI tools)
/** PNG data URL of the window (or a rect of it, in CSS px), at most maxWidth px wide. */
ipcMain.handle('mcp:capture', async (_e, { rect, maxWidth = 1600 } = {}) => {
  const win = getWin();
  if (!win || win.isDestroyed()) return { error: 'no window' };
  const r = rect ? { x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) } : undefined;
  let img = await win.webContents.capturePage(r);
  if (img.isEmpty()) return { error: 'the window is not painted (minimized or hidden?)' };
  const size = img.getSize();
  if (size.width > maxWidth) img = img.resize({ width: Math.round(maxWidth), quality: 'good' });
  const out = img.getSize();
  return { url: img.toDataURL(), width: out.width, height: out.height };
});

const MOD_ALIASES = { cmd: 'meta', command: 'meta', meta: 'meta', super: 'meta', ctrl: 'control', control: 'control', alt: 'alt', option: 'alt', shift: 'shift', cmdorctrl: process.platform === 'darwin' ? 'meta' : 'control' };
const normMods = (mods) => [...new Set((mods || []).map((m) => MOD_ALIASES[String(m).toLowerCase()] || String(m).toLowerCase()))].sort();

/** The app-menu item whose accelerator is this key combo (⌘Z, ⌘S…): menu shortcuts never reach the page. */
function menuItemFor(key, mods) {
  const want = `${normMods(mods).join('+')}|${String(key).toLowerCase()}`;
  const walk = (items) => {
    for (const it of items || []) {
      if (it.accelerator) {
        const parts = String(it.accelerator).split('+');
        const k = parts.pop().toLowerCase();
        if (`${normMods(parts).join('+')}|${k}` === want) return it;
      }
      const sub = it.submenu && walk(it.submenu.items);
      if (sub) return sub;
    }
    return null;
  };
  const m = Menu.getApplicationMenu();
  return m ? walk(m.items) : null;
}

const KEY_NAMES = { enter: 'Enter', return: 'Enter', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete', tab: 'Tab', space: 'Space', ' ': 'Space',
  arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right', arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' };

/** Real input events: { type: click|down|up|move|wheel|key|text, … } in CSS px. */
ipcMain.handle('mcp:input', async (_e, events) => {
  const win = getWin();
  if (!win || win.isDestroyed()) return { error: 'no window' };
  const wc = win.webContents;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const notes = [];
  for (const ev of events || []) {
    const modifiers = normMods(ev.modifiers);
    const button = ev.button || 'left';
    const at = { x: Math.round(ev.x || 0), y: Math.round(ev.y || 0) };
    if (ev.type === 'move') wc.sendInputEvent({ type: 'mouseMove', ...at, modifiers, ...(ev.pressed ? { button, buttons: 1 } : {}) });
    else if (ev.type === 'down') wc.sendInputEvent({ type: 'mouseDown', ...at, button, clickCount: ev.count || 1, modifiers });
    else if (ev.type === 'up') wc.sendInputEvent({ type: 'mouseUp', ...at, button, clickCount: ev.count || 1, modifiers });
    else if (ev.type === 'click') {
      wc.sendInputEvent({ type: 'mouseMove', ...at, modifiers });
      for (let i = 1; i <= (ev.count || 1); i++) {
        wc.sendInputEvent({ type: 'mouseDown', ...at, button, clickCount: i, modifiers });
        wc.sendInputEvent({ type: 'mouseUp', ...at, button, clickCount: i, modifiers });
        await pause(30);
      }
    } else if (ev.type === 'wheel') wc.sendInputEvent({ type: 'mouseWheel', ...at, deltaX: -(ev.dx || 0), deltaY: -(ev.dy || 0), modifiers });
    else if (ev.type === 'text') wc.insertText(String(ev.text || ''));
    else if (ev.type === 'key') {
      const item = modifiers.some((m) => m === 'meta' || m === 'control') ? menuItemFor(ev.key, modifiers) : null;
      if (item && item.enabled !== false && typeof item.click === 'function') {
        item.click(item, win, {});
        notes.push(`ran menu item "${item.label}"`);
      } else {
        const k = KEY_NAMES[String(ev.key).toLowerCase()] || String(ev.key);
        wc.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers });
        if (k.length === 1 && !modifiers.some((m) => m !== 'shift')) wc.sendInputEvent({ type: 'char', keyCode: k, modifiers });
        wc.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers });
      }
    }
    await pause(ev.wait ?? 16);
  }
  return { ok: true, notes };
});

ipcMain.handle('mcp:status', async () => status());
ipcMain.handle('mcp:addToClaude', async () => addToClaude());

// ------------------------------------------------------------------ the project service
function loadService(host) {
  const file = path.join(__dirname, '..', 'dist', 'service', 'service.cjs');
  try {
    const { createProjectService } = require(file);
    service = createProjectService({
      ...host,
      stateDir: MCP_DIR,
      readJson: (f) => JSON.parse(fs.readFileSync(f, 'utf8')),
      writeJson: (f, data) => writePrivate(f, data),
      exists: (f) => fs.existsSync(f),
      realpath: (f) => fs.realpathSync(f),
      window: {
        claim: (file, id, real) => askWindow('claim', { path: file, id, real }, 3000, false),
        screenProject: () => askWindow('screen', {}, 15000, true),
        screenPath: () => screenPath,
        notify: (event, payload) => { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send(event, payload); },
        show: async (id, file) => (await askWindow('show', { id, path: file }, 30000, true)) || { error: 'The ManimUI window is not available.' },
        uiTool: async (name, args) => {
          for (let i = 0; i < 300 && !rendererTools; i++) await new Promise((r) => setTimeout(r, 100));
          return callRenderer(name, args).catch((e) => ({ ok: false, text: `ERROR window: ${e.message}`, summary: name }));
        },
      },
    });
  } catch (e) {
    serviceError = `project service unavailable (${e.message}); run "npm run build"`;
    console.error('[mcp]', serviceError);
  }
}

/** Ask the window something (null when there is no window, or it doesn't answer in time). */
async function askWindow(name, payload, timeoutMs, waitForWindow) {
  if (waitForWindow) for (let i = 0; i < timeoutMs / 100 && !rendererTools; i++) await new Promise((r) => setTimeout(r, 100));
  const w = getWin();
  if (!w || w.isDestroyed() || !rendererTools) return null;
  const reqId = `w${++seq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { windowRequests.delete(reqId); resolve(null); }, timeoutMs);
    windowRequests.set(reqId, (result) => { clearTimeout(timer); resolve(result); });
    w.webContents.send('svc:request', { reqId, name, payload });
  });
}

ipcMain.on('svc:reply', (_e, { reqId, result }) => {
  const done = windowRequests.get(reqId);
  if (done) { windowRequests.delete(reqId); done(result); }
});
ipcMain.on('svc:screen', (_e, p) => { screenPath = p || null; });
ipcMain.handle('svc:attach', async (_e, p) => (service ? service.attach(p) : null));
ipcMain.handle('svc:push', async (_e, { id, baseRev, project }) => (service ? service.push(id, baseRev, project) : { error: 'closed' }));
ipcMain.handle('svc:save', async (_e, id) => (service ? service.saveFromWindow(id) : { error: 'closed' }));
ipcMain.on('svc:detach', (_e, id) => { if (service) service.detach(id); });
ipcMain.handle('svc:realpath', async (_e, p) => { try { return fs.realpathSync(p); } catch (e) { return p; } });

/** Files the service has open: the window's autosave must not write them (main.cjs). */
const isServicePath = (p) => !!service && service.isOpenPath(p);
const fileMoved = (from, to) => { if (service) service.fileMoved(from, to); };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function authorized(req) {
  if (req.headers.origin) return false; // browsers send Origin; the bridge never does
  const host = String(req.headers.host || '');
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false; // DNS rebinding
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function handle(req, res) {
  if (!authorized(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET' && req.url === '/tools') {
    if (!service) return sendJson(res, 500, { error: serviceError || 'project service unavailable' });
    return sendJson(res, 200, { tools: service.tools() });
  }
  if (req.method === 'POST' && req.url === '/call') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { sendJson(res, 413, { error: 'request too large' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return sendJson(res, 400, { error: 'invalid JSON' }); }
      if (!body || typeof body.name !== 'string') return sendJson(res, 400, { error: 'missing tool name' });
      if (!service) return sendJson(res, 500, { error: serviceError || 'project service unavailable' });
      // one id per MCP connection (bridge process): "the project this connection uses", authorship
      const client = { id: String(req.headers['x-manimui-client'] || 'anonymous').slice(0, 64), name: String(req.headers['x-manimui-client-name'] || '').slice(0, 40) };
      try {
        sendJson(res, 200, await service.call(client, body.name, body.args && typeof body.args === 'object' ? body.args : {}));
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
    });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

function start(winGetter, host) {
  getWin = winGetter;
  try { writePrivate(LAUNCH, { launch: launchSpec() }); } catch (e) { /* best effort */ }
  if (process.env.MANIMUI_MCP === '0') return;
  loadService(host);
  if (service) { try { writePrivate(TOOLS_CACHE, { tools: service.tools(), version: app.getVersion() }); } catch (e) { /* best effort */ } }
  token = crypto.randomBytes(32).toString('hex');
  server = http.createServer(handle);
  server.on('error', (e) => { console.error('[mcp]', e.message); server = null; });
  server.listen(0, '127.0.0.1', () => {
    port = server.address().port;
    try {
      writePrivate(ENDPOINT, { port, token, pid: process.pid, version: app.getVersion(), launch: launchSpec() });
    } catch (e) {
      console.error('[mcp] could not write endpoint:', e.message);
    }
  });
}

/** The window reloaded or closed: the renderer has to announce itself again. */
function rendererGone() {
  rendererTools = null;
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error('ManimUI reloaded while the tool was running.'));
    pending.delete(id);
  }
}

function stop() {
  if (service) service.flushAll();
  try {
    const e = JSON.parse(fs.readFileSync(ENDPOINT, 'utf8'));
    if (e.pid === process.pid) fs.unlinkSync(ENDPOINT);
  } catch (e) { /* gone */ }
  if (server) server.close();
  server = null;
}

module.exports = { start, stop, rendererGone, status, isServicePath, fileMoved, flushProjects: () => service && service.flushAll() };
