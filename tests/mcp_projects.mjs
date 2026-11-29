// Several MCP clients editing several ManimUI projects through the project service, in parallel.
// Two bridges (= two Claude Code / Codex connections) create and edit different projects at the
// same time while the window keeps switching tabs; render and export in parallel; check content
// and files stay isolated. Then: concurrent edits of one project (serialized, reported, if_revision
// conflicts), export snapshots, a window tab editing the same project (merge, undo, saving),
// closing, unknown ids, and an app restart (stable project_ids).
//   node tests/mcp_projects.mjs   (free: no AI calls)
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.MS_OUT || path.join(ROOT, 'tests', 'out'); fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-mcpp-'));
const MCP_DIR = path.join(TMP, 'mcp');
const PROJECTS = path.join(TMP, 'P');
const ELECTRON = require('electron');
const BRIDGE = path.join(ROOT, 'electron', 'mcp-bridge.cjs');
const fails = []; const check = (c, m) => { console.log(c ? '   ✓' : '   ✗', m); if (!c) fails.push(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One MCP connection (a bridge process), like one Claude Code session. */
async function client(name) {
  const p = spawn(ELECTRON, [BRIDGE], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MANIMUI_MCP_DIR: MCP_DIR }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let seq = 0; const waiting = new Map();
  p.stdout.on('data', (c) => {
    buf += c; let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  let err = ''; p.stderr.on('data', (c) => { err += c; });
  const rpc = (method, params, timeout = 180000) => new Promise((res, rej) => {
    const id = ++seq;
    const t = setTimeout(() => rej(new Error(`${name}: ${method} timed out; ${err}`)), timeout);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } });
  const call = async (tool, args = {}, timeout) => {
    const r = (await rpc('tools/call', { name: tool, arguments: args }, timeout)).result;
    const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const rev = Number((/revision: (\d+)/.exec(text) || [])[1] || NaN);
    const pid = (/project_id: (\w+)/.exec(text) || [])[1];
    return { ...r, text, rev, pid, images: r.content.filter((c) => c.type === 'image') };
  };
  return { name, call, rpc, close: () => p.kill() };
}

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE' && k !== 'DEBUG' && !k.startsWith('OPENROUTER')));
Object.assign(baseEnv, { MANIMUI_HIDDEN: '1', MANIMUI_DATA: path.join(TMP, 'data'), MANIMUI_PROJECTS_DIR: PROJECTS, MANIMUI_RECENTS: path.join(TMP, 'r.json'),
  MANIMUI_SETTINGS: path.join(TMP, 'settings.json'), MANIMUI_STARTUP_PROJECTS: '0', MANIMUI_MCP_DIR: MCP_DIR, MANIMUI_CHECKPOINTS: path.join(TMP, 'cp'),
  MANIMUI_CHATS: path.join(TMP, 'chats'), MANIMUI_HISTORY: path.join(TMP, 'hist') });
async function launch() {
  const app = await electron.launch({ args: [ROOT], env: baseEnv, cwd: ROOT });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('   pageerror:', e.message));
  await win.setViewportSize({ width: 1600, height: 1000 });
  await win.waitForSelector('.topbar', { timeout: 120000 });
  await win.waitForFunction(() => window.__ms.store.getState().engineStatus === 'ready', null, { timeout: 180000 });
  return { app, win, S: (f, a) => win.evaluate(f, a) };
}
const fileClips = (p) => JSON.parse(fs.readFileSync(p, 'utf8')).clips.map((c) => c.name).sort();
const stateClips = (r) => { const m = /project: (\{.*\})$/m.exec(r.text); return m ? JSON.parse(m[1]).tracks_front_to_back.flatMap((t) => t.clips.map((c) => c.name)).sort() : null; };

let { app, win, S } = await launch();

// ------------------------------------------------------------------ 1. two clients, two projects, in parallel
console.log('\n1. two clients · two projects · in parallel while the window switches tabs');
const A = await client('alpha');
const B = await client('beta');
const C = await client('gamma');
const noProj = await C.call('get_editor_state');
check(noProj.isError && /^ERROR no_project/.test(noProj.text), 'no project_id and nothing opened → ERROR no_project (no fallback to the screen)');

// the window: two tabs of its own, switched back and forth during the whole run
const winTab = (name) => S((n) => { const ms = window.__ms; ms.store.getState().loadProject(ms.ops.newProject(), null); ms.store.getState().commit((p) => { p.settings.name = n; }); ms.actions.addItem('circle', { name: `${n} clip` }); return ms.store.getState().sessionId; }, name);
const sid1 = await winTab('Window one');
const sid2 = await winTab('Window two');
let toggling = true; let toggles = 0;
const toggler = (async () => { while (toggling) { await S(([a, b]) => { const ms = window.__ms; const cur = ms.store.getState().sessionId; ms.actions.switchToSession(cur === a ? b : a); }, [sid1, sid2]).catch(() => {}); toggles++; await sleep(120); } })();

const [na, nb] = await Promise.all([A.call('new_project', { name: 'Alpha' }), B.call('new_project', { name: 'Beta' })]);
check(!na.isError && !nb.isError && na.pid && nb.pid && na.pid !== nb.pid, `new_project gives each client its own project (${na.pid}, ${nb.pid})`);
const alphaId = na.pid, betaId = nb.pid;
const alphaFile = /· (\/.*\.manimui)/.exec(na.text)[1], betaFile = /· (\/.*\.manimui)/.exec(nb.text)[1];
check(fs.existsSync(alphaFile) && fs.existsSync(betaFile) && alphaFile !== betaFile, 'each project has its own file right away');

const t0 = Date.now();
const runA = (async () => {
  const out = [];
  out.push(await A.call('set_globals', { set: [{ name: 'ACCENT', type: 'color', value: '#ff5500' }] }));                 // omitted id → Alpha (bound)
  out.push(await A.call('add_clips', { clips: [{ item: 'circle', name: 'A-ring', start: 0, duration: 3, track: 'Ring' }] }));
  for (let i = 0; i < 6; i++) out.push(await A.call('update_scene', { duration: 11 + i }));
  out.push(await A.call('add_clips', { project_id: alphaId, clips: [{ item: 'custom', name: 'A-title', code: 'title = Text("Alpha", font_size=60)\nreturn VGroup(title)', y: 2, start: 0, duration: 3, track: 'Title' }] }));
  return out;
})();
const runB = (async () => {
  const out = [];
  out.push(await B.call('add_clips', { project_id: betaId, clips: [{ item: 'square', name: 'B-box', start: 0, duration: 3, track: 'Box' }] }));
  out.push(await B.call('set_globals', { project_id: betaId, set: [{ name: 'GAP', type: 'number', value: 0.5 }] }));
  for (let i = 0; i < 6; i++) out.push(await B.call('update_scene', { project_id: betaId, background: `#10101${i}` }));
  out.push(await B.call('add_clips', { clips: [{ item: 'circle', name: 'B-dot', x: 2, start: 1, duration: 2, track: 'Dot' }] }));     // omitted → Beta
  return out;
})();
const [ra, rb] = await Promise.all([runA, runB]);
console.log(`     both clients done in ${((Date.now() - t0) / 1000).toFixed(1)}s, window switched tabs ${toggles}×`);
check([...ra, ...rb].every((r) => !r.isError), 'all parallel edits succeed');
check(ra.every((r) => r.pid === alphaId) && rb.every((r) => r.pid === betaId), 'every result names the project it changed (omitted id = the client\'s own project)');
check(ra.map((r) => r.rev).join() === '2,3,4,5,6,7,8,9,10' && rb.map((r) => r.rev).join() === '2,3,4,5,6,7,8,9,10', `one revision per change, per project (Alpha ${ra.map((r) => r.rev)}, Beta ${rb.map((r) => r.rev)})`);
check(/changes \(revision 3, one undo step\):\n- (.*\n)*- clip added: \S+ "A-ring"/.test(ra[1].text), 'results list exactly what changed');

const [sa, sb] = await Promise.all([A.call('get_editor_state', { project_id: alphaId }), B.call('get_editor_state', { project_id: betaId })]);
check(JSON.stringify(stateClips(sa)) === '["A-ring","A-title"]' && JSON.stringify(stateClips(sb)) === '["B-box","B-dot"]', `contents stay isolated (Alpha ${stateClips(sa)}, Beta ${stateClips(sb)})`);
check(/ACCENT/.test(sa.text) && !/GAP/.test(sa.text) && /GAP/.test(sb.text) && !/ACCENT/.test(sb.text), 'globals stay isolated');

// render + export both at the same time
const [pa, pb] = await Promise.all([A.call('render_preview', { project_id: alphaId, times: [1.5] }), B.call('render_preview', { project_id: betaId, times: [1.5] })]);
const visA = JSON.parse(/^\{.*\}$/m.exec(pa.text)[0]).frames[0].visible.map((v) => v.name).sort();
const visB = JSON.parse(/^\{.*\}$/m.exec(pb.text)[0]).frames[0].visible.map((v) => v.name).sort();
check(pa.images.length === 1 && pb.images.length === 1, 'parallel render_preview returns an image for each project');
check(JSON.stringify(visA) === '["A-ring","A-title"]' && JSON.stringify(visB) === '["B-box","B-dot"]', `each preview shows only its project (${visA} | ${visB})`);
if (pa.images[0]) fs.writeFileSync(path.join(OUT, 'mcpp_alpha.png'), Buffer.from(pa.images[0].data, 'base64'));
if (pb.images[0]) fs.writeFileSync(path.join(OUT, 'mcpp_beta.png'), Buffer.from(pb.images[0].data, 'base64'));
const [ea, eb] = await Promise.all([
  A.call('export_video', { project_id: alphaId, path: path.join(TMP, 'alpha.mp4'), width: 480, height: 270, fps: 12 }, 300000),
  B.call('export_video', { project_id: betaId, path: path.join(TMP, 'beta.mp4'), width: 480, height: 270, fps: 12 }, 300000),
]);
check(!ea.isError && !eb.isError && fs.statSync(path.join(TMP, 'alpha.mp4')).size > 1000 && fs.statSync(path.join(TMP, 'beta.mp4')).size > 1000, 'parallel exports both write their video');
toggling = false; await toggler;
console.log(`     the window switched tabs ${toggles}× during the edits, renders and exports`);

await sleep(800); // autosave
check(JSON.stringify(fileClips(alphaFile)) === '["A-ring","A-title"]' && JSON.stringify(fileClips(betaFile)) === '["B-box","B-dot"]', 'files on disk stay isolated (saved by the service)');
// A dense editable diagram used to exceed Node's HTTP response-header limit on /frame.
const denseFile = path.join(PROJECTS, 'Dense.manimui');
const dense = JSON.parse(fs.readFileSync(alphaFile, 'utf8'));
const sampleRing = dense.clips.find((c) => c.name === 'A-ring');
const ringTrack = dense.tracks.find((t) => t.id === sampleRing.track);
dense.settings.name = 'Dense';
delete dense.historyId;
dense.tracks = Array.from({ length: 100 }, (_, i) => ({ ...ringTrack, id: 'track' + i }));
dense.clips = dense.tracks.map((track, i) => ({ ...sampleRing, id: 'ring' + i, track: track.id, name: 'Ring ' + i }));
fs.writeFileSync(denseFile, JSON.stringify(dense));
const denseProject = await C.call('open_project', { path: denseFile });
const preview = await C.call('render_preview', { project_id: denseProject.pid, times: [1.5] });
check(preview.images.length === 1 && JSON.parse(/^\{.*\}$/m.exec(preview.text)?.[0] || '{}').frames?.[0].visible.length === 100,
  'MCP receives pixels and metadata for all 100 visible clips');
await C.call('close_project', { project_id: denseProject.pid });
const winClips = await S(([a, b]) => { const ms = window.__ms; const st = ms.store.getState(); const docs = ms.bg.getState().docs; return [a, b].map((sid) => (st.sessionId === sid ? st.project : docs[sid]?.project)?.clips.length ?? -1); }, [sid1, sid2]);
check(winClips.every((n) => n === 1), `the window's own tabs were never touched (clips: ${winClips})`);

// ------------------------------------------------------------------ 2. one project, two clients
console.log('\n2. one project · two clients');
const ob = await B.call('open_project', { path: alphaFile });
check(ob.pid === alphaId, 'the same file always has the same project_id');
const ringId = JSON.parse(/project: (\{.*\})$/m.exec(ob.text)[1]).tracks_front_to_back.flatMap((t) => t.clips).find((c) => c.name === 'A-ring').id;
const [u1, u2] = await Promise.all([
  A.call('update_clips', { project_id: alphaId, updates: [{ id: ringId, x: -3 }] }),
  B.call('update_clips', { project_id: alphaId, updates: [{ id: ringId, y: 1.5 }] }),
]);
check(!u1.isError && !u2.isError && u1.rev !== u2.rev, `concurrent edits of one project are serialized (revisions ${u1.rev}, ${u2.rev})`);
const later = u1.rev > u2.rev ? u1 : u2;
check(/\[Since your last call \(revision \d+ → \d+\), changed by agent (alpha|beta)#\w+:\n- clip \S+ "A-ring": (x|y)/.test(later.text), 'the later call is told what the other client changed meanwhile');
const s2 = await A.call('get_editor_state');
const ring = JSON.parse(/project: (\{.*\})$/m.exec(s2.text)[1]).tracks_front_to_back.flatMap((t) => t.clips).find((c) => c.id === ringId);
check(ring.transform?.x === -3 && ring.transform?.y === 1.5, 'both edits are in the project (no lost update)');
const stale = await B.call('update_clips', { project_id: alphaId, if_revision: s2.rev - 1, updates: [{ id: ringId, x: 5 }] });
const s3 = await A.call('get_editor_state');
check(stale.isError && /^ERROR revision_conflict: Project \w+ is at revision \d+, not \d+: nothing was changed/.test(stale.text) && s3.rev === s2.rev, 'stale if_revision → ERROR revision_conflict, nothing changed');
const fresh = await B.call('update_clips', { project_id: alphaId, if_revision: s3.rev, updates: [{ id: ringId, x: 4 }] });
check(!fresh.isError && fresh.rev === s3.rev + 1, 'current if_revision → applied');

// export snapshot vs a concurrent edit
const revBefore = fresh.rev;
const [ex, add] = await Promise.all([
  A.call('export_video', { project_id: alphaId, path: path.join(TMP, 'snap.mp4'), width: 320, height: 180, fps: 10 }, 300000),
  (async () => { await sleep(50); return B.call('add_clips', { project_id: alphaId, clips: [{ item: 'square', name: 'Late', start: 0, duration: 1 }] }); })(),
]);
check(!ex.isError && new RegExp(`Exported revision ${revBefore}\\b`).test(ex.text) && add.rev === revBefore + 1, `the export used the snapshot of revision ${revBefore}; the concurrent edit became ${add.rev}`);

// ------------------------------------------------------------------ 3. a window tab on the same project
console.log('\n3. window tab on a service project');
const sh = await A.call('show_project', { project_id: alphaId });
await sleep(800);
const link = await S(() => { const st = window.__ms.store.getState(); return { file: st.filePath, svc: st.svc && { id: st.svc.id, rev: st.svc.rev }, clips: st.project.clips.map((c) => c.name).sort() }; });
check(!sh.isError && link.svc?.id === alphaId && link.clips.includes('Late'), `show_project puts it on screen, linked (${JSON.stringify(link.svc)})`);
// user and agent edit at the same moment
const lateId = JSON.parse(/project: (\{.*\})$/m.exec((await A.call('get_editor_state')).text)[1]).tracks_front_to_back.flatMap((t) => t.clips).find((c) => c.name === 'Late').id;
const [agentEdit] = await Promise.all([
  A.call('update_clips', { project_id: alphaId, updates: [{ id: ringId, scale: 1.7 }] }),
  S((id) => window.__ms.store.getState().commit((p) => { p.clips.find((c) => c.id === id).name = 'Late (user)'; }), lateId),
]);
await sleep(1200);
const afterSvcR = await A.call('get_editor_state');
const afterSvc = JSON.parse(/project: (\{.*\})$/m.exec(afterSvcR.text)[1]).tracks_front_to_back.flatMap((t) => t.clips);
const afterWin = await S(() => window.__ms.store.getState().project.clips.map((c) => ({ id: c.id, name: c.name, scale: c.transform.scale })));
check(afterSvc.some((c) => c.name === 'Late (user)') && afterSvc.find((c) => c.id === ringId)?.transform?.scale === 1.7, 'service has both the user\'s and the agent\'s edit (merged)');
check(afterWin.some((c) => c.name === 'Late (user)') && afterWin.find((c) => c.id === ringId).scale === 1.7, 'the window tab has both too');
console.log('     since →', afterSvcR.text.split('\n').slice(1, 3).join(' | '));
check(!agentEdit.isError && /changed by the user \(ManimUI window\):\n- clip \S+ "Late \(user\)": name Late→Late \(user\)/.test(agentEdit.text + afterSvcR.text), 'the agent is told exactly what the user changed meanwhile');
await sleep(800);
check(fileClips(alphaFile).includes('Late (user)'), 'the service saved the merged project (the tab does not write the file itself)');
// the agent's step is undoable in the tab
await A.call('update_clips', { project_id: alphaId, updates: [{ id: ringId, rotation: 45 }] });
await sleep(800);
check(await S((id) => window.__ms.store.getState().project.clips.find((c) => c.id === id).transform.rotation, ringId) === 45, 'agent edit reaches the tab');
await S(() => window.__ms.store.getState().undo());
await sleep(1200);
const rot = JSON.parse(/project: (\{.*\})$/m.exec((await A.call('get_editor_state')).text)[1]).tracks_front_to_back.flatMap((t) => t.clips).find((c) => c.id === ringId)?.transform?.rotation ?? 0;
check(rot === 0, `⌘Z in the tab undoes the agent's step, in the service too (rotation ${rot})`);
await win.screenshot({ path: path.join(OUT, 'mcpp_window.png') });

// ------------------------------------------------------------------ 4. closing, bad ids
console.log('\n4. closing · bad ids');
const cl = await A.call('close_project', { project_id: alphaId });
check(!cl.isError, 'close_project');
const afterClose = await A.call('get_editor_state', { project_id: alphaId });
const boundClosed = await B.call('add_clips', { clips: [{ item: 'circle' }] }); // B was bound to Alpha (last used)
check(afterClose.isError && /^ERROR project_closed/.test(afterClose.text) && boundClosed.isError && /^ERROR project_closed/.test(boundClosed.text), 'calls on a closed project fail clearly (explicit or bound id)');
await sleep(500);
check(await S(() => window.__ms.store.getState().svc) === null, 'the window tab is unlinked and keeps working on its own');
const unk = await A.call('get_editor_state', { project_id: 'pnope' });
check(unk.isError && /^ERROR unknown_project/.test(unk.text), 'unknown project_id → ERROR unknown_project');
const reo = await A.call('open_project', { path: alphaFile });
check(!reo.isError && reo.pid === alphaId && stateClips(reo).includes('Late (user)'), 'reopening the file gives the same project_id and its content');

// ------------------------------------------------------------------ 5. restart
console.log('\n5. restart');
const betaRev = (await B.call('get_editor_state', { project_id: betaId })).rev;
A.close(); B.close(); C.close();
await app.close();
check(!fs.existsSync(path.join(MCP_DIR, 'endpoint.json')), 'endpoint removed on quit');
({ app, win, S } = await launch());
const D = await client('delta');
const rd = await D.call('get_editor_state', { project_id: betaId });
check(!rd.isError && /reopened from its file after a restart/.test(rd.text) && JSON.stringify(stateClips(rd)) === '["B-box","B-dot"]', 'after a restart the same project_id still works (reopened from its file)');
const wd = await D.call('add_clips', { clips: [{ item: 'circle', name: 'After restart', start: 0, duration: 1 }] });
check(rd.rev === betaRev, `revision numbers continue across the restart (${betaRev} → ${rd.rev})`);
check(!wd.isError && wd.pid === betaId && wd.rev === betaRev + 1, `and can be edited (bound to it now; revision ${wd.rev})`);
const lp = JSON.parse((await D.call('list_projects')).text);
check(lp.open.some((p) => p.project_id === betaId) && lp.known_ids.some((p) => p.project_id === alphaId), 'list_projects: open projects + known ids that reopen on use');
D.close();
await app.close();

console.log(fails.length ? `\n${fails.length} FAILED:\n - ${fails.join('\n - ')}` : '\nall multi-project MCP checks passed');
process.exit(fails.length ? 1 : 0);
