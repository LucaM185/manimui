import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { useStore } from './store';
import * as actions from './actions';
import * as agent from './agent/agent';
import * as sessions from './sessions';
import { editorState, runTool } from './agent/tools';
import { buildSystemPrompt } from './agent/prompt';
import { useSessions } from './store';
import * as ops from './ops';
import { cameraAt } from './ops';
import { loadClipParts } from './parts';
import { startMcp } from './agent/mcp';
import { setDomainEnv } from './env';

// the project domain code (tools, engine client, parts) reads the library / engine from the window's store
setDomainEnv({
  library: () => useStore.getState().library,
  port: () => useStore.getState().port,
  encodePng: async (rgba, w, h) => {
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Promise<string>((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result as string);
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
  },
  liveErrors: (d) => (d.active() ? useStore.getState().meta?.errors || null : null),
  stopPlayback: (d) => { if (d.active()) useStore.setState({ playing: false }); },
});

// handle for automated UI tests / debugging from devtools
(window as any).__ms = { store: useStore, actions, agent, sessions, bg: useSessions, agentTools: { runTool, editorState, buildSystemPrompt }, cameraAt, ops, parts: { loadClipParts } };

createRoot(document.getElementById('root')!).render(<App />);
// Claude Code can drive the project on screen (Settings → Claude Code)
startMcp();
