// Precise, human-readable list of what differs between two versions of a project: the feedback
// MCP agents get after every call (their own changes, and what others changed in between).
import type { Project } from '../types';

const r3 = (v: any) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
const short = (v: any) => {
  const s = typeof v === 'string' ? v : JSON.stringify(r3(v));
  return s === undefined ? 'none' : s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

/** Human-readable, precise list of what differs between two versions of a project. */
export function describeChanges(a: Project, b: Project, max = 60): string[] {
  if (a === b) return [];
  const out: string[] = [];
  for (const k of ['name', 'duration', 'background', 'fps', 'resolution'] as const) {
    const x = (a.settings as any)[k];
    const y = (b.settings as any)[k];
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push(`scene ${k}: ${short(x)} → ${short(y)}`);
  }
  if (JSON.stringify(a.settings.camera) !== JSON.stringify(b.settings.camera)) out.push(`camera keys: ${a.settings.camera?.length ?? 0} → ${b.settings.camera?.length ?? 0} (changed)`);
  const ga = new Map((a.globals || []).map((g) => [g.name, g]));
  const gb = new Map((b.globals || []).map((g) => [g.name, g]));
  for (const [n, g] of gb) {
    const o = ga.get(n);
    if (!o) out.push(`global added: ${n} = ${short(g.value)}`);
    else if (JSON.stringify(o) !== JSON.stringify(g)) out.push(`global ${n}: ${short(o.value)} → ${short(g.value)}`);
  }
  for (const n of ga.keys()) if (!gb.has(n)) out.push(`global deleted: ${n}`);
  const ta = new Map(a.tracks.map((t) => [t.id, t]));
  const tb = new Map(b.tracks.map((t) => [t.id, t]));
  for (const [id, t] of tb) {
    const o = ta.get(id);
    if (!o) out.push(`track added: "${t.name}" (${id})`);
    else {
      if (o.name !== t.name) out.push(`track renamed: "${o.name}" → "${t.name}"`);
      if (!!o.hidden !== !!t.hidden) out.push(`track "${t.name}" ${t.hidden ? 'hidden' : 'shown'}`);
      if (!!o.locked !== !!t.locked) out.push(`track "${t.name}" ${t.locked ? 'locked' : 'unlocked'}`);
    }
  }
  for (const [id, t] of ta) if (!tb.has(id)) out.push(`track removed: "${t.name}" (${id})`);
  const order = (p: Project) => p.tracks.map((t) => t.id).filter((id) => ta.has(id) && tb.has(id)).join();
  if (order(a) !== order(b)) out.push(`track order (front first): ${b.tracks.map((t) => `"${t.name}"`).join(', ')}`);
  const tname = (p: Project, id: string) => p.tracks.find((t) => t.id === id)?.name ?? id;
  const ca = new Map(a.clips.map((c) => [c.id, c]));
  const cb = new Map(b.clips.map((c) => [c.id, c]));
  for (const [id, c] of cb) {
    const o = ca.get(id);
    if (!o) {
      out.push(`clip added: ${id} "${c.name}" (${c.item}) on "${tname(b, c.track)}", ${r3(c.start)}–${r3(c.start + c.duration)}s`);
      continue;
    }
    const diffs: string[] = [];
    for (const k of new Set([...Object.keys(o), ...Object.keys(c)])) {
      const x = (o as any)[k];
      const y = (c as any)[k];
      if (JSON.stringify(x) === JSON.stringify(y)) continue;
      if (k === 'transform' && x && y) {
        for (const tk of new Set([...Object.keys(x), ...Object.keys(y)])) if (JSON.stringify(x[tk]) !== JSON.stringify(y[tk])) diffs.push(`${tk} ${short(x[tk])}→${short(y[tk])}`);
      } else if (k === 'params' && x && y) {
        for (const pk of new Set([...Object.keys(x), ...Object.keys(y)])) if (JSON.stringify(x[pk]) !== JSON.stringify(y[pk])) diffs.push(`param ${pk} ${short(x[pk])}→${short(y[pk])}`);
      } else if (k === 'track') diffs.push(`track "${tname(a, x)}"→"${tname(b, y)}"`);
      else if (k === 'code') diffs.push('code edited');
      else diffs.push(`${k} ${short(x)}→${short(y)}`);
    }
    if (diffs.length) out.push(`clip ${id} "${c.name}": ${diffs.join(', ')}`);
  }
  for (const [id, c] of ca) if (!cb.has(id)) out.push(`clip deleted: ${id} "${c.name}"`);
  const aa = new Set((a.assets || []).map((x) => x.name));
  for (const x of b.assets || []) if (!aa.has(x.name)) out.push(`media imported: ${x.label} (${x.kind})`);
  if (out.length > max) return [...out.slice(0, max), `… and ${out.length - max} more changes`];
  return out;
}

