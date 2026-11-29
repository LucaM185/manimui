// Claude Code ↔ ManimUI over MCP: runs electron/mcp-bridge.cjs exactly as Claude Code would (the
// app's own binary with ELECTRON_RUN_AS_NODE=1, JSON-RPC over stdio) against a running app, and
// checks the endpoint's security, the tools, undo steps and Settings → Claude Code.
//   node tests/mcp.mjs   (free: no AI calls)
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.MS_OUT || path.join(ROOT, 'tests', 'out'); fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-mcp-'));
const MCP_DIR = path.join(TMP, 'mcp');
const ELECTRON = require('electron');
const BRIDGE = path.join(ROOT, 'electron', 'mcp-bridge.cjs');
const fails = []; const check = (c, m) => { console.log(c ? '   ✓' : '   ✗', m); if (!c) fails.push(m); };

/** A Claude Code stand-in: the bridge as a child process, requests matched by id. */
function bridge(dir = MCP_DIR) {
  const p = spawn(ELECTRON, [BRIDGE], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MANIMUI_MCP_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let seq = 0;
  const waiting = new Map(); const notes = [];
  p.stdout.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } else notes.push(m);
    }
  });
  let err = ''; p.stderr.on('data', (c) => { err += c; });
  const rpc = (method, params, timeout = 120000) => new Promise((res, rej) => {
    const id = ++seq;
    const t = setTimeout(() => rej(new Error(`${method} timed out; stderr: ${err}`)), timeout);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args = {}, timeout) => (await rpc('tools/call', { name, arguments: args }, timeout)).result;
  const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { p, rpc, call, text, notes, close: () => p.kill() };
}

const raw = (port, opts, body) => new Promise((res) => {
  const req = http.request({ host: '127.0.0.1', port, ...opts }, (r) => { let d = ''; r.on('data', (c) => { d += c; }); r.on('end', () => res({ code: r.statusCode, body: d })); });
  req.on('error', (e) => res({ code: 0, body: e.message }));
  if (body) req.write(body);
  req.end();
});

// ------------------------------------------------------------------ app closed, never ran
{
  console.log('\n1. no app');
  const b = bridge(path.join(TMP, 'empty'));
  const init = await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  check(init.result?.serverInfo?.name === 'manimui' && init.result.protocolVersion === '2025-06-18', 'initialize answers (protocol version echoed)');
  check(/get_guide/.test(init.result.instructions || ''), 'server instructions point to get_guide');
  const list = await b.rpc('tools/list', {});
  check(list.result.tools.length >= 1, 'tools/list works without the app (fallback list)');
  const r = await b.call('get_editor_state', {}, 10000);
  check(r.isError && /not running/i.test(b.text(r)), `tool call without the app → clear error ("${b.text(r)}")`);
  b.close();
}

// ------------------------------------------------------------------ app closed: the first call starts it
{
  console.log('\n1b. auto-launch');
  const dir = path.join(TMP, 'launch');
  fs.mkdirSync(dir, { recursive: true });
  // a stand-in app: after a boot delay it writes endpoint.json and answers like ManimUI would
  const fake = path.join(TMP, 'fake-app.cjs');
  fs.writeFileSync(fake, `
    const http = require('http'), fs = require('fs'), path = require('path');
    setTimeout(() => {
      const s = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/tools') return res.end(JSON.stringify({ tools: [{ name: 'get_editor_state', inputSchema: { type: 'object' } }, { name: 'add_clips', inputSchema: { type: 'object' } }] }));
        res.end(JSON.stringify({ ok: true, text: 'fake app ' + process.env.ELECTRON_RUN_AS_NODE }));
      }).listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(${JSON.stringify(dir)}, 'endpoint.json'), JSON.stringify({ port: s.address().port, token: 't', pid: process.pid })));
      setTimeout(() => process.exit(0), 15000);
    }, 1500);`);
  fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({ launch: { command: process.execPath, args: [fake] } }));
  const b = bridge(dir);
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  await b.rpc('tools/list', {});
  const r = await b.call('get_editor_state', {}, 30000);
  check(!r.isError && b.text(r) === 'fake app undefined', `a call while closed starts the app (without ELECTRON_RUN_AS_NODE) and waits for it ("${b.text(r)}")`);
  await new Promise((res) => setTimeout(res, 500));
  check(b.notes.some((n) => n.method === 'notifications/tools/list_changed'), 'client told the tool list changed once the app answered');
  b.close();
}

// ------------------------------------------------------------------ app running
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE' && k !== 'DEBUG' && !k.startsWith('OPENROUTER')));
Object.assign(env, { MANIMUI_NO_AUTOSAVE: '1', MANIMUI_HIDDEN: '1', MANIMUI_DATA: path.join(TMP, 'data'), MANIMUI_PROJECTS_DIR: path.join(TMP, 'P'),
  MANIMUI_RECENTS: path.join(TMP, 'r.json'), MANIMUI_SETTINGS: path.join(TMP, 'settings.json'), MANIMUI_STARTUP_PROJECTS: '0',
  MANIMUI_MCP_DIR: MCP_DIR, MANIMUI_CHECKPOINTS: path.join(TMP, 'cp'), MANIMUI_CHATS: path.join(TMP, 'chats'),
  MANIMUI_TEST_CLAUDE_CONFIG: '1', CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'), CODEX_HOME: path.join(TMP, 'codex') });
fs.mkdirSync(path.join(TMP, 'codex'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'codex', 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.manimui]\ncommand = "old"\n\n[mcp_servers.manimui.env]\nX = "1"\n\n[mcp_servers.other]\ncommand = "keep-me"\n');
fs.mkdirSync(path.join(TMP, 'claude'), { recursive: true });
const app = await electron.launch({ args: [ROOT], env, cwd: ROOT });
const win = await app.firstWindow();
win.on('pageerror', (e) => console.log('   pageerror:', e.message));
await win.setViewportSize({ width: 1600, height: 1000 });
await win.waitForSelector('.topbar', { timeout: 120000 });
await win.waitForFunction(() => window.__ms.store.getState().engineStatus === 'ready', null, { timeout: 180000 });
const S = (f, a) => win.evaluate(f, a);

console.log('\n2. endpoint');
const ep = JSON.parse(fs.readFileSync(path.join(MCP_DIR, 'endpoint.json'), 'utf8'));
check(ep.port > 0 && ep.token.length === 64, 'endpoint.json written with port + token');
if (process.platform !== 'win32') check((fs.statSync(path.join(MCP_DIR, 'endpoint.json')).mode & 0o077) === 0, 'endpoint.json is owner-only');
check(fs.existsSync(path.join(MCP_DIR, 'launch.json')), 'launch.json remembers how to start the app');
const auth = { authorization: `Bearer ${ep.token}` };
check((await raw(ep.port, { path: '/tools', headers: {} })).code === 403, 'no token → 403');
check((await raw(ep.port, { path: '/tools', headers: { authorization: 'Bearer nope' } })).code === 403, 'wrong token → 403');
check((await raw(ep.port, { path: '/tools', headers: { ...auth, origin: 'https://evil.example' } })).code === 403, 'request from a web page (Origin) → 403');
check((await raw(ep.port, { path: '/tools', headers: { ...auth, host: 'evil.example:80' } })).code === 403, 'foreign Host (DNS rebinding) → 403');
await win.waitForTimeout(500);
check((await raw(ep.port, { path: '/tools', headers: auth })).code === 200, 'right token → 200');

console.log('\n3. tools');
const b = bridge();
await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
b.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tools = (await b.rpc('tools/list', {})).result.tools;
const names = tools.map((t) => t.name);
console.log('     tools:', names.join(', '));
for (const n of ['get_guide', 'get_editor_state', 'add_clips', 'update_clips', 'render_preview', 'set_globals', 'list_projects', 'open_project', 'export_video'])
  check(names.includes(n), `tool ${n} listed`);
check(tools.every((t) => t.inputSchema?.type === 'object'), 'every tool has an object inputSchema');
check(fs.existsSync(path.join(MCP_DIR, 'tools.json')), 'tool list cached for when the app is closed');

const g = await b.call('get_guide');
check(!g.isError && /# ManimUI over MCP/.test(b.text(g)) && /project_id/.test(b.text(g)) && /# Library items/.test(b.text(g)), `get_guide returns the guide + catalogue (${b.text(g).length} chars)`);
const st00 = await b.call('get_editor_state');
check(st00.isError && /^ERROR no_project/.test(b.text(st00)), 'no project_id yet → clear error, no silent fallback to the screen');
// the project on screen, explicitly (gives it a file and links its tab)
const scr = await b.call('open_project', { screen: true });
check(!scr.isError && /project_id: \w+/.test(b.text(scr)), 'open_project {screen: true} → project_id of the project on screen');
await new Promise((r) => setTimeout(r, 500));
const st0 = await b.call('get_editor_state');
check(!st0.isError && /revision: \d+/.test(b.text(st0)) && /on screen in the window/.test(b.text(st0)), 'get_editor_state returns the project (on screen)');

const past0 = await S(() => window.__ms.store.getState().past.length);
const clips0 = await S(() => window.__ms.store.getState().project.clips.map((c) => c.id));
console.log(`     on screen before: ${clips0.length} clips`);
const add = await b.call('add_clips', { clips: [{ item: 'circle', name: 'Ring', x: -2, start: 0, duration: 3, track: 'Ring' }, { item: 'custom', name: 'Title', code: 'title = Text("Hello MCP", font_size=60)\nreturn VGroup(title)', y: 2, start: 0.5, duration: 3, track: 'Title' }] });
console.log('     add_clips →', b.text(add).slice(0, 300).replace(/\n/g, ' '));
check(!add.isError, 'add_clips works');
await new Promise((r) => setTimeout(r, 500));
const clips = await S(() => window.__ms.store.getState().project.clips.map((c) => c.name));
check(clips.includes('Ring') && clips.includes('Title'), `clips appear in the linked tab (${clips.join(', ')})`);
check(await S(() => window.__ms.store.getState().past.length) === past0 + 1, 'one tool call = one undo step in the tab');

const pv = await b.call('render_preview', { times: [1, 2.5] }, 180000);
const imgs = pv.content.filter((c) => c.type === 'image');
check(!pv.isError && imgs.length === 2 && imgs.every((i) => i.mimeType === 'image/png' && i.data.length > 1000), `render_preview returns ${imgs.length} PNG images`);
if (imgs[0]) fs.writeFileSync(path.join(OUT, 'mcp_preview.png'), Buffer.from(imgs[0].data, 'base64'));
check(await S(() => window.__ms.store.getState().past.length) === past0 + 1, 'render_preview adds no undo step');

// code_edits: small exact replacements instead of resending the whole code (all or nothing)
const titleId = await S(() => window.__ms.store.getState().project.clips.find((c) => c.name === 'Title').id);
const pastCe = await S(() => window.__ms.store.getState().past.length);
const ce = await b.call('update_clips', { updates: [{ id: titleId, code_edits: [{ old: '"Hello MCP"', new: '"Hello edits"' }, { old: 'return VGroup(title)', new: 'sub = Text("sub", font_size=30).next_to(title, DOWN)\nreturn VGroup(title, sub)' }] }] });
const ceCode = await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).code, titleId);
check(!ce.isError && /"Hello edits"/.test(ceCode) && /VGroup\(title, sub\)/.test(ceCode) && /1 sub \(Text\)/.test(b.text(ce)), 'update_clips code_edits patches the code and reports the new parts');
const ceBad = await b.call('update_clips', { updates: [{ id: titleId, code_edits: [{ old: '"Hello edits"', new: '"X"' }, { old: 'not in the code', new: 'y' }] }] });
const ceAll = await b.call('update_clips', { updates: [{ id: titleId, code_edits: [{ old: 'title', new: 'titolo', all: true }] }] });
const ceAllCode = await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).code, titleId);
check(!ceAll.isError && !/\btitle\b/.test(ceAllCode) && /VGroup\(titolo, sub\)/.test(ceAllCode), 'code_edits all: true replaces every occurrence');
await S(() => window.__ms.store.getState().undo());
await new Promise((r) => setTimeout(r, 400));
check(/code_edits not applied/.test(b.text(ceBad)) && /"Hello edits"/.test(await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).code, titleId)), '…a non-matching edit leaves the code untouched and says why');
check(await S(() => window.__ms.store.getState().past.length) === pastCe + 1, '…the failed edit adds no undo step');
await S(() => window.__ms.store.getState().undo());
await new Promise((r) => setTimeout(r, 600));
// big projects: an overview without code, then only the clips you need
const brief = b.text(await b.call('get_editor_state', { code: false }));
const one = b.text(await b.call('get_editor_state', { clips: [titleId] }));
check(/code_lines/.test(brief) && !/"code":/.test(brief) && /"name":"Ring"/.test(brief), 'get_editor_state code: false leaves the code out');
check(/Hello MCP/.test(one) && !/"name":"Ring"/.test(one), 'get_editor_state clips: [ids] shows only those clips');

const bad = await b.call('update_clips', { updates: [{ id: 'nope', x: 1 }] });
console.log('     bad update →', b.text(bad).slice(0, 160).replace(/\n/g, ' '));
const unk = await b.call('no_such_tool');
check(unk.isError && /Unknown tool/.test(b.text(unk)), 'unknown tool → error result');

// undo in the app removes the call's changes
await S(() => window.__ms.store.getState().undo());
await new Promise((r) => setTimeout(r, 600));
const afterUndo = await S(() => window.__ms.store.getState().project.clips.map((c) => c.id));
check(JSON.stringify(afterUndo) === JSON.stringify(clips0), `⌘Z undoes the whole add_clips call (${clips0.length} → ${afterUndo.length})`);
const svcAfterUndo = await b.call('get_editor_state');
check(/clip deleted: \S+ "Ring"/.test(b.text(svcAfterUndo)) && !/^project: .*"name":"Ring"/m.test(b.text(svcAfterUndo)), '…in the project service too (and the agent is told)');
await S(() => window.__ms.store.getState().redo());
await new Promise((r) => setTimeout(r, 600));

// projects
const lp = await b.call('list_projects');
check(!lp.isError && JSON.parse(b.text(lp)).open.some((p) => p.on_screen), 'list_projects marks the project on screen');
const np = await b.call('new_project', { name: 'From Claude' });
const legacyNew = await b.call('open_project', { new: true, name: 'Legacy client' });
check(!legacyNew.isError && /project_id: \w+/.test(b.text(legacyNew)), 'legacy open_project new creates an isolated project');
const npId = (/project_id: (\w+)/.exec(b.text(np)) || [])[1];
check(!np.isError && npId && await S(() => window.__ms.store.getState().project.settings.name) !== 'From Claude', 'new_project creates a project without touching the window');
const sp = await b.call('show_project', { project_id: npId });
await new Promise((r) => setTimeout(r, 800));
check(!sp.isError && await S(() => window.__ms.store.getState().project.settings.name) === 'From Claude', 'show_project puts it on screen');
check(await S(() => window.__ms.store.getState().project.clips.length) === 0, '…and it is empty');

// export
await b.call('add_clips', { clips: [{ item: 'square', start: 0, duration: 1 }] });
const vid = path.join(TMP, 'out.mp4');
const ex = await b.call('export_video', { path: vid, width: 640, height: 360, fps: 15 }, 300000);
console.log('     export →', b.text(ex).slice(0, 200).replace(/\n/g, ' '));
check(!ex.isError && fs.existsSync(vid) && fs.statSync(vid).size > 1000, 'export_video writes the file');

console.log('\n4. Settings → Claude Code');
await win.click('[data-testid=tb-settings]');
await win.waitForSelector('[data-testid=settings-claude-code]');
check(!!(await win.$('[data-testid=mcp-add-claude]')), 'Claude Code "Connect" shown when not registered');
check(/Update/.test(await win.textContent('[data-testid=mcp-add-codex]')), 'Codex shows "Update" for an outdated entry');
await win.screenshot({ path: path.join(OUT, 'mcp_settings_before.png') });
await win.click('[data-testid=mcp-add-claude]');
await win.waitForSelector('[data-testid=mcp-linked-claude]', { timeout: 10000 });
await win.click('[data-testid=mcp-add-codex]');
await win.waitForSelector('[data-testid=mcp-linked-codex]', { timeout: 10000 });
const toml = fs.readFileSync(path.join(TMP, 'codex', 'config.toml'), 'utf8');
console.log(toml.split('\n').map((l) => '       ' + l).join('\n'));
check(toml.includes('model = "gpt-5"') && toml.includes('command = "keep-me"'), 'Codex config: other settings and servers kept');
check((toml.match(/\[mcp_servers\.manimui\]/g) || []).length === 1 && !toml.includes('command = "old"') && !/^X = /m.test(toml), 'Codex config: old manimui entry replaced, not duplicated');
check(/tool_timeout_sec = 1200/.test(toml) && /ELECTRON_RUN_AS_NODE = "1"/.test(toml) && toml.includes('mcp-bridge.cjs'), 'Codex config: bridge command, env and long tool timeout');
const cfg = JSON.parse(fs.readFileSync(path.join(TMP, 'claude', '.claude.json'), 'utf8')).mcpServers.manimui;
check(cfg.type === 'stdio' && cfg.env.ELECTRON_RUN_AS_NODE === '1' && cfg.args[0].endsWith('mcp-bridge.cjs') && cfg.env.MANIMUI_MCP_DIR === MCP_DIR, 'registered config runs the bridge with the app binary');
await win.screenshot({ path: path.join(OUT, 'mcp_settings_after.png') });
const cmd = await S(() => window.studio.mcp.status().then((s) => s.command));
check(/^claude mcp add-json -s user manimui '\{.*"ELECTRON_RUN_AS_NODE":"1".*\}'$/.test(cmd), 'copyable command is a valid add-json line');

// the registered config itself works
const b2 = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const got = await new Promise((res) => {
  let d = ''; b2.stdout.on('data', (c) => { d += c; if (d.includes('\n')) res(JSON.parse(d.split('\n')[0])); });
  b2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }) + '\n');
  setTimeout(() => res(null), 20000);
});
check(got && !got.result.isError && /From Claude/.test(got.result.content[0].text), 'the registered command reaches the app');
b2.kill();

console.log('\n5. whole app: UI, files, feedback');
await win.click('[data-testid=settings-close]').catch(() => {});
await win.waitForTimeout(300);
// a fresh project with two clips
const uiNew = await b.call('new_project', { name: 'UI test' });
await b.call('show_project', { project_id: (/project_id: (\w+)/.exec(b.text(uiNew)) || [])[1] });
const made = await b.call('add_clips', { clips: [{ item: 'circle', name: 'Ball', start: 0, duration: 4, track: 'Ball' }, { item: 'square', name: 'Box', x: 3, start: 1, duration: 3, track: 'Box' }] });
console.log('     add →', b.text(made).split('changes')[1]?.replace(/\n/g, ' | '));
check(/changes \(revision \d+, one undo step\):\n(- .*\n)*- clip added: \S+ "Ball" \(circle\)/.test(b.text(made)), 'scene tools report a precise change list');
await win.waitForTimeout(600);
const ballId = await S(() => window.__ms.store.getState().project.clips.find((c) => c.name === 'Ball').id);

const ss = await b.call('screenshot');
const ssImg = ss.content.find((c) => c.type === 'image');
check(!ss.isError && ssImg && ssImg.data.length > 5000, `screenshot of the window (${ssImg ? Math.round(ssImg.data.length / 1024) : 0} KB)`);
if (ssImg) fs.writeFileSync(path.join(OUT, 'mcp_window.png'), Buffer.from(ssImg.data, 'base64'));
const ssT = await b.call('screenshot', { area: 'timeline' });
check(!ssT.isError && ssT.content.some((c) => c.type === 'image'), 'screenshot of one area (timeline)');

const snap = b.text(await b.call('ui_snapshot'));
check(/\[tb-settings\]/.test(snap) && /## timeline/.test(snap), 'ui_snapshot lists controls with testids, by area');

const c1 = await b.call('ui_click', { target: 'tb-settings' });
console.log('     click →', b.text(c1).split('\n').slice(0, 4).join(' | '));
check(!c1.isError && /dialog open: settings-panel/.test(b.text(c1)) && c1.content.some((c) => c.type === 'image'), 'ui_click opens Settings, reports the dialog + screenshot');
const k1 = await b.call('ui_key', { key: 'Escape', screenshot: false });
check(/dialog closed/.test(b.text(k1)), 'ui_key Escape closes it (reported)');

const sel = await b.call('ui_click', { target: `.clip[data-clip="${ballId}"]`, screenshot: 'timeline' });
check(/selection: /.test(b.text(sel)) && await S((id) => window.__ms.store.getState().selection.includes(id), ballId), 'clicking a timeline clip selects it (reported)');
const startBefore = await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).start, ballId);
const dr = await b.call('ui_drag', { from: { target: `.clip[data-clip="${ballId}"]`, fx: 0.5 }, to: { dx: 120, dy: 0 } });
console.log('     drag →', b.text(dr).split('\n').slice(0, 3).join(' | '));
const startAfter = await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).start, ballId);
check(startAfter > startBefore + 0.3 && /clip .*"Ball": start/.test(b.text(dr)), `ui_drag moves the clip on the timeline (${startBefore} → ${startAfter}s) and says so`);
const uz = await b.call('ui_key', { key: 'z', modifiers: ['meta'], screenshot: false });
console.log('     ⌘Z →', b.text(uz).split('\n').slice(0, 3).join(' | '));
check(/menu item "Undo"/.test(b.text(uz)) && await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).start, ballId) === startBefore, 'ui_key ⌘Z runs the Undo menu item');

// typing into an inspector field
await b.call('ui_click', { target: `.clip[data-clip="${ballId}"]`, screenshot: false });
const pn = await b.call('ui_snapshot', { filter: 'input' });
const ty = await b.call('ui_type', { target: 'clip-name', text: 'Red ball', clear: true, submit: true, screenshot: 'inspector' });
console.log('     type →', b.text(ty).split('\n').slice(0, 3).join(' | '));
check(await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).name, ballId) === 'Red ball' && /name Ball→Red ball/.test(b.text(ty)), 'ui_type renames the clip in the Inspector (reported)');
console.log('     inputs:', b.text(pn).split('\n').filter((l) => /input/.test(l)).slice(0, 4).join(' | '));

// user changes by hand between calls → reported at the start of the next result
await S(() => { const s = window.__ms.store.getState(); s.commit((p) => { p.clips.find((c) => c.name === 'Box').transform.x = -1; }); });
await win.waitForTimeout(600);
const fb = await b.call('get_editor_state');
console.log('     since →', b.text(fb).split('\n').slice(1, 3).join(' | '));
check(/\[Since your last call \(revision \d+ → \d+\), changed by the user \(ManimUI window\):\n(- .*\n)*- clip .*"Box": x 3→-1/.test(b.text(fb)), 'manual edits between calls are reported precisely');
const fb2 = await b.call('get_editor_state');
check(!/Since your last call/.test(b.text(fb2)), '…only once');

// undo tool
const un = await b.call('undo');
check(/Undid 1 step/.test(b.text(un)) && /"Box": x -1→3/.test(b.text(un)), 'undo tool reports what it reverted');
await win.waitForTimeout(600);
check(await S(() => window.__ms.store.getState().project.clips.find((c) => c.name === 'Box').transform.x) === 3, '…and the tab follows');
const re = await b.call('undo', { redo: true });
check(/Redid 1 step/.test(b.text(re)), 'redo works');
await win.waitForTimeout(600);

// files
const proj = path.join(TMP, 'made', 'From MCP.manimui');
const sv = await b.call('save_project', { path: proj });
await win.waitForTimeout(400);
check(!sv.isError && fs.existsSync(proj) && JSON.parse(fs.readFileSync(proj, 'utf8')).clips.length === 2, `save_project writes a new file (${b.text(sv)})`);
check(await S(() => window.__ms.store.getState().filePath) === proj, '…and the tab follows the new file');
const rn = await b.call('manage_project', { action: 'rename', name: 'Renamed by MCP' });
await win.waitForTimeout(400);
const renamed = path.join(TMP, 'made', 'Renamed by MCP.manimui');
check(!rn.isError && fs.existsSync(renamed) && await S(() => window.__ms.store.getState().filePath) === renamed, 'manage_project rename moves the file; the project follows');
check(/Renamed: \S.* → /.test(b.text(rn)) && !b.text(rn).includes(`${renamed} → ${renamed}`), `rename reports where the file came from (${b.text(rn).split('\n').pop()})`);
const du = await b.call('manage_project', { action: 'duplicate' });
check(!du.isError && fs.readdirSync(path.join(TMP, 'made')).length === 2, `duplicate makes a copy (${fs.readdirSync(path.join(TMP, 'made')).join(', ')})`);
const png = path.join(TMP, 'pic.png');
fs.writeFileSync(png, Buffer.from(ssImg.data, 'base64'));
const im = await b.call('import_media', { paths: [png], time: 0.5 });
console.log('     import →', b.text(im).slice(0, 200).replace(/\n/g, ' | '));
await win.waitForTimeout(600);
check(!im.isError && /"added"/.test(b.text(im)) && /media imported: pic.png/.test(b.text(im)) && await S(() => window.__ms.store.getState().project.assets.length) === 1, 'import_media adds the image as a clip (the tab too)');
const ec = await b.call('export_code', { dir: path.join(TMP, 'code') });
check(!ec.isError && fs.existsSync(path.join(TMP, 'code')), 'export_code writes a ManimGL folder');
const copy = fs.readdirSync(path.join(TMP, 'made')).find((f) => f !== 'Renamed by MCP.manimui');
const copyId = (/project_id: (\w+)/.exec(b.text(await b.call('open_project', { path: path.join(TMP, 'made', copy) }))) || [])[1];
const tr = await b.call('manage_project', { project_id: copyId, action: 'trash' });
check(!tr.isError && !fs.existsSync(path.join(TMP, 'made', copy)), 'trash moves a project file to the ManimUI Trash');

b.close();
await app.close();
await new Promise((r) => setTimeout(r, 500));
check(!fs.existsSync(path.join(MCP_DIR, 'endpoint.json')), 'endpoint.json removed when the app quits');

console.log(fails.length ? `\n${fails.length} FAILED:\n - ${fails.join('\n - ')}` : '\nall MCP checks passed');
process.exit(fails.length ? 1 : 0);
