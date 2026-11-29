#!/usr/bin/env node
// ManimUI MCP server for Claude Code (and any other MCP client), over stdio.
//
// Claude Code starts this script; it speaks MCP (JSON-RPC, one message per line) on stdin/stdout
// and forwards every tool call to the running ManimUI app, which listens on 127.0.0.1 with a
// random port and a bearer token written to <MANIMUI_MCP_DIR>/endpoint.json (owner-only file).
// The tools edit the project open on screen in ManimUI, live.
//
// It needs no Node install: the registered command is ManimUI's own binary run with
// ELECTRON_RUN_AS_NODE=1 (Settings → Claude Code writes that config). No dependencies on purpose.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');

const VERSION = '1';
const DIR = process.env.MANIMUI_MCP_DIR || defaultDir();
const ENDPOINT = path.join(DIR, 'endpoint.json');
const TOOLS_CACHE = path.join(DIR, 'tools.json');
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LAUNCH_WAIT_MS = 90000;
// this connection: "the project this connection uses" (project_id omitted) and authorship of changes
const CLIENT_ID = crypto.randomBytes(8).toString('hex');
let clientName = '';

const INSTRUCTIONS = `ManimUI is a visual editor for ManimGL math animations running on the user's computer. These tools edit ManimUI projects by project_id, independently of what the window shows, and can also drive the visible window.
- Call get_guide once before your first edit (projects, ids and revisions, clips, tracks, globals, animations, custom ManimGL code, the library catalogue, the UI tools).
- new_project / open_project (a path, or screen: true for the project on screen) return a project_id. Pass project_id to every project tool — omitted means the project THIS connection last created/opened/used, never the project on screen. Several projects can be edited in parallel; show_project puts one on screen.
- Each change is an atomic revision (results start with "project_id: … · revision: N") and one undo step; pass if_revision for optimistic locking. "[Since your last call …]" lists what others changed meanwhile.
- Follow the reference layout. Use a named clip for each unit the user would move together (matrix with indices, arrow with tip); give movable formulas and annotations separate clips. Read get_editor_state before revising a scene the user may have adjusted.
- After changing a scene, inspect render_preview at the relevant stages. Check per-clip errors returned by edits as well as tool-level errors before claiming visual verification.
- UI tools (screenshot, ui_snapshot, ui_click / ui_type / ui_key / ui_drag / ui_scroll) act on the visible window. If ManimUI is closed, the first tool call opens it.`;

function defaultDir() {
  const home = os.homedir();
  const base = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  return path.join(base, 'ManimUI', 'mcp');
}

const log = (...a) => process.stderr.write(`[manimui-mcp] ${a.join(' ')}\n`);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** The running app's endpoint, or null. */
function endpoint() {
  const e = readJson(ENDPOINT);
  return e && e.port && e.token && alive(e.pid) ? e : null;
}

function request(ep, method, route, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port: ep.port, method, path: route,
      headers: {
        authorization: `Bearer ${ep.token}`, 'content-type': 'application/json', 'x-manimui-client': CLIENT_ID,
        ...(clientName ? { 'x-manimui-client-name': clientName } : {}), ...(data ? { 'content-length': data.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* fall through */ }
        if (res.statusCode === 503) return reject(Object.assign(new Error((j && j.error) || 'ManimUI is starting'), { starting: true }));
        if (res.statusCode !== 200 || !j) return reject(new Error((j && j.error) || `ManimUI answered HTTP ${res.statusCode}`));
        resolve(j);
      });
    });
    req.on('error', (e) => reject(Object.assign(e, { down: true })));
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('ManimUI did not answer in time')));
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start ManimUI the way it was last started (recorded by the app in endpoint.json → launch). */
let launching = null;
function launch() {
  if (launching) return launching;
  const last = readJson(path.join(DIR, 'launch.json')) || readJson(ENDPOINT);
  const how = last && last.launch;
  if (!how || !how.command) return Promise.resolve(false);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child = spawn(how.command, how.args || [], { detached: true, stdio: 'ignore', env, cwd: how.cwd || os.homedir() });
    child.on('error', (e) => log('launch failed:', e.message));
    child.unref();
  } catch (e) {
    log('launch failed:', e.message);
    return Promise.resolve(false);
  }
  log('starting ManimUI…');
  launching = Promise.resolve(true);
  setTimeout(() => { launching = null; }, LAUNCH_WAIT_MS);
  return launching;
}

/** Call the app, starting it (once) when it is closed and waiting while it boots. */
async function callApp(method, route, body, { start = true, timeoutMs = 0 } = {}) {
  const deadline = Date.now() + LAUNCH_WAIT_MS;
  let launched = false;
  for (;;) {
    const ep = endpoint();
    if (ep) {
      try {
        return await request(ep, method, route, body, timeoutMs);
      } catch (e) {
        if (!(e.starting || e.down) || Date.now() > deadline) throw e;
      }
    } else if (!start) {
      throw new Error('ManimUI is not running.');
    } else if (!launched) {
      launched = true;
      if (!(await launch())) throw new Error('ManimUI is not running. Open the ManimUI app, then try again.');
    } else if (Date.now() > deadline) {
      throw new Error('ManimUI did not start in time. Open it, then try again.');
    }
    await sleep(400);
  }
}

// ------------------------------------------------------------------ tools list
let sentTools = null;
const toolsKey = (t) => JSON.stringify((t || []).map((x) => x.name));

async function listTools() {
  try {
    const r = await callApp('GET', '/tools', undefined, { start: false, timeoutMs: 5000 });
    if (Array.isArray(r.tools) && r.tools.length) return r.tools;
  } catch (e) { /* closed: use the list the app saved last time */ }
  const cached = readJson(TOOLS_CACHE);
  if (cached && Array.isArray(cached.tools) && cached.tools.length) return cached.tools;
  // never ran with MCP yet: one tool that opens it (the list is refreshed once the app answers)
  return [{
    name: 'get_editor_state',
    description: 'Open ManimUI (if needed) and return the current project, playhead and selection.',
    inputSchema: { type: 'object', properties: {} },
  }];
}

/** After a call reached the app, tell the client if the tool list it has is stale. */
async function refreshToolsAfterCall() {
  try {
    const r = await callApp('GET', '/tools', undefined, { start: false, timeoutMs: 5000 });
    if (Array.isArray(r.tools) && sentTools !== null && toolsKey(r.tools) !== sentTools) {
      sentTools = toolsKey(r.tools);
      write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  } catch (e) { /* ignore */ }
}

function toContent(r) {
  const content = [{ type: 'text', text: String(r.text ?? '') }];
  for (const im of r.images || []) {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(im.url || '');
    if (!m) continue;
    if (typeof im.t === 'number' && im.t >= 0) content.push({ type: 'text', text: `Preview at t=${Math.round(im.t * 100) / 100}s:` });
    content.push({ type: 'image', data: m[2], mimeType: m[1] });
  }
  return { content, isError: !r.ok };
}

// ------------------------------------------------------------------ JSON-RPC over stdio
function write(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  if (!method) return; // a response to something we never send
  try {
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        clientName = String((params && params.clientInfo && params.clientInfo.name) || '').replace(/[^\w.-]+/g, '-').slice(0, 40);
        reply(id, {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'manimui', title: 'ManimUI', version: VERSION },
          instructions: INSTRUCTIONS,
        });
        return;
      }
      case 'ping': return reply(id, {});
      case 'tools/list': {
        const tools = await listTools();
        sentTools = toolsKey(tools);
        return reply(id, { tools });
      }
      case 'tools/call': {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        let r;
        try {
          r = await callApp('POST', '/call', { name, args });
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: e.message }], isError: true });
        }
        reply(id, toContent(r));
        refreshToolsAfterCall();
        return;
      }
      case 'resources/list': return reply(id, { resources: [] });
      case 'prompts/list': return reply(id, { prompts: [] });
      default:
        if (method.startsWith('notifications/')) return;
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (isRequest) fail(id, -32603, e.message || String(e));
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { fail(null, -32700, 'Parse error'); continue; }
    if (Array.isArray(msg)) msg.forEach(handle);
    else handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
