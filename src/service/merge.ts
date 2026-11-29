// Three-way merge of two versions of a project that both started from `base`: used when the app
// window and the project service (MCP agents) changed the same project at the same time.
// Lists of objects with an `id` (clips, tracks, globals, assets, camera keys) are merged per
// object, objects field by field, so independent edits (the user moves a clip, an agent adds
// another one) both survive. When both sides changed the same field differently, `theirs` wins
// and the path is reported as a conflict.
import type { Project } from '../types';

export interface MergeResult { project: Project; conflicts: string[] }

const eq = (a: any, b: any) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isObj = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
const keyed = (v: any) => Array.isArray(v) && v.every((x) => isObj(x) && typeof x.id === 'string');
const MISSING = undefined;

function label(path: string, v: any) {
  const name = v && (v.name || v.label);
  return name ? `${path} ("${name}")` : path;
}

function mergeValue(b: any, o: any, t: any, path: string, out: string[]): any {
  if (eq(o, t)) return o;
  if (eq(b, o)) return t;
  if (eq(b, t)) return o;
  // both sides changed it, differently
  if (isObj(o) && isObj(t)) {
    const bb = isObj(b) ? b : {};
    const r: any = {};
    for (const k of new Set([...Object.keys(o), ...Object.keys(t)])) {
      const v = mergeValue(bb[k], o[k], t[k], `${path}.${k}`, out);
      if (v !== MISSING) r[k] = v;
    }
    return r;
  }
  if (keyed(o) && keyed(t) && (b === MISSING || keyed(b))) return mergeList(b || [], o, t, path, out);
  out.push(path);
  return t;
}

function mergeList(b: any[], o: any[], t: any[], path: string, out: string[]) {
  const bm = new Map(b.map((x) => [x.id, x]));
  const om = new Map(o.map((x) => [x.id, x]));
  const tm = new Map(t.map((x) => [x.id, x]));
  const merged = new Map<string, any>();
  for (const id of new Set([...bm.keys(), ...om.keys(), ...tm.keys()])) {
    const bv = bm.get(id), ov = om.get(id), tv = tm.get(id);
    const where = `${path}[${id}]`;
    if (ov === MISSING && tv === MISSING) continue; // deleted on both sides (or never shared)
    if (bv === MISSING) { merged.set(id, tv ?? ov); continue; } // added on one side
    if (ov === MISSING) { // deleted by ours
      if (eq(bv, tv)) continue;
      out.push(`${label(where, tv)} deleted on one side, changed on the other — kept`);
      merged.set(id, tv);
      continue;
    }
    if (tv === MISSING) { // deleted by theirs
      if (!eq(bv, ov)) out.push(`${label(where, ov)} changed on one side, deleted on the other — deleted`);
      continue;
    }
    merged.set(id, mergeValue(bv, ov, tv, label(where, tv), out));
  }
  // order: whichever side reordered the shared items (theirs if both did), new items where they were added
  const order = (xs: any[]) => xs.map((x) => x.id).filter((id) => bm.has(id));
  const baseOrder = order(b).join();
  const lead = order(t).join() !== baseOrder ? t : o;
  const other = lead === t ? o : t;
  const ids: string[] = lead.map((x) => x.id);
  other.forEach((x, i) => {
    if (ids.includes(x.id)) return;
    const prev = i > 0 ? other[i - 1].id : null;
    const at = prev ? ids.indexOf(prev) + 1 : 0;
    ids.splice(at > 0 ? at : 0, 0, x.id);
  });
  return ids.filter((id) => merged.has(id)).map((id) => merged.get(id));
}

/** merge3(base, ours, theirs): `theirs` wins conflicting fields. */
export function merge3(base: Project, ours: Project, theirs: Project): MergeResult {
  const conflicts: string[] = [];
  const project = mergeValue(base, ours, theirs, 'project', conflicts) as Project;
  return { project, conflicts };
}
