// Images attached to agent messages: image button, paste, drop, downscaling, what goes to the
// model, the chat row, rewind, saved chats, and a model set up without image input.
// The model is a scripted mock in the main process: free and deterministic.
//   npm run test:images
import { _electron as electron } from 'playwright';
import fs from 'fs';
import zlib from 'zlib';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.E2E_OUT || path.join(ROOT, 'tests', 'out', 'agent_images');
fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-images-'));
const CHATS = path.join(TMP, 'chats');

const fails = [];
const check = (cond, msg) => { (cond ? console.log('   ✓', msg) : (fails.push(msg), console.log('   ✗', msg))); };

function installMock({ ipcMain }) {
  globalThis.__bodies = [];
  globalThis.__vision = true;
  ipcMain.removeHandler('ai:status');
  ipcMain.removeHandler('ai:chat');
  ipcMain.handle('ai:status', async () => ({ configured: true, model: 'mock/eyes', provider: 'custom', label: 'Mock', vision: globalThis.__vision }));
  ipcMain.handle('ai:chat', async (_e, { body }) => {
    globalThis.__bodies.push(JSON.parse(JSON.stringify(body)));
    return { message: { role: 'assistant', content: 'I can see it.' }, finish: 'stop', usage: { cost: 0.0004 } };
  });
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE'));
Object.assign(env, {
  MANIMUI_NO_AUTOSAVE: '1', MANIMUI_HIDDEN: '1', MANIMUI_DATA: path.join(TMP, 'data'), MANIMUI_TEST_CONFIRM: '0',
  MANIMUI_CHECKPOINTS: path.join(TMP, 'checkpoints'), MANIMUI_CHATS: CHATS, MANIMUI_PROJECTS_DIR: path.join(TMP, 'projects'),
  MANIMUI_RECENTS: path.join(TMP, 'recents.json'), MANIMUI_STARTUP_PROJECTS: '0',
});
fs.mkdirSync(env.MANIMUI_PROJECTS_DIR, { recursive: true });
const app = await electron.launch({ args: [ROOT], env, cwd: ROOT });
await app.evaluate(installMock);
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
win.on('console', (m) => m.type() === 'error' && !/status of 422/.test(m.text()) && errors.push(m.text()));
await win.setViewportSize({ width: 1600, height: 950 });
await win.waitForSelector('.lib-card', { timeout: 90000 });
await win.click('[data-testid=right-tab-agent]');
await win.waitForSelector('[data-testid=agent-panel]');
await win.evaluate(() => window.__ms.agent.refreshStatus());

// a big test picture drawn in the page: 3000×2000 red triangle on blue (a 5K-ish screenshot stand-in)
const png = async (w, h, color) => Buffer.from(await win.evaluate(([w, h, color]) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#1d3b7a'; g.fillRect(0, 0, w, h);
  g.fillStyle = color; g.beginPath(); g.moveTo(w / 2, h * 0.1); g.lineTo(w * 0.85, h * 0.9); g.lineTo(w * 0.15, h * 0.9); g.fill();
  return c.toDataURL('image/png').split(',')[1];
}, [w, h, color]), 'base64');
const big = await png(3000, 2000, '#e8402f');
const small = await png(200, 120, '#3fd17a');

const attachments = () => win.evaluate(() => window.__ms.agent.useAgent.getState().attachments.map((a) => a.url));
const dims = (url) => win.evaluate((u) => new Promise((r) => { const i = new Image(); i.onload = () => r([i.naturalWidth, i.naturalHeight]); i.src = u; }), url);
const bodies = () => app.evaluate(() => globalThis.__bodies);
const waitIdle = async () => {
  await win.waitForFunction(() => window.__ms.agent.useAgent.getState().running, null, { timeout: 5000 }).catch(() => {});
  await win.waitForFunction(() => !window.__ms.agent.useAgent.getState().running, null, { timeout: 30000 });
};
const waitAttached = (n) => win.waitForFunction((n) => window.__ms.agent.useAgent.getState().attachments.length === n, n, { timeout: 8000 }).catch(() => {});

// ------------------------------------------------------------------ 1. image button
console.log('\n▶ attach with the image button');
check(await win.isEnabled('[data-testid=agent-attach]'), 'image button enabled');
await win.setInputFiles('[data-testid=agent-file]', [{ name: 'shot.png', mimeType: 'image/png', buffer: big }]);
await waitAttached(1);
let a = await attachments();
check(a.length === 1, `one attachment (${a.length})`);
const [w1, h1] = a.length ? await dims(a[0]) : [0, 0];
check(w1 <= 1568 && h1 <= 1568 && w1 * h1 <= 1_150_000 && w1 > 1000, `downscaled for the model (${w1}×${h1}, ${Math.round((a[0]?.length || 0) / 1024)} KB)`);
check(await win.isVisible('[data-testid=agent-attachment]'), 'thumbnail shown in the composer');
check(await win.isEnabled('[data-testid=agent-send]'), 'send enabled with an image and no text');
await win.hover('[data-testid=agent-attachment]');
await win.click('[data-testid=agent-attachment-remove]');
await waitAttached(0);
check((await attachments()).length === 0, 'removed with ×');

// ------------------------------------------------------------------ 2. paste
console.log('\n▶ paste an image into the input');
const pasteImg = (b64, name) => win.evaluate(async ([b64, name]) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], name, { type: 'image/png' }));
  const ta = document.querySelector('[data-testid=agent-input]');
  ta.focus();
  return ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, [b64, name]);
const notDefault = await pasteImg(small.toString('base64'), 'image.png');
await waitAttached(1);
check((await attachments()).length === 1, 'pasted image attached');
check(notDefault === false, 'paste default prevented (no file name pasted as text)');
check((await win.inputValue('[data-testid=agent-input]')) === '', 'input text untouched');
await win.click('[data-testid=agent-input]');
await win.keyboard.press('Backspace');
await waitAttached(0);
check((await attachments()).length === 0, 'Backspace in the empty input removes the last image');

// ------------------------------------------------------------------ 3. drop
console.log('\n▶ drop images on the panel');
await win.evaluate(async ([b1, b2]) => {
  const f = (b64, name) => new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(f(b1, 'one.png'));
  dt.items.add(f(b2, 'two.png'));
  dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
  const panel = document.querySelector('[data-testid=agent-scroll], [data-testid=agent-panel]');
  panel.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 120));
  window.__dropOverlay = !!document.querySelector('[data-testid=agent-drop]');
  panel.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
}, [big.toString('base64'), small.toString('base64')]);
check(await win.evaluate(() => window.__dropOverlay), 'drop overlay shown while dragging');
await waitAttached(2);
check((await attachments()).length === 2, `both images attached, text file ignored (${(await attachments()).length})`);
check(!(await win.isVisible('[data-testid=agent-drop]')), 'overlay gone after the drop');
check((await win.evaluate(() => window.__ms.store.getState().project.clips.length)) === 0, 'nothing added to the scene');
await win.screenshot({ path: path.join(OUT, '1-composer.png') });

// ------------------------------------------------------------------ 4. send images only
console.log('\n▶ send images with no text');
await app.evaluate(() => { globalThis.__bodies = []; });
await win.click('[data-testid=agent-send]');
await waitIdle();
let bs = await bodies();
let user = bs[0]?.messages.filter((m) => m.role === 'user').pop();
const parts = Array.isArray(user?.content) ? user.content : [];
check(parts.length === 3 && parts[0].type === 'image_url' && parts[1].type === 'image_url' && parts[2].type === 'text', `request: 2 image parts then text (${parts.map((p) => p.type)})`);
check(/^data:image\/(png|jpeg);base64,/.test(parts[0]?.image_url?.url || ''), 'images sent as data URLs');
check(/See the attached images/.test(parts[2]?.text || '') && /editor_state/.test(parts[2]?.text || ''), 'text part notes the images and carries the editor state');
check(!!parts[2]?.cache_control && !parts[0]?.cache_control, 'cache breakpoint on the text part');
check((await attachments()).length === 0, 'composer cleared');
check((await win.$$('[data-testid=agent-user-images] img')).length === 2, 'the message shows its 2 images');
check((await win.$$('[data-testid=agent-user]')).length === 0, 'no empty text bubble');
await win.waitForSelector('[data-testid=agent-reply]');
await win.screenshot({ path: path.join(OUT, '2-sent.png') });

await win.click('[data-testid=agent-user-images] button');
check(await win.isVisible('[data-testid=agent-image-zoom]'), 'click opens the image full size');
await win.keyboard.press('Escape');
check(!(await win.isVisible('[data-testid=agent-image-zoom]')), 'Escape closes it');

// ------------------------------------------------------------------ 5. text + image, follow-up requests keep the image
console.log('\n▶ text with an image, then a follow-up');
await win.setInputFiles('[data-testid=agent-file]', [{ name: 'ref.png', mimeType: 'image/png', buffer: small }]);
await waitAttached(1);
await win.fill('[data-testid=agent-input]', 'Make this triangle');
await app.evaluate(() => { globalThis.__bodies = []; });
await win.keyboard.press('Enter');
await waitIdle();
bs = await bodies();
user = bs[0]?.messages.filter((m) => m.role === 'user').pop();
check(Array.isArray(user?.content) && user.content[0].type === 'image_url' && user.content[1].text.startsWith('Make this triangle'), 'image first, then the typed text');
await win.fill('[data-testid=agent-input]', 'and now bigger');
await app.evaluate(() => { globalThis.__bodies = []; });
await win.keyboard.press('Enter');
await waitIdle();
bs = await bodies();
const imgCount = (bs[0]?.messages || []).reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0), 0);
check(imgCount === 3, `earlier images stay in the conversation (${imgCount})`);
await win.waitForTimeout(400);

// ------------------------------------------------------------------ 6. saved chat
console.log('\n▶ saved chat');
const files = fs.existsSync(CHATS) ? fs.readdirSync(CHATS).filter((f) => f !== 'index.json') : [];
const saved = files.length ? JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(CHATS, files[0]))).toString('utf8')) : null;
check(saved?.title === '(2 images)', `title of an image-only first message (${saved?.title})`);
check(saved?.items?.filter((i) => i.kind === 'user')[0]?.images?.length === 2, 'images kept in the saved chat');
await win.evaluate(() => window.__ms.agent.newChat());
await win.evaluate((id) => window.__ms.agent.resumeChat(id), saved?.id);
await win.waitForSelector('[data-testid=agent-user-images]');
check((await win.$$('[data-testid=agent-user-images] img')).length === 3, 'resumed chat shows its images');

// ------------------------------------------------------------------ 7. rewind puts the images back in the composer
console.log('\n▶ go back to before a message with an image');
const rows = await win.$$('[data-testid=agent-user-row]');
await rows[1].hover();
await (await rows[1].$('[data-testid=agent-back]')).click();
await win.click('[data-testid=agent-back-go]');
await waitAttached(1);
check((await attachments()).length === 1, 'its image is back in the composer');
check((await win.inputValue('[data-testid=agent-input]')) === 'Make this triangle', 'and its text');
await win.screenshot({ path: path.join(OUT, '3-rewound.png') });
await win.evaluate(() => window.__ms.agent.useAgent.setState({ attachments: [], draft: '' }));

// ------------------------------------------------------------------ 8. model without image input
console.log('\n▶ model set up without image input');
await app.evaluate(() => { globalThis.__vision = false; });
await win.evaluate(() => window.__ms.agent.refreshStatus());
await win.waitForFunction(() => window.__ms.agent.useAgent.getState().status?.vision === false);
check(!(await win.isEnabled('[data-testid=agent-attach]')), 'image button disabled');
await pasteImg(small.toString('base64'), 'image.png');
await win.waitForTimeout(400);
check((await attachments()).length === 0, 'paste does not attach');
const toasts = await win.evaluate(() => window.__ms.store.getState().toasts.map((t) => t.text));
check(toasts.some((t) => /without image input/.test(t)), `a toast says why (${toasts.slice(-1)})`);
await win.screenshot({ path: path.join(OUT, '4-no-vision.png') });

check(errors.length === 0, `no page errors ${errors.slice(0, 3).join(' | ')}`);
await app.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
