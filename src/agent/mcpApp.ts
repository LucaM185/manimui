// The UI tools of the MCP connection (see mcp.ts): they act on the VISIBLE window, like the user —
// screenshots, the list of controls, real clicks, typing, keys, drags, scrolls — and answer with
// precise feedback on what each action changed on screen. Project editing by project_id lives in
// the project service (src/service), not here.
import { useStore } from '../store';
import type { Project } from '../types';
import type { ToolResult } from './tools';
import { describeChanges } from '../service/describe';

const S = () => useStore.getState();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (text: string, summary = '', images?: ToolResult['images']): ToolResult => ({ ok: true, text, summary, images });
const bad = (text: string): ToolResult => ({ ok: false, text, summary: text });
const r3 = (v: any) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
const short = (v: any) => {
  const s = typeof v === 'string' ? v : JSON.stringify(r3(v));
  return s === undefined ? 'none' : s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

// ------------------------------------------------------------------ feedback between calls
interface Seen { sid: string; project: Project; time: number; selection: string; name: string }
let seen: Seen | null = null;
const toastLog: { kind: string; text: string }[] = [];
let lastToasts = S().toasts;
useStore.subscribe((s) => {
  if (s.toasts === lastToasts) return;
  const known = new Set(lastToasts.map((t) => t.id));
  for (const t of s.toasts) if (!known.has(t.id)) toastLog.push({ kind: t.kind || 'info', text: t.text });
  if (toastLog.length > 50) toastLog.splice(0, toastLog.length - 50);
  lastToasts = s.toasts;
});

function snapshot(): Seen {
  const st = S();
  return { sid: st.sessionId, project: st.project, time: st.time, selection: st.selection.join(','), name: st.project.settings.name };
}

/** What happened in ManimUI since the previous MCP call (the user by hand, the built-in agent, the app). */
export function sinceLastCall(): string {
  const now = snapshot();
  const lines: string[] = [];
  if (seen) {
    if (seen.sid !== now.sid) lines.push(`the project on screen is now “${now.name}” (was “${seen.name}”)`);
    else {
      for (const l of describeChanges(seen.project, now.project, 30)) lines.push(l);
      if (Math.abs(seen.time - now.time) > 1e-3) lines.push(`playhead moved to ${r3(now.time)}s`);
      if (seen.selection !== now.selection) lines.push(`selection: ${now.selection || 'nothing'}`);
    }
  }
  const msgs = drainToasts();
  if (msgs) lines.push(msgs);
  return lines.length ? `[Since your last call, in ManimUI:\n- ${lines.join('\n- ')}]\n\n` : '';
}

export function drainToasts() {
  const t = toastLog.splice(0);
  return t.length ? `app messages: ${t.map((x) => `[${x.kind}] ${x.text}`).join(' | ')}` : '';
}

export function markSeen() { seen = snapshot(); }

// ------------------------------------------------------------------ screenshots
export const AREAS: Record<string, string> = {
  window: '',
  viewer: '.preview-wrap',
  timeline: '.panel.timeline',
  inspector: '.right-col',
  library: '.left-col',
  topbar: '.topbar',
  dialog: '.modal',
};

function rectOf(sel: string) {
  const el = document.querySelector(sel) as HTMLElement | null;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return { x: r.left, y: r.top, width: Math.min(r.width, innerWidth - r.left), height: Math.min(r.height, innerHeight - r.top) };
}

export async function capture(area = 'window', maxWidth = 1400): Promise<{ url?: string; error?: string; label: string }> {
  const api = window.studio.mcp;
  if (!api) return { error: 'screenshots unavailable', label: area };
  const sel = area in AREAS ? AREAS[area] : area;
  const rect = sel ? rectOf(sel) : null;
  if (sel && !rect) return { error: `nothing visible for "${area}"`, label: area };
  const r = await api.capture({ rect: rect || undefined, maxWidth });
  return { url: r.url, error: r.error, label: area };
}

// ------------------------------------------------------------------ the UI: find, describe, act
const INTERACTIVE = 'button, a[href], input, textarea, select, [role=button], [role=tab], [role=radio], [role=checkbox], [role=menuitem], [role=option], [role=slider], [data-testid], [contenteditable=true], [draggable=true]';

const visible = (el: Element) => {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
};

const labelOf = (el: Element) => {
  const h = el as HTMLElement;
  const own = h.getAttribute('aria-label') || h.getAttribute('title') || (h as HTMLInputElement).placeholder || '';
  const text = (h.innerText || '').replace(/\s+/g, ' ').trim();
  return (text && text.length <= 80 ? text : own || text.slice(0, 80)).trim();
};

/** The element a target names: a data-testid, a CSS selector, or visible text / label / title. */
export function findTarget(target: string): HTMLElement | null {
  const t = String(target).trim();
  if (!t) return null;
  const byTestid = Array.from(document.querySelectorAll(`[data-testid="${CSS.escape(t)}"]`)).find(visible);
  if (byTestid) return byTestid as HTMLElement;
  try {
    const css = Array.from(document.querySelectorAll(t)).find(visible);
    if (css) return css as HTMLElement;
  } catch { /* not a selector */ }
  const want = t.toLowerCase();
  const cands = Array.from(document.querySelectorAll(INTERACTIVE + ', label, h3, span, div')).filter(visible) as HTMLElement[];
  const exact = cands.filter((el) => labelOf(el).toLowerCase() === want || (el.getAttribute('title') || '').toLowerCase() === want);
  // the deepest exact match is the thing itself, not a container around it
  const pick = (xs: HTMLElement[]) => xs.find((el) => !xs.some((o) => o !== el && el.contains(o))) || xs[0];
  if (exact.length) return pick(exact);
  const part = cands.filter((el) => el.matches(INTERACTIVE) && labelOf(el).toLowerCase().includes(want));
  return part.length ? pick(part) : null;
}

/** Where to aim at an element: its centre, or a point inside it as fractions (0..1) of its box. */
function pointIn(el: HTMLElement, at?: { fx?: number; fy?: number }) {
  const r = el.getBoundingClientRect();
  const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, innerWidth);
  const y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, innerHeight);
  return { x: x0 + (x1 - x0) * (at?.fx ?? 0.5), y: y0 + (y1 - y0) * (at?.fy ?? 0.5) };
}

const describeEl = (el: Element) => {
  const h = el as HTMLElement;
  const tid = h.dataset.testid ? `[${h.dataset.testid}] ` : '';
  const role = h.getAttribute('role') || h.tagName.toLowerCase();
  const label = labelOf(h);
  const r = h.getBoundingClientRect();
  const val = (h as HTMLInputElement).value !== undefined && /input|textarea|select/i.test(h.tagName) ? ` value=${JSON.stringify(String((h as HTMLInputElement).value).slice(0, 60))}` : '';
  const state = [h.getAttribute('aria-checked') === 'true' || h.classList.contains('on') || h.classList.contains('active') ? 'on' : '', (h as HTMLButtonElement).disabled ? 'disabled' : '', h.getAttribute('aria-selected') === 'true' ? 'selected' : ''].filter(Boolean).join(',');
  return `${tid}${role}${label ? ` "${label}"` : ''}${val}${state ? ` (${state})` : ''} @${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}`;
};

/** Everything a user could click or type into right now, grouped by area. */
export function uiSnapshot(filter?: string) {
  const areas: [string, string][] = [['dialog', '.modal'], ['top bar', '.topbar'], ['library', '.left-col'], ['viewer', '.center'], ['right column', '.right-col'], ['timeline', '.panel.timeline']];
  const used = new Set<Element>();
  const lines: string[] = [`window ${innerWidth}×${innerHeight} (coordinates in px from the top-left)`];
  const modal = document.querySelector('.modal');
  for (const [name, sel] of areas) {
    const root = document.querySelector(sel);
    if (!root || !visible(root)) continue;
    if (modal && name !== 'dialog') continue; // a dialog covers the rest
    let els = Array.from(root.querySelectorAll(INTERACTIVE)).filter((el) => visible(el) && !used.has(el));
    // drop wrappers whose only purpose is a testid around one control we already list
    if (filter) els = els.filter((el) => describeEl(el).toLowerCase().includes(filter.toLowerCase()));
    if (!els.length) continue;
    lines.push(`\n## ${name}`);
    for (const el of els.slice(0, 160)) { used.add(el); lines.push(describeEl(el)); }
    if (els.length > 160) lines.push(`… ${els.length - 160} more (pass filter to narrow)`);
  }
  const focus = document.activeElement && document.activeElement !== document.body ? describeEl(document.activeElement) : 'nothing';
  lines.push(`\nkeyboard focus: ${focus}`);
  const menu = document.querySelector('.ctx-menu, [role=menu]');
  if (menu) lines.push(`open menu: ${Array.from(menu.querySelectorAll('[role=menuitem], button')).map((x) => labelOf(x)).filter(Boolean).join(' · ')}`);
  return lines.join('\n');
}

type Point = { target?: string; x?: number; y?: number; fx?: number; fy?: number };
function resolvePoint(p: Point, what: string): { x: number; y: number; el?: HTMLElement } | string {
  if (p.target) {
    const el = findTarget(p.target);
    if (!el) return `No visible element matches ${what} "${p.target}". Call ui_snapshot to see what is on screen.`;
    return { ...pointIn(el, p), el };
  }
  if (typeof p.x === 'number' && typeof p.y === 'number') return { x: p.x, y: p.y };
  return `Give ${what} as target (testid, CSS selector or visible text) or x and y.`;
}

/** Run input, wait for the app to settle, then report precisely what happened (+ a screenshot). */
async function act(events: any[], label: string, opts: { screenshot?: boolean | string; settle?: number } = {}): Promise<ToolResult> {
  const before = snapshot();
  const modalBefore = document.querySelector('.modal')?.getAttribute('data-testid') || (document.querySelector('.modal') ? 'dialog' : null);
  const r = await window.studio.mcp!.input(events);
  if (r?.error) return bad(r.error);
  await sleep(opts.settle ?? 450);
  const after = snapshot();
  const lines: string[] = [label, onScreen()];
  if (r?.notes?.length) lines.push(...r.notes);
  if (before.sid !== after.sid) lines.push(`project on screen is now “${after.name}”`);
  else {
    const ch = describeChanges(before.project, after.project);
    lines.push(ch.length ? `project changes:\n- ${ch.join('\n- ')}` : 'no project changes');
    if (Math.abs(before.time - after.time) > 1e-3) lines.push(`playhead → ${r3(after.time)}s`);
    if (before.selection !== after.selection) lines.push(`selection: ${after.selection || 'nothing'}`);
  }
  const modal = document.querySelector('.modal');
  const modalNow = modal?.getAttribute('data-testid') || (modal ? 'dialog' : null);
  if (modalNow !== modalBefore) lines.push(modalNow ? `dialog open: ${modalNow} (${labelOf(modal!.querySelector('h3') || modal!).slice(0, 60)})` : 'dialog closed');
  const menu = document.querySelector('.ctx-menu, [role=menu]');
  if (menu) lines.push(`menu open: ${Array.from(menu.querySelectorAll('[role=menuitem], button')).map((x) => labelOf(x)).filter(Boolean).join(' · ')}`);
  const focus = document.activeElement && document.activeElement !== document.body ? describeEl(document.activeElement) : null;
  if (focus) lines.push(`focus: ${focus}`);
  const msgs = drainToasts();
  if (msgs) lines.push(msgs);
  markSeen();
  const images: ToolResult['images'] = [];
  if (opts.screenshot !== false) {
    const shot = await capture(typeof opts.screenshot === 'string' ? opts.screenshot : 'window', 1280);
    if (shot.url) images.push({ t: -1, url: shot.url });
    else lines.push(`(screenshot failed: ${shot.error})`);
  }
  return ok(lines.join('\n'), label, images);
}

// ------------------------------------------------------------------ implementations
/** "on screen: “name” (project_id …)" — UI tools act on whatever the window shows. */
export function onScreen() {
  const st = useStore.getState();
  const svc = (st as any).svc as { id: string; rev: number } | null;
  return `on screen: “${st.project.settings.name}”${svc ? ` (project_id ${svc.id}, revision ${svc.rev})` : st.filePath ? ` (${st.filePath}; not open by project_id)` : ' (unsaved)'}`;
}

export async function runAppTool(name: string, args: any): Promise<ToolResult | null> {
  switch (name) {
    case 'screenshot': {
      const r = await capture(args.area || 'window', args.max_width || 1400);
      return r.url ? ok(`Screenshot of ${r.label}. ${onScreen()}`, 'Screenshot', [{ t: -1, url: r.url }]) : bad(`Screenshot failed: ${r.error}`);
    }
    case 'ui_snapshot': return ok(`${onScreen()}\n${uiSnapshot(args.filter)}`, 'UI snapshot');
    case 'ui_click': {
      const p = resolvePoint(args, 'the click target');
      if (typeof p === 'string') return bad(p);
      const what = p.el ? describeEl(p.el) : `${Math.round(p.x)},${Math.round(p.y)}`;
      return act([{ type: 'click', x: p.x, y: p.y, button: args.button || 'left', count: args.count || 1, modifiers: args.modifiers }], `${args.button === 'right' ? 'Right-clicked' : (args.count || 1) > 1 ? 'Double-clicked' : 'Clicked'} ${what}`, { screenshot: args.screenshot });
    }
    case 'ui_type': {
      let what = 'the focused field';
      if (args.target) {
        const p = resolvePoint({ target: args.target }, 'the field');
        if (typeof p === 'string') return bad(p);
        what = p.el ? describeEl(p.el) : what;
        await window.studio.mcp!.input([{ type: 'click', x: p.x, y: p.y }]);
        await sleep(120);
      }
      const f = document.activeElement as HTMLElement | null;
      if (args.clear && f) {
        if (f instanceof HTMLInputElement || f instanceof HTMLTextAreaElement) f.select();
        else document.execCommand('selectAll');
      }
      const events: any[] = [{ type: 'text', text: String(args.text ?? '') }];
      if (args.submit) events.push({ type: 'key', key: 'Enter' });
      return act(events, `Typed ${JSON.stringify(String(args.text ?? '').slice(0, 80))} into ${what}${args.submit ? ' + Enter' : ''}`, { screenshot: args.screenshot });
    }
    case 'ui_key': {
      const n = Math.max(1, Math.min(50, args.repeat || 1));
      const events = Array.from({ length: n }, () => ({ type: 'key', key: String(args.key), modifiers: args.modifiers, wait: 40 }));
      return act(events, `Pressed ${[...(args.modifiers || []), args.key].join('+')}${n > 1 ? ` ×${n}` : ''}`, { screenshot: args.screenshot });
    }
    case 'ui_drag': {
      const a = resolvePoint(args.from || {}, '`from`');
      if (typeof a === 'string') return bad(a);
      let b: { x: number; y: number; el?: HTMLElement } | string;
      if (args.to && (typeof args.to.dx === 'number' || typeof args.to.dy === 'number')) b = { x: a.x + (args.to.dx || 0), y: a.y + (args.to.dy || 0) };
      else b = resolvePoint(args.to || {}, '`to`');
      if (typeof b === 'string') return bad(b);
      const steps = Math.max(2, Math.min(60, args.steps || 12));
      const mods = args.modifiers;
      const events: any[] = [{ type: 'move', x: a.x, y: a.y, modifiers: mods }, { type: 'down', x: a.x, y: a.y, modifiers: mods, wait: 60 }];
      for (let i = 1; i <= steps; i++) events.push({ type: 'move', pressed: true, x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps, modifiers: mods, wait: 20 });
      events.push({ type: 'up', x: b.x, y: b.y, modifiers: mods });
      return act(events, `Dragged from ${a.el ? describeEl(a.el) : `${Math.round(a.x)},${Math.round(a.y)}`} to ${Math.round(b.x)},${Math.round(b.y)}`, { screenshot: args.screenshot });
    }
    case 'ui_scroll': {
      const p = resolvePoint(args.target || typeof args.x === 'number' ? args : { x: innerWidth / 2, y: innerHeight / 2 }, 'the scroll target');
      if (typeof p === 'string') return bad(p);
      return act([{ type: 'move', x: p.x, y: p.y }, { type: 'wheel', x: p.x, y: p.y, dx: args.dx || 0, dy: args.dy || 0, modifiers: args.modifiers }], `Scrolled ${args.dx || 0},${args.dy || 0} at ${Math.round(p.x)},${Math.round(p.y)}`, { screenshot: args.screenshot, settle: 300 });
    }
  }
  return null;
}

