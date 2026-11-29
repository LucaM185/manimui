// "Install LaTeX": with no TeX on the machine (MANIMUI_NO_SYSTEM_TEX hides MacTeX & co.), an
// Equation clip shows the Install LaTeX button in the viewer and the inspector; one click downloads
// TinyTeX for real (~130 MB) into a temp folder, and then the same clip renders, without a restart,
// in the preview and in an mp4 export.
//   npm run test:latex                       (MS_TINYTEX_DIR=<folder> reuses / keeps an install)
//   MS_APP=<packaged binary> node tests/latex_install.mjs   (Linux / Windows CI: packaging/*/test.sh)
import { _electron as electron } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = process.env.MS_APP;
const OUT = process.env.MS_OUT ? path.join(process.env.MS_OUT, 'latex') : path.join(ROOT, 'tests', 'out', 'latex');
fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-latex-'));
// MS_TINYTEX_DIR=default (CI): TinyTeX's real per-user folder, what users get
const DEFAULT_DIR = process.env.MS_TINYTEX_DIR === 'default';
const TEXDIR = DEFAULT_DIR ? null : process.env.MS_TINYTEX_DIR || path.join(TMP, 'TinyTeX');
const fails = [];
const check = (c, m) => { console.log(c ? '   ✓' : '   ✗', m); if (!c) fails.push(m); };
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE' && k !== 'DEBUG'));
Object.assign(env, {
  MANIMUI_NO_AUTOSAVE: '1', ...(APP ? {} : { MANIMUI_HIDDEN: '1' }), MANIMUI_DATA: path.join(TMP, 'data'), MANIMUI_STARTUP_PROJECTS: '0',
  MANIMUI_PROJECTS_DIR: path.join(TMP, 'P'), MANIMUI_RECENTS: path.join(TMP, 'r.json'), MANIMUI_SETTINGS: path.join(TMP, 'settings.json'),
  MANIMUI_NO_SYSTEM_TEX: '1', ...(TEXDIR ? { MANIMUI_TINYTEX_DIR: TEXDIR } : {}),
});
const app = APP
  ? await electron.launch({ executablePath: APP, args: process.env.MS_NO_SANDBOX ? ['--no-sandbox'] : [], env, timeout: 180000 })
  : await electron.launch({ args: [ROOT], env, cwd: ROOT });
// the installer's own log lines (electron/latex.cjs prints "[latex] …"): the real cause when CI fails
app.process().stderr?.on('data', (d) => String(d).split('\n').filter((l) => l.includes('[latex]')).forEach((l) => console.log(`   [app] ${l.trim().slice(0, 600)}`)));
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
await win.setViewportSize({ width: 1512, height: 945 });
await win.waitForSelector('.lib-card', { timeout: 90000 });
const S = (fn, ...a) => win.evaluate(fn, ...a);
// screenshots are diagnostics: a slow one (Xvfb in CI) must not fail the run
const shoot = (name) => win.screenshot({ path: path.join(OUT, name), timeout: 15000 }).catch((e) => console.log(`   (screenshot ${name} skipped: ${e.message.split('\n')[0]})`));
// (a CI retry finds the TinyTeX of the first attempt in the default folder)
const fresh = DEFAULT_DIR ? (await S(() => window.studio.latex.get())).state !== 'done' : !fs.existsSync(TEXDIR);

const tid = await S(() => window.__ms.actions.addItem('tex', { time: 0 }));
await S(() => window.__ms.store.getState().setTime(1.5));
await win.waitForFunction((id) => { const m = window.__ms.store.getState().meta; return m && (m.errors?.[id] || m.clips?.[id]); }, tid, { timeout: 120000 });
const err = await S((id) => window.__ms.store.getState().meta?.errors?.[id] || '', tid);
if (!fresh) {
  console.log(`   (reusing ${TEXDIR})`);
} else {
  check(/LaTeX is not installed/.test(err), `without TeX the Equation says so: "${err.slice(0, 120)}"`);
  check(await win.locator('[data-testid="stage-latex"] [data-testid="latex-install"]').isVisible(), 'the viewer shows an Install LaTeX button');
  check(await win.locator('.stage-error').count() === 0, 'no raw red error row for it');
  await S((id) => window.__ms.store.getState().select([id]), tid);
  await win.waitForTimeout(400);
  check(await win.locator('.ins-latex [data-testid="latex-install"]').isVisible(), 'the inspector shows the same button');
  await shoot('1_missing.png');

  // every state the main process sends (polling can miss a step: CI downloads 60 MB in < 1 s)
  await S(() => { window.__latexSteps = []; window.studio.latex.onState((s) => s.step && window.__latexSteps.push(s.step)); });
  await win.locator('[data-testid="stage-latex"] [data-testid="latex-install"]').click();
  await win.waitForSelector('[data-testid="latex-progress"]', { timeout: 15000 });
  check(true, 'clicking it shows progress');
  let shot = false;
  let steps = new Set();
  for (let i = 0; i < 1200; i++) {
    const s = await S(() => window.studio.latex.get());
    if (s.step) steps.add(s.step);
    if (!shot && s.step === 'download' && s.received > 20e6) {
      await shoot('2_downloading.png');
      shot = true;
    }
    if (s.state !== 'installing') break;
    await win.waitForTimeout(500);
  }
  const st = await S(() => window.studio.latex.get());
  check(st.state === 'done', `install finished in ${st.dir}: ${st.state}${st.error ? ' — ' + st.error : ''} (${el()})`);
  for (const x of await S(() => window.__latexSteps)) steps.add(x);
  check(['download', 'extract', 'packages'].every((x) => steps.has(x)), `went through download → extract → packages (${[...steps].join(', ')})`);
  const toast = await win.locator('[data-testid="toast"]', { hasText: 'LaTeX is installed' }).count();
  check(toast > 0, 'a toast says LaTeX is installed');
}

// the same clip renders now, without a restart or any edit
await win.waitForFunction((id) => !!window.__ms.store.getState().meta?.clips?.[id] && !window.__ms.store.getState().meta?.errors?.[id], tid, { timeout: 60000 }).catch(() => {});
const meta = await S(() => window.__ms.store.getState().meta);
check(!!meta.clips?.[tid] && !meta.errors?.[tid], `the Equation renders in the preview (${meta.errors?.[tid] || 'no error'})`);
check(await win.locator('[data-testid="stage-latex"]').count() === 0, 'the Install row is gone');
await win.waitForTimeout(1500);
check(await win.locator('.ins-latex').count() === 0, 'the inspector shows no LaTeX notice');
const px = await S(() => {
  const c = document.querySelector('canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let lit = 0; for (let i = 0; i < d.length; i += 16) if (d[i] + d[i + 1] + d[i + 2] > 300) lit++; return lit;
});
check(px > 50, `formula visible in the preview canvas (${px} bright samples)`);
await shoot('3_rendered.png');

// an mp4 export (a separate manimgl process) finds the same TinyTeX
const port = await S(() => window.__ms.store.getState().port);
const post = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
const project = await S(() => { const p = structuredClone(window.__ms.store.getState().project); p.settings.duration = 2; return p; });
const outFile = path.join(TMP, 'export.mp4');
const job = await post('/export', { project, out: outFile, format: 'mp4', resolution: [640, 360], fps: 15 });
let es = {};
for (let i = 0; i < 300 && job.job; i++) {
  es = await fetch(`http://127.0.0.1:${port}/export/${job.job}`).then((r) => r.json());
  if (es.status !== 'running') break;
  await win.waitForTimeout(1000);
}
const size = fs.existsSync(outFile) ? fs.statSync(outFile).size : 0;
check(es.status === 'done' && size > 2000, `mp4 export with the Equation (${es.status}, ${size} bytes)${es.status !== 'done' ? '\n' + String(es.log || '').slice(-1200) : ''}`);

check(errors.length === 0, `no page errors (${errors.join(' | ')})`);
await app.close();
// the install runs the bundled Python: it must not write .pyc files into the signed Mac bundle
const bundle = APP && process.platform === 'darwin' ? APP.replace(/\/Contents\/MacOS\/[^/]+$/, '') : null;
if (bundle && bundle.endsWith('.app')) {
  const v = (await import('child_process')).spawnSync('codesign', ['--verify', '--deep', '--strict', bundle], { encoding: 'utf8' });
  check(v.status === 0, `app signature still valid after the install${v.status ? ': ' + v.stderr.slice(0, 300) : ''}`);
}
if (!process.env.MS_TINYTEX_DIR) fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : `\nall good (${el()})`);
process.exit(fails.length ? 1 : 0);
