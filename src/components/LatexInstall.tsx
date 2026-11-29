// Shown where a "LaTeX is not installed" clip error appears (viewer, inspector): one button that
// installs TinyTeX (src/latex.ts → electron/latex.cjs), with its progress in place of the button.
import { installLatex, useLatex } from '../latex';
import { formatBytes } from '../updates';
import type { LatexStatus } from '../types';

function progressText(s: LatexStatus): { text: string; frac: number | null } {
  if (s.step === 'download') {
    const frac = s.total ? (s.received || 0) / s.total : null;
    return { text: `Downloading LaTeX… ${formatBytes(s.received || 0)}${s.total ? ` of ${formatBytes(s.total)}` : ''}`, frac: frac === null ? null : frac * 0.5 };
  }
  if (s.step === 'extract') return { text: 'Unpacking LaTeX…', frac: 0.5 };
  if (s.step === 'packages') {
    const frac = s.count ? (s.done || 0) / s.count : 0;
    return { text: `Adding math packages… ${s.done || 0} of ${s.count || '…'}`, frac: 0.55 + frac * 0.45 };
  }
  return { text: 'Preparing…', frac: 0 };
}

export default function LatexInstall({ compact = false }: { compact?: boolean }) {
  const status = useLatex((s) => s.status);
  if (!window.studio.latex) return null;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation(); // the error row itself opens the clip

  if (status?.state === 'installing') {
    const { text, frac } = progressText(status);
    return (
      <div className="latex-install busy" onClick={stop} onPointerDown={stop} data-testid="latex-progress">
        <span>{text}</span>
        <div className="latex-bar"><div style={{ width: frac === null ? '30%' : `${Math.round(frac * 100)}%` }} className={frac === null ? 'indeterminate' : ''} /></div>
      </div>
    );
  }
  if (status?.state === 'done') {
    return <div className="latex-install" onClick={stop} onPointerDown={stop}><span>LaTeX is installed — rendering…</span></div>;
  }
  const failed = status?.state === 'error';
  return (
    <div className={`latex-install ${failed ? 'failed' : ''}`} onClick={stop} onPointerDown={stop}>
      <span title={failed ? status?.error || '' : undefined}>
        {failed ? `LaTeX install failed: ${status?.error}` : compact ? 'Formulas need LaTeX.' : 'Formulas need LaTeX — free, about 130 MB, no admin password.'}
      </span>
      <button className="btn primary small" onClick={installLatex} data-testid="latex-install">
        {failed ? 'Try again' : 'Install LaTeX'}
      </button>
    </div>
  );
}
