// The app window's part of the MCP connection. Project editing by project_id happens in the project
// service in the main process (src/service) — without this window. The window only runs:
// - the UI tools (screenshot, ui_snapshot, ui_click / type / key / drag / scroll: mcpApp.ts), which
//   act on whatever the window shows, and
// - the link between its tabs and the service's projects (serviceSync.ts).
import { runAppTool } from './mcpApp';
import { startServiceSync } from '../serviceSync';
import type { ToolResult } from './tools';

let started = false;
export function startMcp() {
  const api = window.studio?.mcp;
  if (!api || started) return;
  started = true;
  startServiceSync();
  api.onCall(async ({ id, name, args }) => {
    let r: ToolResult;
    try {
      r = (await runAppTool(name, args || {})) || { ok: false, text: `ERROR unknown_tool: "${name}" is not a window tool.`, summary: name };
    } catch (e: any) {
      r = { ok: false, text: `ERROR failed: ${e?.message || e}`, summary: name };
    }
    api.result(id, { ok: r.ok, text: r.text, images: r.images });
  });
  api.ready([]);
}
