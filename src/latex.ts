// "Install LaTeX": the engine's "LaTeX is not installed" clip error gets an Install button
// (components/LatexInstall.tsx); the main process downloads TinyTeX (electron/latex.cjs) and the
// engine uses it from the next formula on. When it's done, the preview and failed thumbnails render again.
import { create } from 'zustand';
import { useStore } from './store';
import { retryFailedThumbs } from './clipThumbs';
import { retryFailedParts } from './parts';
import type { LatexStatus } from './types';

/** engine/studio_runtime.py raises this when latex / dvisvgm can't be found */
export const isLatexMissing = (msg?: string | null) => !!msg && msg.includes('LaTeX is not installed');

/** epoch bumps when an install finishes: the preview re-requests its frame */
export const useLatex = create<{ status: LatexStatus | null; epoch: number }>(() => ({ status: null, epoch: 0 }));

let started = false;

function apply(s: LatexStatus) {
  const prev = useLatex.getState().status;
  useLatex.setState({ status: s });
  if (s.state === 'done' && prev?.state === 'installing') {
    retryFailedThumbs();
    retryFailedParts();
    useLatex.setState({ epoch: useLatex.getState().epoch + 1 });
    useStore.getState().toast('LaTeX is installed — formulas render now');
  }
}

export function initLatex() {
  const api = window.studio.latex;
  if (!api || started) return;
  started = true;
  api.onState(apply);
  api.get().then(apply).catch(() => {});
}

export function installLatex() {
  const api = window.studio.latex;
  if (!api) return;
  api.install().then(apply).catch(() => {});
}
