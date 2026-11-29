// The project service: ManimUI projects edited by MCP agents, independently of the app window.
//
// Runs in the Electron main process (bundled from these sources, see vite.config.ts) and reuses the
// app's project domain code (agent tools, ops, globals, parts, the engine client) through its own
// DomainEnv — no store, no tab, no renderer involved. Every project has a stable project_id (one
// per file, remembered across restarts in <mcp dir>/projects.json) and is edited in transactions:
//
// - changes to one project are serialized by a per-project lock and run on a private working copy;
//   the result is committed atomically as a new revision (readers and exports always see a whole
//   revision, never a half-applied tool call); different projects run in parallel;
// - `if_revision` gives optimistic concurrency; without it, each result tells the caller what the
//   others (agents, the user) changed since its previous call;
// - a window tab showing the same file is linked: the service owns the file (it saves it), the
//   tab sends its edits as pushes that are 3-way merged with concurrent agent edits, and receives
//   agent edits as undoable steps;
// - undo / redo, saving, versions, export (from a snapshot) and file operations per project.
import type { Project, LibraryData } from '../types';
import type { DocHandle } from '../sessions';
import type { DocState } from '../store';
import { commitPatch } from '../store';
import { setDomainEnv } from '../env';
import { newProject, normalizeProject, uid } from '../ops';
import { compactProject, runTool, type ToolResult } from '../agent/tools';
import { buildSystemPrompt } from '../agent/prompt';
import { exportCode, exportStatus, importAsset, startExport } from '../engine';
import { describeChanges } from './describe';
import { merge3 } from './merge';
import { ALL_TOOLS, READ_TOOLS, UI_TOOL_NAMES } from './toolDefs';

// ------------------------------------------------------------------ host (main process) interface
export interface ServiceHost {
  /** folder for projects.json */
  stateDir: string;
  enginePort(): Promise<number>;
  encodePng(rgba: ArrayBuffer, w: number, h: number): Promise<string>;
  readJson(file: string): any;
  writeJson(file: string, data: any): void;
  exists(file: string): boolean;
  realpath(file: string): string;
  readProject(file: string): any;
  /** autosave-style write (keeps the history id; a file in the projects folder follows the project name): the final path */
  writeProject(file: string, data: Project): { path?: string; error?: string };
  /** write to exactly this new path (Save As) */
  writeProjectAs(file: string, data: Project): { path?: string; error?: string };
  newProjectPath(name: string): string | null;
  commitVersion(file: string, message?: string): Promise<any>;
  rename(file: string, name: string): Promise<{ path?: string; error?: string }>;
  duplicate(file: string): Promise<{ path?: string; error?: string }>;
  trash(file: string): Promise<{ ok?: boolean; error?: string }>;
  recentFiles(): { path: string; name: string; opened: number }[];
  window: {
    /** a window tab has this file open: its current content (the tab links to the service) */
    claim(file: string, id: string, real: string): Promise<{ project: Project } | null>;
    /** the project on screen, given a file first if it has none */
    screenProject(): Promise<{ path: string; project: Project } | null>;
    screenPath(): string | null;
    notify(event: string, payload: any): void;
    show(id: string, file: string): Promise<{ ok?: boolean; error?: string }>;
    /** UI tools run in the window */
    uiTool(name: string, args: any): Promise<ToolResult>;
  };
}

export interface Client { id: string; name: string }

interface Rev { rev: number; project: Project; by: string; at: number; notes?: string[] }

interface Entry {
  id: string;
  path: string;
  project: Project;
  rev: number;
  history: Rev[];
  past: Project[];
  future: Project[];
  time: number;
  selection: string[];
  lock: Promise<void>;
  busy: string | null;
  closed: string | null;
  savedRev: number;
  saveTimer: any;
  linked: boolean;
  seen: Map<string, number>;
  reopened?: boolean;
}

class ToolError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const HISTORY = 200;
const UNDO = 100;
const LOCK_WAIT_MS = 180000;
const SAVE_DELAY = 300;
const WINDOW = 'the user (ManimUI window)';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: any, b: any) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isAbs = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
const fileName = (p: string) => p.split(/[\\/]/).pop() || p;
const clientLabel = (c: Client) => `agent ${c.name || 'mcp'}#${c.id.slice(0, 4)}`;

export function createProjectService(host: ServiceHost) {
  let library: LibraryData | null = null;
  let libraryAt = 0;
  let port: number | null = null;
  setDomainEnv({ library: () => library, port: () => port, encodePng: host.encodePng });

  const entries = new Map<string, Entry>();
  const clients = new Map<string, Client & { bound: string | null }>();
  const indexFile = `${host.stateDir}/projects.json`;
  let index: Record<string, { path: string; name: string; closed?: string | null; updated: number; rev?: number }> = {};
  try { index = host.readJson(indexFile)?.projects || {}; } catch { index = {}; }
  const saveIndex = () => { try { host.writeJson(indexFile, { projects: index }); } catch { /* best effort */ } };
  // the revision on disk is remembered too: after a restart the project continues from it, so an
  // if_revision taken before the restart still matches exactly when nothing changed
  const remember = (e: Entry) => { index[e.id] = { path: e.path, name: e.project.settings.name, closed: e.closed, updated: Date.now(), rev: e.savedRev }; saveIndex(); };
  const real = (p: string) => { try { return host.realpath(p); } catch { return p; } };
  /** same file (also through symlinks: /var vs /private/var on macOS) */
  const sameFile = (a: string, b: string) => a === b || real(a) === real(b);
  const idForPath = (p: string) => Object.entries(index).find(([, v]) => sameFile(v.path, p))?.[0] || null;

  async function ready() {
    port = await host.enginePort();
    if (!library || Date.now() - libraryAt > 60000) {
      for (let i = 0; i < 300; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/library`);
          if (r.ok) { library = await r.json(); libraryAt = Date.now(); break; }
        } catch { /* engine starting */ }
        if (library) break;
        await sleep(200);
        port = await host.enginePort();
      }
      if (!library) throw new ToolError('engine_unavailable', 'The ManimUI render engine is not available yet. Try again in a moment.');
    }
  }

  // ------------------------------------------------------------------ entries
  function makeEntry(id: string, path: string, project: Project, by: string, rev = 1): Entry {
    const e: Entry = {
      id, path, project, rev, history: [{ rev, project, by, at: Date.now() }], past: [], future: [],
      time: 0, selection: [], lock: Promise.resolve(), busy: null, closed: null, savedRev: rev, saveTimer: null, linked: false, seen: new Map(),
    };
    entries.set(id, e);
    remember(e);
    return e;
  }

  const isScreen = (e: Entry) => { const s = host.window.screenPath(); return !!s && sameFile(s, e.path); };
  const openEntryForPath = (p: string) => [...entries.values()].find((e) => !e.closed && sameFile(e.path, p)) || null;

  async function openPath(file: string, by: string): Promise<{ e: Entry; created: boolean }> {
    if (!isAbs(file)) throw new ToolError('bad_path', '`path` must be an absolute path to a .manimui file.');
    if (!host.exists(file)) throw new ToolError('not_found', `No project file at ${file}.`);
    const open = openEntryForPath(file);
    if (open) return { e: open, created: false };
    const id = idForPath(file) || `p${uid()}${uid()}`.slice(0, 13);
    // a window tab may have newer, unsaved content: it hands it over and links to the service
    const claimed = await host.window.claim(file, id, real(file)).catch(() => null);
    let data: Project;
    try {
      data = normalizeProject(claimed ? claimed.project : host.readProject(file));
    } catch (err: any) {
      throw new ToolError('bad_file', `Could not read ${file}: ${err?.message || err}`);
    }
    const race = openEntryForPath(file); // someone opened it while we waited for the window
    if (race) return { e: race, created: false };
    // reopening the same file continues its revision numbers (a tab's unsaved content is a new one)
    const known = index[id];
    const e = makeEntry(id, file, data, by, known && !known.closed && known.rev ? known.rev : 1);
    e.linked = !!claimed;
    if (claimed) { e.savedRev = 0; }
    if (claimed) scheduleSave(e);
    return { e, created: true };
  }

  /** The entry a call targets: explicit project_id, else this client's bound project. */
  async function target(client: Client & { bound: string | null }, args: any): Promise<Entry> {
    const id = args.project_id ? String(args.project_id) : client.bound;
    if (!id) {
      const open = [...entries.values()].filter((e) => !e.closed);
      throw new ToolError('no_project', `No project_id given and this connection has not created or opened a project yet. Use new_project or open_project (path, or screen: true for the project on screen) first, or pass project_id.${open.length ? ` Open projects: ${open.map((e) => `${e.id} "${e.project.settings.name}"`).join(', ')}.` : ''}`);
    }
    let e = entries.get(id);
    if (e && e.closed) throw new ToolError('project_closed', `Project ${id} ("${e.project.settings.name}") was closed (${e.closed}). Reopen it with open_project({path: ${JSON.stringify(e.path)}}).`);
    if (!e) {
      const known = index[id];
      if (!known) throw new ToolError('unknown_project', `Unknown project_id "${id}". list_projects shows the open projects.`);
      if (known.closed) throw new ToolError('project_closed', `Project ${id} ("${known.name}") was closed (${known.closed}). Reopen it with open_project({path: ${JSON.stringify(known.path)}}).`);
      if (!host.exists(known.path)) throw new ToolError('not_found', `Project ${id} was at ${known.path}, which no longer exists.`);
      // ManimUI restarted since: the id still names its file
      const r = await openPath(known.path, 'reopened from disk');
      e = r.e;
      e.reopened = true;
    }
    if (client.bound !== e.id) client.bound = e.id;
    return e;
  }

  // ------------------------------------------------------------------ locking + revisions
  async function withLock<T>(e: Entry, what: string, fn: () => Promise<T>): Promise<T> {
    const prev = e.lock;
    let release!: () => void;
    e.lock = new Promise<void>((r) => { release = r; });
    try {
      const waited = await Promise.race([prev.then(() => true), sleep(LOCK_WAIT_MS).then(() => false)]);
      if (!waited) throw new ToolError('busy', `Project ${e.id} is busy with "${e.busy}" for more than ${LOCK_WAIT_MS / 1000}s. Try again later.`);
      if (e.closed) throw new ToolError('project_closed', `Project ${e.id} was closed (${e.closed}) while this call waited.`);
      e.busy = what;
      return await fn();
    } finally {
      e.busy = null;
      release();
    }
  }

  function commitRev(e: Entry, project: Project, by: string, opts: { undo?: 'push' | 'none'; notes?: string[]; notifyWindow?: boolean } = {}) {
    if (opts.undo !== 'none') {
      e.past = [...e.past, e.project].slice(-UNDO);
      e.future = [];
    }
    e.project = project;
    e.rev += 1;
    e.history.push({ rev: e.rev, project, by, at: Date.now(), notes: opts.notes });
    if (e.history.length > HISTORY) e.history.splice(0, e.history.length - HISTORY);
    if (opts.notifyWindow !== false) host.window.notify('svc:changed', { id: e.id, path: e.path, rev: e.rev, project, by });
    scheduleSave(e);
  }

  /** What others changed (and merge notes) since this client last heard from the project. */
  function sinceLast(e: Entry, client: Client): string {
    const seen = e.seen.get(client.id);
    e.seen.set(client.id, e.rev);
    if (seen === undefined || seen >= e.rev) return '';
    const me = clientLabel(client);
    const revs = e.history.filter((h) => h.rev > seen);
    const others = [...new Set(revs.map((h) => h.by).filter((b) => b !== me))];
    const notes = revs.flatMap((h) => h.notes || []);
    if (!others.length && !notes.length) return '';
    const from = e.history.find((h) => h.rev === seen);
    const lines = from ? describeChanges(from.project, e.project, 40) : ['(many changes — call get_editor_state)'];
    return `[Since your last call (revision ${seen} → ${e.rev}), changed by ${others.join(', ') || 'you'}:\n- ${[...lines, ...notes.map((n) => `conflict: ${n}`)].join('\n- ')}]\n`;
  }

  const header = (e: Entry, rev = e.rev, name = e.project.settings.name) => {
    const note = e.reopened ? ' (reopened from its file after a restart)' : '';
    e.reopened = false;
    return `project_id: ${e.id} · revision: ${rev} · “${name}” · ${e.path}${note}\n`;
  };

  /** A private working copy for one transaction, behind the DocHandle the agent tools expect. */
  function txHandle(e: Entry, readOnly: boolean) {
    const state: any = { project: e.project, past: [], future: [], time: e.time, selection: [...e.selection], editorView: null, filePath: e.path, dirty: false };
    const h: DocHandle = {
      sid: e.id,
      active: () => false,
      alive: () => !e.closed,
      get: () => state as DocState,
      set: (patch) => {
        if (readOnly && 'project' in patch && patch.project !== state.project) throw new Error('this tool only reads the project');
        Object.assign(state, patch);
      },
      commit: (fn, opts) => {
        if (readOnly) throw new Error('this tool only reads the project');
        Object.assign(state, commitPatch(state, fn, opts));
      },
      setTime: (t) => { state.time = Math.min(Math.max(0, t), state.project.settings.duration); },
    };
    return { h, state };
  }

  function scheduleSave(e: Entry) {
    clearTimeout(e.saveTimer);
    e.saveTimer = setTimeout(() => saveNow(e), SAVE_DELAY);
  }

  /** Write the current revision (synchronous file write; safe to call while quitting). */
  function saveNow(e: Entry): { error?: string } {
    clearTimeout(e.saveTimer);
    e.saveTimer = null;
    if (e.savedRev === e.rev) return {};
    const rev = e.rev;
    const r = host.writeProject(e.path, e.project);
    if (r.error || !r.path) return { error: r.error || 'could not save' };
    if (r.path !== e.path) {
      const from = e.path;
      e.path = r.path;
      host.window.notify('svc:moved', { id: e.id, from, path: e.path });
    }
    e.savedRev = rev;
    remember(e);
    host.window.notify('svc:saved', { id: e.id, rev, path: e.path });
    return {};
  }

  // ------------------------------------------------------------------ the tools
  function guide() {
    return `# ManimUI over MCP
You are connected to ManimUI from outside the app. The guide below was written for ManimUI's built-in agent; read it with these rules:

## Projects, ids, revisions
- Work on projects by project_id. new_project creates one (with a file), open_project opens a file (or \`screen: true\` = the project on screen). The same file always gets the same project_id, also after ManimUI restarts. list_projects shows what is open.
- Every project tool takes project_id. Omitted = the project THIS connection last created / opened / used — never the project on screen, so another agent or the user switching tabs can't redirect your edits. Pass project_id explicitly when you handle several projects.
- Edits never change what the window shows; show_project puts a project on screen. Several projects can be edited and rendered at the same time.
- Each result starts with "project_id: … · revision: N". Each tool call that changes a project is one atomic revision and one undo step (undo tool, or ⌘Z in a window tab).
- Changes to one project are applied one at a time. Pass if_revision: N to change only if nobody changed the project since revision N — otherwise you get "ERROR revision_conflict" and nothing changes. Without it, the result starts with "[Since your last call …]" listing what others (other agents, the user in the window) changed meanwhile.
- If the user edits the same project in a window tab while you work, both sets of changes are merged (per clip / track / global / field); when both changed the same field, the user's value wins and you are told ("conflict: …").
- close_project closes a project; later calls with its id fail with "ERROR project_closed" until it is opened again.
- Projects save themselves; save_project also records a version. export_video / export_code use a snapshot of the current revision.
- get_editor_state gives the full project (it replaces the <editor_state> the guide below mentions); render_preview returns images — look at them.

## The window (UI tools)
- screenshot, ui_snapshot, ui_click / ui_type / ui_key / ui_drag / ui_scroll act on the VISIBLE window, whatever project it shows. Prefer the project tools for building scenes; use the UI to check or show things, or for what the project tools don't cover. Avoid UI paths that open a native file dialog (Open…, Save As…, Import Media…, the Export dialog's button).

${buildSystemPrompt(library!)}`;
  }

  function stateText(e: Entry, opts: { clips?: unknown; code?: unknown } = {}) {
    const s = e;
    const proj: any = compactProject(e.project);
    // big projects: only some clips in full (by id or name), and/or the code left out
    const want = Array.isArray(opts.clips) && opts.clips.length ? new Set(opts.clips.map(String)) : null;
    const noCode = opts.code === false;
    if (want || noCode) {
      for (const t of proj.tracks_front_to_back) {
        if (want) t.clips = t.clips.filter((c: any) => want.has(c.id) || want.has(c.name));
        if (noCode) for (const c of t.clips) if (typeof c.code === 'string') { c.code_lines = c.code.split('\n').length; delete c.code; }
      }
      if (want) proj.tracks_front_to_back = proj.tracks_front_to_back.filter((t: any) => t.clips.length);
    }
    return [
      `file: ${e.path} · ${e.savedRev === e.rev ? 'saved' : 'saving…'} · ${isScreen(e) ? 'on screen in the window' : e.linked ? 'open in a window tab (not on screen)' : 'not open in the window'}`,
      `playhead: ${Math.round(s.time * 1000) / 1000}s · selected: ${s.selection.length ? s.selection.join(', ') : 'nothing'}`,
      ...(want ? [`showing ${[...want].join(', ')} only (${e.project.clips.length} clips in all)`] : []),
      ...(noCode ? ['custom code left out (code_lines = its length); pass clips: [ids] to read it'] : []),
      `project: ${JSON.stringify(proj)}`,
    ].join('\n');
  }

  /** the state, without the custom code when the whole of it would flood the caller */
  const briefState = (e: Entry) => { const full = stateText(e); return full.length > 20000 ? stateText(e, { code: false }) : full; };

  async function listProjects() {
    const screen = host.window.screenPath();
    const open = [...entries.values()].filter((e) => !e.closed).map((e) => ({
      project_id: e.id, name: e.project.settings.name, path: e.path, revision: e.rev, clips: e.project.clips.length,
      on_screen: isScreen(e), in_window_tab: e.linked, busy: e.busy || undefined,
    }));
    const known = Object.entries(index).filter(([id, v]) => !entries.has(id) && !v.closed && host.exists(v.path)).map(([id, v]) => ({ project_id: id, name: v.name, path: v.path, note: 'opens on first use' }));
    const recent = host.recentFiles().slice(0, 20);
    return { text: JSON.stringify({ open, known_ids: known, screen: screen || null, recent_files: recent }, null, 1) };
  }

  /** Run one call. Errors come back as ok:false results with a stable "ERROR <code>:" prefix. */
  async function call(clientIn: Client, name: string, args: any): Promise<ToolResult> {
    const client = clients.get(clientIn.id) || { ...clientIn, bound: null };
    client.name = clientIn.name || client.name;
    clients.set(client.id, client);
    args = args && typeof args === 'object' ? args : {};
    try {
      if (UI_TOOL_NAMES.has(name)) {
        if (name === 'show_project') {
          const e = await target(client, args);
          saveNow(e);
          const r = await host.window.show(e.id, e.path);
          if (r.error) throw new ToolError('window', r.error);
          return { ok: true, text: `${header(e)}On screen now.`, summary: 'Shown' };
        }
        return await host.window.uiTool(name, args);
      }
      await ready();
      switch (name) {
        case 'get_guide': return { ok: true, text: guide(), summary: 'Guide' };
        case 'get_item': return await runTool(txHandle(scratch(), true).h, name, JSON.stringify(args));
        case 'list_projects': return { ok: true, ...(await listProjects()), summary: 'Projects' };
        case 'new_project': return await newProjectTool(client, args);
        case 'open_project': return await openProjectTool(client, args);
        case 'close_project': return await closeProjectTool(client, args);
      }
      if (!ALL_TOOLS.some((t) => t.name === name)) throw new ToolError('unknown_tool', `Unknown tool "${name}".`);
      const e = await target(client, args);
      const { project_id: _p, if_revision: ifRev, ...rest } = args;
      if (READ_TOOLS.has(name)) return await readTool(e, client, name, rest);
      return await withLock(e, name, async () => {
        const since = sinceLast(e, client);
        if (ifRev !== undefined && ifRev !== null && Number(ifRev) !== e.rev) {
          throw new ToolError('revision_conflict', `Project ${e.id} is at revision ${e.rev}, not ${ifRev}: nothing was changed. ${since || 'Call get_editor_state and try again.'}`);
        }
        const r = await writeTool(e, client, name, rest);
        e.seen.set(client.id, e.rev);
        return { ...r, text: header(e) + since + r.text };
      });
    } catch (err: any) {
      const code = err instanceof ToolError ? err.code : 'failed';
      return { ok: false, text: `ERROR ${code}: ${err?.message || err}`, summary: `${name}: ${code}` };
    }
  }

  let scratchEntry: Entry | null = null;
  const scratch = () => (scratchEntry ||= { ...makeEntryLike(newProject()) });
  function makeEntryLike(project: Project): Entry {
    return { id: 'scratch', path: '', project, rev: 0, history: [], past: [], future: [], time: 0, selection: [], lock: Promise.resolve(), busy: null, closed: null, savedRev: 0, saveTimer: null, linked: false, seen: new Map() };
  }

  async function readTool(e: Entry, client: Client, name: string, args: any): Promise<ToolResult> {
    const snap = e.project;
    const rev = e.rev;
    const since = sinceLast(e, client);
    const head = header(e, rev, snap.settings.name) + since;
    if (name === 'get_editor_state') return { ok: true, text: head + stateText(e, args), summary: 'State' };
    if (name === 'export_video') return exportVideo(e, snap, rev, head, args);
    if (name === 'export_code') {
      const dir = String(args.dir || '');
      if (!isAbs(dir)) throw new ToolError('bad_path', '`dir` must be an absolute folder.');
      const folder = `${dir.replace(/[\\/]+$/, '')}/${(snap.settings.name || 'scene').replace(/[^\w-]+/g, '_')}`;
      const r = await exportCode(snap, folder);
      if (r.error) throw new ToolError('export_failed', String(r.error));
      return { ok: true, text: `${head}Wrote revision ${rev} to ${folder}: ${JSON.stringify(r)}`, summary: 'Code exported' };
    }
    // render_preview / get_scene_code: the agent tool on a read-only snapshot
    const { h } = txHandle({ ...e, project: snap }, true);
    const r = await runTool(h, name, JSON.stringify(args));
    return { ...r, text: head + r.text };
  }

  async function exportVideo(e: Entry, snap: Project, rev: number, head: string, args: any): Promise<ToolResult> {
    const out = String(args.path || '');
    if (!isAbs(out)) throw new ToolError('bad_path', '`path` must be an absolute file path.');
    const ext = out.split('.').pop()?.toLowerCase() || '';
    const format = ['mp4', 'mov', 'gif'].includes(args.format) ? args.format : ['mp4', 'mov', 'gif'].includes(ext) ? ext : 'mp4';
    const [w0, h0] = snap.settings.resolution || [1920, 1080];
    const resolution: [number, number] = [Math.round(args.width || w0), Math.round(args.height || h0)];
    const fps = Math.round(args.fps || snap.settings.fps || 30);
    // the request body is the snapshot: serialized now, edits made while it renders don't reach it
    const job = await startExport({ project: snap, out, format, resolution, fps });
    for (;;) {
      await sleep(500);
      const st = await exportStatus(job);
      if (st.status === 'running') continue;
      if (st.status === 'done') return { ok: true, text: `${head}Exported revision ${rev}: ${JSON.stringify({ file: st.file || out, seconds: st.elapsed, format, resolution, fps })}`, summary: 'Exported' };
      throw new ToolError('export_failed', `Export ${st.status}: ${String(st.log || '').split('\n').filter(Boolean).slice(-8).join('\n')}`);
    }
  }

  async function writeTool(e: Entry, client: Client, name: string, args: any): Promise<ToolResult> {
    const by = clientLabel(client);
    if (name === 'undo') {
      const n = Math.max(1, Math.min(50, Math.round(args.steps || 1)));
      const before = e.project;
      let done = 0;
      for (; done < n; done++) {
        if (args.redo ? !e.future.length : !e.past.length) break;
        if (args.redo) {
          const next = e.future[0];
          e.past = [...e.past, e.project].slice(-UNDO);
          e.future = e.future.slice(1);
          commitRev(e, next, `${by} (redo)`, { undo: 'none' });
        } else {
          const prev = e.past[e.past.length - 1];
          e.future = [e.project, ...e.future];
          e.past = e.past.slice(0, -1);
          commitRev(e, prev, `${by} (undo)`, { undo: 'none' });
        }
      }
      const ch = describeChanges(before, e.project);
      return { ok: true, text: `${args.redo ? 'Redid' : 'Undid'} ${done} step${done === 1 ? '' : 's'}${done < n ? ' (no more history)' : ''}.${ch.length ? `\nchanges:\n- ${ch.join('\n- ')}` : ''}`, summary: 'Undo' };
    }
    if (name === 'save_project') return saveTool(e, args);
    if (name === 'manage_project') return manageTool(e, client, args);
    const { h, state } = txHandle(e, false);
    const before = e.project;
    let r: ToolResult;
    if (name === 'import_media') r = await importMedia(h, args);
    else r = await runTool(h, name, JSON.stringify(args));
    if (e.closed) throw new ToolError('project_closed', `Project ${e.id} was closed during the call; its result was discarded.`);
    e.time = state.time;
    e.selection = state.selection;
    if (name === 'set_playhead') host.window.notify('svc:view', { id: e.id, time: e.time, selection: e.selection });
    const after: Project = state.project;
    let changes: string[] = [];
    if (after !== before && !same(after, before)) {
      changes = describeChanges(before, after);
      commitRev(e, after, by);
    }
    return { ...r, text: `${r.text}\n\nchanges${changes.length ? ` (revision ${e.rev}, one undo step)` : ''}:\n${changes.length ? `- ${changes.join('\n- ')}` : '- none'}` };
  }

  async function importMedia(h: DocHandle, args: any): Promise<ToolResult> {
    const paths: string[] = (Array.isArray(args.paths) ? args.paths : []).map(String);
    if (!paths.length) throw new ToolError('bad_args', 'Pass `paths`.');
    const bad = paths.filter((p) => !isAbs(p));
    if (bad.length) throw new ToolError('bad_path', `Paths must be absolute: ${bad.join(', ')}`);
    const clips: any[] = [];
    const errors: string[] = [];
    for (const p of paths) {
      try {
        const res = await importAsset(p);
        const label = fileName(p);
        h.commit((pr) => {
          if (!pr.assets.find((a) => a.name === res.name)) pr.assets.push({ id: uid('a'), name: res.name, label, kind: res.kind, width: res.width ?? null, height: res.height ?? null } as any);
        }, { transient: true });
        clips.push({ item: res.kind === 'svg' ? 'svg' : 'image', name: label.replace(/\.[^.]+$/, ''), params: { path: res.name }, ...(typeof args.time === 'number' ? { start: args.time } : {}), ...(typeof args.x === 'number' ? { x: args.x } : {}), ...(typeof args.y === 'number' ? { y: args.y } : {}) });
      } catch (err: any) {
        errors.push(`${fileName(p)}: ${err?.message || err}`);
      }
    }
    if (!clips.length) return { ok: false, text: `Nothing imported. ${errors.join('; ')}`, summary: 'Import failed' };
    const r = await runTool(h, 'add_clips', JSON.stringify({ clips }));
    return { ...r, text: `${r.text}${errors.length ? `\nnot imported: ${errors.join('; ')}` : ''}` };
  }

  async function saveTool(e: Entry, args: any): Promise<ToolResult> {
    if (args.path) {
      let p = String(args.path);
      if (!isAbs(p)) throw new ToolError('bad_path', '`path` must be absolute.');
      if (!p.endsWith('.manimui')) p += '.manimui';
      if (host.exists(p) && !sameFile(p, e.path)) throw new ToolError('file_exists', `${p} already exists. Choose another path (or open_project it).`);
      if (openEntryForPath(p) && openEntryForPath(p) !== e) throw new ToolError('file_open', `${p} is open as another project.`);
      const r = host.writeProjectAs(p, e.project);
      if (r.error || !r.path) throw new ToolError('save_failed', r.error || 'could not save');
      const from = e.path;
      e.path = r.path;
      e.savedRev = e.rev;
      remember(e);
      host.window.notify('svc:moved', { id: e.id, from, path: e.path });
    } else {
      const r = saveNow(e);
      if (r.error) throw new ToolError('save_failed', r.error);
    }
    const v = await host.commitVersion(e.path, args.message ? String(args.message) : undefined).catch(() => null);
    return { ok: true, text: `Saved revision ${e.rev} to ${e.path}${v && v.version ? ` (version ${v.version}${v.unchanged ? ', no changes since the last version' : ''})` : ''}.`, summary: 'Saved' };
  }

  async function manageTool(e: Entry, client: Client, args: any): Promise<ToolResult> {
    const r0 = saveNow(e);
    if (r0.error) throw new ToolError('save_failed', r0.error);
    if (args.action === 'rename') {
      const name = String(args.name || '').trim();
      if (!name) throw new ToolError('bad_args', 'Pass `name`.');
      // the old path first: the rename notifies the window, which may already move e.path
      const from = e.path;
      const r = await host.rename(from, name);
      if (r.error || !r.path) throw new ToolError('rename_failed', r.error || 'rename failed');
      e.path = r.path;
      commitRev(e, { ...e.project, settings: { ...e.project.settings, name } }, clientLabel(client));
      e.savedRev = e.rev; // the rename wrote the new name into the file
      clearTimeout(e.saveTimer);
      remember(e);
      host.window.notify('svc:moved', { id: e.id, from, path: e.path, name });
      return { ok: true, text: `Renamed: ${from} → ${e.path}.`, summary: 'Renamed' };
    }
    if (args.action === 'duplicate') {
      const r = await host.duplicate(e.path);
      if (r.error) throw new ToolError('duplicate_failed', r.error);
      return { ok: true, text: `Copy written to ${r.path}. open_project({path}) to edit it.`, summary: 'Duplicated' };
    }
    if (args.action === 'trash') {
      const r = await host.trash(e.path);
      if (r.error) throw new ToolError('trash_failed', r.error);
      close(e, `moved to the Trash by ${clientLabel(client)}`);
      return { ok: true, text: `Moved ${fileName(e.path)} to ManimUI's Trash (restorable from Projects → Trash for 30 days). Project ${e.id} is closed.`, summary: 'Trashed' };
    }
    throw new ToolError('bad_args', 'action must be rename, duplicate or trash.');
  }

  function close(e: Entry, reason: string) {
    clearTimeout(e.saveTimer);
    e.closed = reason;
    remember(e);
    entries.delete(e.id);
    host.window.notify('svc:closed', { id: e.id, path: e.path, reason });
  }

  async function newProjectTool(client: Client & { bound: string | null }, args: any): Promise<ToolResult> {
    const name = String(args.name || 'Untitled').trim().slice(0, 120) || 'Untitled';
    let p: string | null;
    if (args.path) {
      p = String(args.path);
      if (!isAbs(p)) throw new ToolError('bad_path', '`path` must be absolute.');
      if (!p.endsWith('.manimui')) p += '.manimui';
      if (host.exists(p)) throw new ToolError('file_exists', `${p} already exists: open_project it instead.`);
    } else p = host.newProjectPath(name);
    if (!p) throw new ToolError('no_projects_folder', 'Pass `path`: there is no projects folder to create the file in.');
    const project = normalizeProject(newProject());
    project.settings.name = name;
    const w = host.writeProjectAs(p, project);
    if (w.error || !w.path) throw new ToolError('save_failed', w.error || 'could not create the file');
    const e = makeEntry(`p${uid()}${uid()}`.slice(0, 13), w.path, project, clientLabel(client));
    client.bound = e.id;
    e.seen.set(client.id, e.rev);
    return { ok: true, text: `${header(e)}Created. Pass project_id "${e.id}" to edit it (show_project puts it on screen).`, summary: 'New project' };
  }

  async function openProjectTool(client: Client & { bound: string | null }, args: any): Promise<ToolResult> {
    // Older MCP clients expose creation through open_project({new: true}).
    if (args.new === true) {
      if (args.screen || args.path) throw new ToolError('bad_args', 'Use `new` alone with an optional `name`.');
      return newProjectTool(client, { name: args.name });
    }
    let file = args.path ? String(args.path) : '';
    if (args.screen) {
      const s = await host.window.screenProject();
      if (!s) throw new ToolError('window', 'No project on screen (the window is closed or still starting).');
      file = s.path;
    }
    if (!file) throw new ToolError('bad_args', 'Pass `path` or `screen: true`.');
    const { e, created } = await openPath(file, clientLabel(client));
    client.bound = e.id;
    const since = created ? '' : sinceLast(e, client);
    e.seen.set(client.id, e.rev);
    return { ok: true, text: `${header(e)}${since}${created ? 'Opened' : 'Already open'}${e.linked ? ' (a window tab shows it: its edits and yours are merged)' : ''}.\n${briefState(e)}`, summary: 'Opened' };
  }

  async function closeProjectTool(client: Client & { bound: string | null }, args: any): Promise<ToolResult> {
    if (!args.project_id) throw new ToolError('bad_args', 'Pass project_id.');
    const e = await target(client, args);
    return withLock(e, 'close_project', async () => {
      const r = saveNow(e);
      if (r.error) throw new ToolError('save_failed', `Not closed: ${r.error}`);
      close(e, `closed by ${clientLabel(client)}`);
      // clients bound to it keep the binding: their next call says clearly that it was closed
      return { ok: true, text: `Closed ${e.id} (saved to ${e.path}).`, summary: 'Closed' };
    });
  }

  // ------------------------------------------------------------------ the window's side
  /** A tab opened this file: link it if the service has it open. */
  function attach(file: string) {
    const e = openEntryForPath(file);
    if (!e) return null;
    e.linked = true;
    return { id: e.id, rev: e.rev, savedRev: e.savedRev, project: e.project, path: e.path, savedProject: e.history.find((h) => h.rev === e.savedRev)?.project || null };
  }

  /** The tab's edits, made on top of revision baseRev: merged with what happened since. */
  async function push(id: string, baseRev: number, project: Project): Promise<{ rev?: number; project?: Project; conflicts?: string[]; error?: string }> {
    const e = entries.get(id);
    if (!e || e.closed) return { error: 'closed' };
    return withLock(e, 'window edit', async () => {
      let next = project;
      let conflicts: string[] = [];
      if (baseRev !== e.rev) {
        const base = e.history.find((h) => h.rev === baseRev);
        const m = base ? merge3(base.project, e.project, project) : { project, conflicts: ['the window was too far behind: its version replaced the project'] };
        next = m.project;
        conflicts = m.conflicts;
      }
      if (!same(next, e.project)) commitRev(e, next, WINDOW, { notifyWindow: false, notes: conflicts.length ? conflicts.map((c) => `the user also changed ${c} — the user's value was kept`) : undefined });
      return { rev: e.rev, project: e.project, conflicts };
    }).catch((err: any) => ({ error: String(err?.message || err) }));
  }

  function detach(id: string) {
    const e = entries.get(id);
    if (e) e.linked = false;
  }

  function saveFromWindow(id: string) {
    const e = entries.get(id);
    if (!e) return { error: 'closed' };
    const r = saveNow(e);
    return r.error ? r : { path: e.path, rev: e.rev };
  }

  /** Another part of the app renamed / trashed a file the service has open. */
  function fileMoved(from: string, to: string | null) {
    const e = openEntryForPath(from);
    if (!e) return;
    if (to) { e.path = to; remember(e); } else close(e, 'its file was moved to the Trash');
  }

  function flushAll() { for (const e of entries.values()) if (!e.closed) saveNow(e); }

  return {
    tools: () => ALL_TOOLS,
    call,
    attach,
    push,
    detach,
    saveFromWindow,
    fileMoved,
    flushAll,
    isOpenPath: (p: string) => !!openEntryForPath(p),
  };
}

export type ProjectService = ReturnType<typeof createProjectService>;
