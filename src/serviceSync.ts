// Window tabs ↔ the project service (src/service, in the main process, used by MCP agents).
//
// When the service has a project file open and a tab shows the same file, the two are linked
// (DocState.svc = { id, rev, base }): the service owns the file and saves it; the tab
// - sends its own edits (the user's, the built-in agent's, ⌘Z) as pushes on top of revision `rev`;
//   the service 3-way merges them with agent edits made meanwhile;
// - receives agent edits as undoable steps, merged with any local edit not pushed yet;
// - follows renames, saves and closing (after close_project the tab saves itself again).
// Nothing here ever changes which tab is on screen, except show_project (explicit).
import { useSessions, useStore, sessionDroppers, type DocState } from './store';
import { activeSid, docHandle, renamedFile, sessionForPath } from './sessions';
import { flushSave } from './autosave';
import { switchToProject, switchToSession } from './actions';
import { merge3 } from './service/merge';
import type { Project } from './types';

type Link = NonNullable<DocState['svc']>;
const api = () => window.studio.svc;
const same = (a: any, b: any) => a === b || JSON.stringify(a) === JSON.stringify(b);

const pushTimers = new Map<string, any>();
const pushing = new Set<string>();
const remoteQueue = new Map<string, any>();
const attempted = new Map<string, string>(); // sid → file we asked the service about
let lastNotice = 0;

/** Every open project: the one on screen and the background ones. */
function allSids() {
  return [useStore.getState().sessionId, ...Object.keys(useSessions.getState().docs)];
}
const sidForLink = (id: string) => allSids().find((sid) => docHandle(sid).get()?.svc?.id === id) || null;

function notice(sid: string, text: string) {
  if (sid !== activeSid() || Date.now() - lastNotice < 60000) return;
  lastNotice = Date.now();
  useStore.getState().toast(text);
}

// ------------------------------------------------------------------ local edits → service
function schedulePush(sid: string) {
  clearTimeout(pushTimers.get(sid));
  pushTimers.set(sid, setTimeout(() => { pushTimers.delete(sid); push(sid); }, 150));
}

async function push(sid: string): Promise<void> {
  if (pushing.has(sid)) return;
  const d = docHandle(sid);
  if (!d.alive()) return;
  const { project, svc } = d.get();
  if (!svc || project === svc.base) return;
  pushing.add(sid);
  try {
    const r = await api()!.push({ id: svc.id, baseRev: svc.rev, project });
    if (!d.alive()) return;
    const now = d.get();
    if (!now.svc || now.svc.id !== svc.id) return;
    if (r.error) {
      if (r.error === 'closed') unlink(sid);
      return;
    }
    // keep the pushed object when nothing was merged in, so "no local changes" stays an identity check
    const base: Project = same(r.project, project) ? project : r.project!;
    let next = now.project;
    if (now.project === project) next = base;
    else next = merge3(project, base, now.project).project; // edited again while the push was out
    d.set({ project: next, svc: { id: svc.id, rev: r.rev!, base } });
    if (base !== project) notice(sid, r.conflicts?.length ? `Merged with an agent's edits · ${r.conflicts.length} conflict${r.conflicts.length > 1 ? 's' : ''} kept your version` : 'Merged with an agent\'s edits');
  } finally {
    pushing.delete(sid);
    const q = remoteQueue.get(sid);
    if (q) { remoteQueue.delete(sid); applyRemote(q); }
    const d2 = docHandle(sid);
    if (d2.alive() && d2.get().svc && d2.get().project !== d2.get().svc!.base) schedulePush(sid);
  }
}

/** Write a linked project now (autosave / ⌘S / quitting): push pending edits, then the service saves. */
export async function flushLinked(sid: string): Promise<boolean> {
  clearTimeout(pushTimers.get(sid));
  pushTimers.delete(sid);
  for (let i = 0; i < 50 && pushing.has(sid); i++) await new Promise((r) => setTimeout(r, 20));
  await push(sid);
  const d = docHandle(sid);
  const svc = d.alive() ? d.get().svc : null;
  if (!svc) return true;
  const r = await api()!.save(svc.id);
  if (r.error) return r.error === 'closed';
  if (d.get().project === d.get().svc?.base) d.set({ dirty: false, ...(r.path && r.path !== d.get().filePath ? { filePath: r.path } : {}) });
  return true;
}

function unlink(sid: string) {
  const d = docHandle(sid);
  if (!d.alive()) return;
  const { svc, project } = d.get();
  if (!svc) return;
  // the tab saves itself again; anything not pushed yet is still to be written
  d.set({ svc: null, dirty: project !== svc.base || d.get().dirty });
}

// ------------------------------------------------------------------ service → tabs
function applyRemote(ev: { id: string; rev: number; project: Project; by: string }) {
  const sid = sidForLink(ev.id);
  if (!sid) return;
  if (pushing.has(sid)) { remoteQueue.set(sid, ev); return; }
  const d = docHandle(sid);
  const cur = d.get();
  const link = cur.svc!;
  if (ev.rev <= link.rev) return;
  const next = cur.project === link.base ? ev.project : merge3(link.base, ev.project, cur.project).project;
  // an agent's change is one undoable step in the tab, like the built-in agent's turns
  d.set({ project: next, svc: { id: ev.id, rev: ev.rev, base: ev.project }, past: [...cur.past, cur.project].slice(-200), future: [] });
  if (next !== ev.project) schedulePush(sid);
  notice(sid, `${ev.by.replace(/^agent /, 'Agent ')} is editing this project · ⌘Z undoes each step`);
}

function linkDoc(sid: string, link: { id: string; rev: number; project: Project; savedProject?: Project | null }) {
  const d = docHandle(sid);
  const cur = d.get();
  let next = link.project;
  if (cur.dirty && !same(cur.project, link.project)) next = merge3(link.savedProject || link.project, link.project, cur.project).project;
  const patch: Partial<DocState> = { svc: { id: link.id, rev: link.rev, base: link.project } as Link };
  if (!same(next, cur.project)) Object.assign(patch, { project: next === link.project ? link.project : next, past: [...cur.past, cur.project].slice(-200), future: [] });
  else patch.project = cur.project === link.project ? cur.project : link.project;
  d.set(patch);
  if (next !== link.project && !same(next, link.project)) schedulePush(sid);
}

/** Link tabs whose file the service has open (checked once per tab and file). */
async function attachAll() {
  for (const sid of allSids()) {
    const doc = docHandle(sid).get();
    if (!doc || doc.svc || !doc.filePath || attempted.get(sid) === doc.filePath) continue;
    attempted.set(sid, doc.filePath);
    const link = await api()!.attach(doc.filePath).catch(() => null);
    if (link && docHandle(sid).alive() && !docHandle(sid).get().svc && docHandle(sid).get().filePath === doc.filePath) linkDoc(sid, link);
  }
}

/** Ask the service again about this tab's file (its autosave found the file owned by the service). */
export function requestAttach(sid: string) {
  attempted.delete(sid);
  attachAll();
}

let lastScreen: string | null | undefined;
function onDocsChanged() {
  for (const sid of allSids()) {
    const doc = docHandle(sid).get();
    if (doc?.svc && doc.project !== doc.svc.base && !pushing.has(sid)) schedulePush(sid);
  }
  attachAll();
  const screen = useStore.getState().filePath;
  if (screen !== lastScreen) { lastScreen = screen; api()!.screen(screen); }
}

let started = false;
export function startServiceSync() {
  if (!api() || started) return;
  started = true;
  useStore.subscribe((s, p) => { if (s.project !== p.project || s.filePath !== p.filePath || s.svc !== p.svc || s.sessionId !== p.sessionId) onDocsChanged(); });
  useSessions.subscribe((s, p) => { if (s.docs !== p.docs) onDocsChanged(); });
  sessionDroppers.push((sid) => { const svc = docHandle(sid).get()?.svc; if (svc) api()!.detach(svc.id); attempted.delete(sid); });

  api()!.onEvent((name, ev) => {
    if (name === 'svc:changed') return applyRemote(ev);
    const sid = sidForLink(ev.id);
    if (!sid) return;
    const d = docHandle(sid);
    if (name === 'svc:view') {
      d.setTime(ev.time);
      d.set({ selection: ev.selection });
    } else if (name === 'svc:saved') {
      if (d.get().svc?.rev === ev.rev && d.get().project === d.get().svc?.base) d.set({ dirty: false });
    } else if (name === 'svc:moved') {
      if (d.get().filePath !== ev.path) {
        renamedFile(ev.from, ev.path, ev.name || d.get().project.settings.name);
        if (d.get().filePath !== ev.path) d.set({ filePath: ev.path });
        attempted.set(sid, ev.path);
      }
    } else if (name === 'svc:closed') unlink(sid);
  });

  api()!.onRequest(async (name, req) => {
    if (name === 'claim') {
      let sid = sessionForPath(req.path);
      if (!sid) {
        // the same file under another spelling (symlinks: /var vs /private/var)
        for (const s of allSids()) {
          const fp = docHandle(s).get()?.filePath;
          if (fp && (await api()!.realpath(fp)) === req.real) { sid = s; break; }
        }
      }
      if (!sid) return null;
      const d = docHandle(sid);
      const { project } = d.get();
      d.set({ svc: { id: req.id, rev: 1, base: project } });
      attempted.set(sid, req.path);
      return { project };
    }
    if (name === 'screen') {
      const st = useStore.getState();
      if (!st.filePath) await flushSave(true);
      const now = useStore.getState();
      return now.filePath ? { path: now.filePath, project: now.project } : null;
    }
    if (name === 'show') {
      const sid = sessionForPath(req.path);
      const ok = sid ? switchToSession(sid) : await switchToProject(req.path, { quiet: true });
      return ok ? { ok: true } : { error: `Could not open ${req.path} in the window.` };
    }
    return null;
  });
  onDocsChanged();
}
