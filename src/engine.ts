// Client for the python render engine
import type { FrameMeta, LibraryData, LibraryItem, Project } from './types';
import type { GlInfo } from './quality';
import { domainEnv } from './env';
// the live preview (FrameFetcher) and reloadLibrary belong to the app window and use its store
import { useStore } from './store';

export function base() {
  return `http://127.0.0.1:${domainEnv().port()}`;
}

export async function fetchHealth(): Promise<{ ok: boolean; gl?: GlInfo }> {
  const r = await fetch(`${base()}/health`);
  return r.json();
}

export async function fetchLibrary(): Promise<LibraryData> {
  const r = await fetch(`${base()}/library`);
  return r.json();
}

export interface SearchHit { id: string; score: number; tier: 'match' | 'related' }
export interface SearchResponse {
  results: SearchHit[];
  semantic: boolean;
  /** semantic model state: idle | loading | downloading | ready | unavailable */
  status: string;
  related: string | null;
}

export async function searchLibrary(q: string, signal?: AbortSignal): Promise<SearchResponse> {
  const r = await fetch(`${base()}/search?q=${encodeURIComponent(q)}`, { signal });
  if (!r.ok) throw new Error(`search failed: ${r.status}`);
  return r.json();
}

export function thumbUrl(item: string, animated = false) {
  return `${base()}/thumb/${item}.${animated ? 'gif' : 'png'}`;
}

export function fileUrl(name: string) {
  return `${base()}/file?path=${encodeURIComponent(name)}`;
}

export async function fetchCode(project: Project): Promise<string> {
  const r = await fetch(`${base()}/code`, { method: 'POST', body: JSON.stringify({ project }) });
  const j = await r.json();
  return j.code;
}

export async function fetchClipSource(clip: any, template = false): Promise<{ code: string; dynamic: boolean }> {
  const r = await fetch(`${base()}/clip-source`, { method: 'POST', body: JSON.stringify({ clip, template }) });
  return r.json();
}

export async function importAsset(path: string): Promise<{ name: string; kind: 'image' | 'svg'; width?: number; height?: number }> {
  const r = await fetch(`${base()}/import-asset`, { method: 'POST', body: JSON.stringify({ path }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}

export async function startExport(body: any): Promise<string> {
  const r = await fetch(`${base()}/export`, { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.job;
}

export async function exportStatus(job: string) {
  const r = await fetch(`${base()}/export/${job}`);
  return r.json();
}

export async function cancelExport(job: string) {
  await fetch(`${base()}/export/${job}/cancel`, { method: 'POST' });
}

export async function exportCode(project: Project, out: string) {
  const r = await fetch(`${base()}/export-code`, { method: 'POST', body: JSON.stringify({ project, out }) });
  return r.json();
}

/** X-Pixel-Bytes gives the length of the RGBA image; the remaining bytes carry the frame metadata. */
export async function fetchFramePixels(request: {
  project: Project; t: number; w: number; h: number; state?: string; seq?: number; thumb?: boolean;
  view?: { x: number; y: number; zoom: number } | null;
}) {
  const response = await fetch(`${base()}/frame`, {
    method: 'POST', body: JSON.stringify({ ...request, meta_in_body: true }),
  });
  if (!response.ok) throw new Error(`engine returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const buffer = await response.arrayBuffer();
  const legacy = response.headers.get('X-Meta');
  // Older engines only return pixels in the body. The renderer can clamp the requested resolution.
  const size = legacy ? buffer.byteLength : Number(response.headers.get('X-Pixel-Bytes'));
  if (!Number.isSafeInteger(size) || size <= 0 || size > buffer.byteLength) throw new Error('Invalid pixel length in frame response');
  const meta: FrameMeta = JSON.parse(legacy ? decodeURIComponent(legacy) : new TextDecoder().decode(new Uint8Array(buffer, size)));
  const pixels = new Uint8ClampedArray(buffer, 0, size);
  return { meta, pixels };
}

/**
 * Latest-wins frame fetcher. Up to MAX_IN_FLIGHT requests run at once so the engine already has
 * the next frame queued while the app reads, draws and re-renders the previous one (one at a time
 * left the engine idle ~15 ms out of every ~40 ms frame). Newer requests replace each other while
 * the pipe is full, and a response older than the frame on screen is dropped, so the preview
 * always converges on the latest state.
 */
const MAX_IN_FLIGHT = 2;

export class FrameFetcher {
  private inFlight = 0;
  private pending: { project: Project; t: number; w: number; h: number; view?: { x: number; y: number; zoom: number } | null } | null = null;
  private seq = 0;
  private shown = 0;
  constructor(private onFrame: (data: Uint8ClampedArray, meta: FrameMeta, project: Project) => void, private onError: (e: any) => void) {}

  request(project: Project, t: number, w: number, h: number, view?: { x: number; y: number; zoom: number } | null) {
    this.pending = { project, t, w, h, view };
    if (this.inFlight < MAX_IN_FLIGHT) this.pump();
  }

  get isBusy() {
    return this.inFlight > 0;
  }

  private async pump() {
    if (!this.pending || this.inFlight >= MAX_IN_FLIGHT) return;
    const job = this.pending;
    this.pending = null;
    this.inFlight++;
    const seq = ++this.seq;
    try {
      const { meta, pixels } = await fetchFramePixels({ ...job, seq, state: useStore.getState().sessionId });
      if (seq > this.shown) {
        this.shown = seq;
        this.onFrame(pixels, meta, job.project);
      }
    } catch (e) {
      if (seq > this.shown) this.onError(e);
    } finally {
      this.inFlight--;
      if (this.pending) this.pump();
    }
  }
}

/** One-off frame render (used by the AI agent). Returns the meta and, if asked, a PNG data URL. */
export async function renderFrame(project: Project, t: number, w: number, h: number, png = true, state?: string): Promise<{ meta: FrameMeta; png?: string }> {
  const { meta, pixels } = await fetchFramePixels({ project, t, w, h, state });
  if (!png) return { meta };
  const url = await domainEnv().encodePng(pixels.buffer.slice(0, pixels.byteLength), meta.w, meta.h);
  return { meta, png: url };
}

// ------------------------------------------------------------------ "My mobjects" (made from projects)
export interface MakeMobjectRequest {
  project: Project;
  name: string;
  desc?: string;
  visibility: 'public' | 'private';
  mode: 'animated' | 'still';
  at?: number;
  thumb_t?: number;
  /** id of an earlier mobject made from this project, to replace */
  replace?: string | null;
  source_path?: string | null;
}

async function postJson(path: string, body: any) {
  const r = await fetch(`${base()}${path}`, { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `engine returned ${r.status}` }));
  if (j.error) throw new Error(j.error);
  return j;
}

/** Turn a whole project into a library mobject. The engine forces it public on the Free plan. */
export async function makeMobject(req: MakeMobjectRequest): Promise<LibraryItem> {
  return (await postJson('/user-mobjects', req)).item;
}

export async function updateMobject(id: string, patch: { name?: string; desc?: string; visibility?: 'public' | 'private' }): Promise<LibraryItem> {
  return (await postJson('/user-mobjects/update', { id, ...patch })).item;
}

export async function deleteMobject(id: string): Promise<boolean> {
  return (await postJson('/user-mobjects/delete', { id })).ok;
}

/** Fetch the library again (after making / changing / deleting one of the user's mobjects). */
export async function reloadLibrary() {
  const lib = await fetchLibrary();
  useStore.setState({ library: lib });
  return lib;
}

/** A small looping GIF (+ PNG poster) of a whole project: the preview of a saved version. */
export async function projectGif(project: Project, posterT?: number): Promise<{ gif: string; png: string }> {
  return postJson('/project-gif', { project, w: 288, h: 162, frames: 18, poster_t: posterT });
}
