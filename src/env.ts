// What the project domain code (ops, tools, parts, the engine client) needs from its host. The app
// window provides it from its store (main.tsx); the project service in the Electron main process
// (src/service) provides its own, so the same code edits projects without any tab or window.
import type { LibraryData } from './types';
import type { DocHandle } from './sessions';

export interface DomainEnv {
  /** the library (items, animations) — null while the engine starts */
  library(): LibraryData | null;
  /** render engine port */
  port(): number | null;
  /** RGBA pixels → PNG data URL */
  encodePng(rgba: ArrayBuffer, w: number, h: number): Promise<string>;
  /** render errors the live preview currently shows for this document, if it is on screen */
  liveErrors?(d: DocHandle): Record<string, string> | null;
  /** the document's playhead was moved by a tool: stop playback if it is playing on screen */
  stopPlayback?(d: DocHandle): void;
}

let env: DomainEnv | null = null;

export function setDomainEnv(e: DomainEnv) { env = e; }

export function domainEnv(): DomainEnv {
  if (!env) throw new Error('domain environment not set');
  return env;
}

/** The library, or an error when the engine hasn't delivered it yet. */
export function lib(): LibraryData {
  const l = domainEnv().library();
  if (!l) throw new Error('The ManimUI engine is still starting. Try again in a moment.');
  return l;
}
