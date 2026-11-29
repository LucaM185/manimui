// Clicking an element in the viewer scrolls the timeline to its clip (track row + time) and flashes it;
// its track header is highlighted while it is selected.
//   npm run test:reveal
import { _electron as electron } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'out', 'reveal');
fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-reveal-'));
const fails = [];
const check = (c, m) => { console.log(c ? '   ✓' : '   ✗', m); if (!c) fails.push(m); };

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE'));
Object.assign(env, { MANIMUI_NO_AUTOSAVE: '1', MANIMUI_HIDDEN: '1', MANIMUI_DATA: path.join(TMP, 'data'), MANIMUI_STARTUP_PROJECTS: '0' });
const app = await electron.launch({ args: [ROOT], env, cwd: ROOT });
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
await win.setViewportSize({ width: 1512, height: 945 });
await win.waitForSelector('.lib-card', { timeout: 90000 });
const S = (fn, ...a) => win.evaluate(fn, ...a);

const FW = 14.222222222222221, FH = 8;
const N = 14;
// one square per track, laid out on a 7×2 grid in the frame; track 0 = bottom of the timeline
const pos = (i) => ({ x: -5.4 + (i % 7) * 1.8, y: i < 7 ? 1.6 : -1.6 });
const clip = (i) => ({
  id: 'c' + i, name: 'Sq ' + i, item: 'custom', code: 'return Square(1.1).set_fill(BLUE, 1)', params: {}, track: 't' + i,
  start: 0, duration: 6, dynamic: false,
  transform: { ...pos(i), z: 0, scale: 1, rotation: 0, opacity: 1 }, keys: [], effects: [],
  enter: { type: 'FadeIn', duration: 0.3, rate: 'smooth' }, exit: { type: 'FadeOut', duration: 0.3, rate: 'smooth', target: null },
});
await S((p) => window.__ms.store.getState().loadProject(p, null), {
  version: 1, settings: { name: 'Reveal test', duration: 8 },
  tracks: Array.from({ length: N }, (_, i) => ({ id: 't' + i, name: 'Track ' + i })),
  clips: Array.from({ length: N }, (_, i) => clip(i)),
  assets: [],
});
await S(() => window.__ms.store.getState().setTime(3));
for (let k = 0; k < 150; k++) {
  const n = await S(() => Object.keys(window.__ms.store.getState().meta?.clips || {}).length);
  if (n === N) break;
  await win.waitForTimeout(100);
}

const stage = await win.locator('.stage-canvas').boundingBox();
const toScreen = (x, y) => [stage.x + ((x + FW / 2) / FW) * stage.width, stage.y + ((FH / 2 - y) / FH) * stage.height];
const inView = (id) => S((id) => {
  const sc = document.querySelector('.tl-scroll'), el = document.querySelector(`.clip[data-clip="${id}"]`);
  const s = sc.getBoundingClientRect(), e = el.getBoundingClientRect();
  return { ok: e.top >= s.top + 28 - 1 && e.bottom <= s.top + sc.clientHeight + 1, scrollTop: sc.scrollTop };
}, id);

// the timeline shows only a few tracks: the top ones (highest index) are scrolled out of view at scrollTop 0
await S(() => { document.querySelector('.tl-scroll').scrollTop = 0; });
const target = N - 1;
check(!(await inView('c' + target)).ok, `Sq ${target} starts outside the visible timeline`);
await win.mouse.click(...toScreen(pos(target).x, pos(target).y));
await win.waitForTimeout(120);
check(await win.locator('.tl-reveal').count() === 1, 'a flash ring appears on the timeline');
await win.screenshot({ path: path.join(OUT, 'flash.png') });
await win.waitForTimeout(700);
let st = await S(() => window.__ms.store.getState().selection);
check(st.join() === 'c' + target, `viewer click selected Sq ${target} (${st})`);
const v = await inView('c' + target);
check(v.ok, `timeline scrolled to it (scrollTop ${v.scrollTop})`);
check(await win.locator('.tl-head.has-sel').count() === 1, 'its track header is highlighted');
check((await win.locator('.tl-head.has-sel .nm').textContent()) === 'Track ' + target, 'highlighted header is its track');
await win.screenshot({ path: path.join(OUT, 'revealed.png') });
await win.waitForTimeout(600);
check(await win.locator('.tl-reveal').count() === 0, 'the flash goes away');

// back to the bottom track
await win.mouse.click(...toScreen(pos(0).x, pos(0).y));
await win.waitForTimeout(800);
check((await inView('c0')).ok, 'clicking Sq 0 scrolls back down to it');

// a clip already on screen: no scrolling
const before = (await inView('c0')).scrollTop;
await win.mouse.click(...toScreen(pos(0).x, pos(0).y));
await win.waitForTimeout(500);
check((await inView('c0')).scrollTop === before, 'clicking a visible clip does not scroll');

// selecting on the timeline itself never scrolls
await win.locator('.clip[data-clip="c0"]').click({ position: { x: 60, y: 30 } });
await win.waitForTimeout(300);
check((await inView('c0')).scrollTop === before, 'timeline click does not scroll');

check(!errors.length, `no page errors ${errors.join(' | ')}`);
await app.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails.length ? `\n✗ ${fails.length} failed` : '\n✓ all passed');
process.exit(fails.length ? 1 : 0);
