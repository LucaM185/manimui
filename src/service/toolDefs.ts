// The MCP tool list (served by the project service, even with no window open).
// - Project tools take `project_id` and act on that project in the project service, whatever the
//   window shows. Omitted = the project THIS MCP connection last created / opened / used — never
//   the project on screen. Changes take `if_revision` for optimistic concurrency.
// - UI tools act on the visible ManimUI window (what the user sees), not on a project_id.
import { TOOL_DEFS } from '../agent/tools';

const PROJECT_ID = {
  type: 'string',
  description: 'Which project (id from new_project / open_project / list_projects). Omitted = the project this connection last created, opened or used — never the project on screen. Always pass it when you work on more than one project.',
};
const IF_REVISION = {
  type: 'integer',
  description: 'Optional optimistic lock: only apply the change if the project is still at this revision (from the last result). If someone else changed it since, nothing is changed and you get a conflict error with their changes.',
};

/** Scene tools of the built-in agent that only read (no lock, a consistent snapshot). */
export const READ_TOOLS = new Set(['render_preview', 'get_scene_code', 'get_editor_state', 'export_video', 'export_code', 'get_item', 'get_guide', 'list_projects']);
/** Built-in agent tools that need no project. */
const NO_PROJECT = new Set(['get_item']);

const withProject = (schema: any, write: boolean) => ({
  ...schema,
  properties: { project_id: PROJECT_ID, ...(schema.properties || {}), ...(write ? { if_revision: IF_REVISION } : {}) },
});

export const SCENE_TOOLS = TOOL_DEFS.map((t) => ({
  name: t.function.name,
  description: t.function.description,
  inputSchema: NO_PROJECT.has(t.function.name) ? t.function.parameters : withProject(t.function.parameters, !READ_TOOLS.has(t.function.name) && t.function.name !== 'set_playhead'),
}));

export const PROJECT_TOOLS = [
  {
    name: 'get_guide',
    description: 'How ManimUI works and how to build good scenes in it (coordinates, tracks, clips, blocks with named parts, globals, morphs, camera, custom ManimGL code), the library catalogue, and how projects, revisions and the UI tools work over MCP. Read it once before your first edit.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'new_project',
    description: 'Create a new project (saved to a .manimui file right away) and return its project_id. It is not put on screen: use show_project for that. Several projects can be edited at the same time.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string', description: 'absolute .manimui path (default: the ManimUI projects folder)' } } },
  },
  {
    name: 'open_project',
    description: 'Open a project for editing and return its project_id: a .manimui file by `path`, or `screen: true` = the project currently on screen in ManimUI (it gets a file if it has none). The same file always gets the same project_id. Does not change what the window shows.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, screen: { type: 'boolean' }, new: { type: 'boolean', description: 'Legacy alias for new_project' }, name: { type: 'string', description: 'Name when new is true' } } },
  },
  {
    name: 'list_projects',
    description: 'Projects open for editing (project_id, name, file, revision, whether a window tab shows it), the project on screen, and recent project files.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'close_project',
    description: 'Save and close a project in the project service. Later calls with its project_id fail with a clear error until it is opened again (open_project with its path). A window tab showing it stays open and keeps working on its own.',
    inputSchema: { type: 'object', properties: { project_id: PROJECT_ID }, required: ['project_id'] },
  },
  {
    name: 'get_editor_state',
    description: 'A project\'s full state: project_id, revision, file, globals, tracks and clips with ids, playhead, selection. Call it before editing and whenever others may have changed it. On big projects pass code: false for an overview without the custom code, then clips: [ids] for the clips you will edit.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        clips: { type: 'array', items: { type: 'string' }, description: 'only these clips (ids or names), in full' },
        code: { type: 'boolean', description: 'false = leave the custom code out (its line count is shown instead)' },
      },
    }, false),
  },
  ...SCENE_TOOLS,
  {
    name: 'undo',
    description: 'Undo (or with redo: true, redo) the last changes of a project — yours, other agents\' and the user\'s, newest first. Returns exactly what changed.',
    inputSchema: withProject({ type: 'object', properties: { steps: { type: 'integer', description: 'default 1' }, redo: { type: 'boolean' } } }, true),
  },
  {
    name: 'save_project',
    description: 'Write a project to its file now and record a version in its history (projects also save themselves shortly after every change). With `path`, the project moves to that new file.',
    inputSchema: withProject({ type: 'object', properties: { path: { type: 'string' }, message: { type: 'string', description: 'version note' } } }, false),
  },
  {
    name: 'manage_project',
    description: 'File operations on a project: rename (new file name; the project follows), duplicate (a copy next to it, returned as a path — open_project it to edit), trash (moved to ManimUI\'s Trash, restorable for 30 days; the project is closed).',
    inputSchema: withProject({ type: 'object', properties: { action: { type: 'string', enum: ['rename', 'duplicate', 'trash'] }, name: { type: 'string' } }, required: ['action'] }, false),
  },
  {
    name: 'import_media',
    description: 'Import image / SVG files from disk into a project and add a clip for each. Returns the new clip ids.',
    inputSchema: withProject({ type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } }, time: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['paths'] }, true),
  },
  {
    name: 'export_video',
    description: 'Render a project to a video file and wait until it is written. The export uses a snapshot of the project at the current revision: later edits do not affect it.',
    inputSchema: withProject({ type: 'object', properties: { path: { type: 'string' }, format: { type: 'string', enum: ['mp4', 'mov', 'gif'] }, width: { type: 'integer' }, height: { type: 'integer' }, fps: { type: 'integer' } }, required: ['path'] }, false),
  },
  {
    name: 'export_code',
    description: 'Write a project as a standalone ManimGL folder (scene.py + media) into `dir` (a snapshot at the current revision).',
    inputSchema: withProject({ type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] }, false),
  },
];

// ------------------------------------------------------------------ UI tools (the visible window)
const pointSchema = (what: string) => ({
  type: 'object',
  description: `${what}: target (data-testid, CSS selector or visible text/label/title) or x,y in window px; fx/fy (0..1) aim inside the target box`,
  properties: { target: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, fx: { type: 'number' }, fy: { type: 'number' } },
});
const shotProp = { screenshot: { description: 'false = no screenshot afterwards; an area name (viewer, timeline, inspector, library, topbar, dialog) = only that part. Default: whole window.' } };
const modsProp = { modifiers: { type: 'array', items: { type: 'string', enum: ['meta', 'control', 'alt', 'shift'] }, description: 'meta = ⌘ on macOS' } };
const UI_NOTE = ' Acts on the VISIBLE ManimUI window (whatever project is on screen), not on a project_id.';

export const UI_TOOLS = [
  {
    name: 'show_project',
    description: 'Put a project on screen in the ManimUI window (opens or switches to its tab) so the user — and the UI tools — see it. Edits never need this.',
    inputSchema: { type: 'object', properties: { project_id: PROJECT_ID } },
  },
  {
    name: 'screenshot',
    description: `Screenshot of the ManimUI window as the user sees it (or one area of it). Use render_preview for a project's scene at given times.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { area: { type: 'string', description: 'window (default), viewer, timeline, inspector, library, topbar, dialog, or a CSS selector' }, max_width: { type: 'integer', description: 'px, default 1400' } } },
  },
  {
    name: 'ui_snapshot',
    description: `Text list of everything clickable / typeable on screen (buttons, tabs, inputs with values, timeline clips, menus, dialogs) with data-testid, label, state and position, plus the keyboard focus.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
  },
  {
    name: 'ui_click',
    description: `Click with a real mouse event, like the user. Returns what changed (project diff, selection, playhead, dialogs, menus, app messages) and a screenshot.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { ...pointSchema('where').properties, button: { type: 'string', enum: ['left', 'right', 'middle'] }, count: { type: 'integer', description: '2 = double-click' }, ...modsProp, ...shotProp } },
  },
  {
    name: 'ui_type',
    description: `Type text into the focused field or into \`target\` (clicked first). clear: true replaces the content, submit: true presses Enter.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, target: { type: 'string' }, clear: { type: 'boolean' }, submit: { type: 'boolean' }, ...shotProp }, required: ['text'] },
  },
  {
    name: 'ui_key',
    description: `Press a key or shortcut ("Escape", "Delete", "Enter", "ArrowLeft", "t", or "z" with ["meta"] for ⌘Z). Menu shortcuts run their menu item.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, ...modsProp, repeat: { type: 'integer' }, ...shotProp }, required: ['key'] },
  },
  {
    name: 'ui_drag',
    description: `Drag with the mouse (move a clip or an object, resize a clip edge, drag a library card onto the timeline). \`to\` may be dx/dy relative to \`from\`.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { from: pointSchema('start'), to: { ...pointSchema('end'), properties: { ...pointSchema('end').properties, dx: { type: 'number' }, dy: { type: 'number' } } }, steps: { type: 'integer' }, ...modsProp, ...shotProp }, required: ['from', 'to'] },
  },
  {
    name: 'ui_scroll',
    description: `Mouse wheel over a target or point (dy > 0 = down). With ["meta"] over the timeline it zooms.${UI_NOTE}`,
    inputSchema: { type: 'object', properties: { ...pointSchema('where').properties, dx: { type: 'number' }, dy: { type: 'number' }, ...modsProp, ...shotProp } },
  },
];

export const UI_TOOL_NAMES = new Set(UI_TOOLS.map((t) => t.name));
export const ALL_TOOLS = [...PROJECT_TOOLS, ...UI_TOOLS];
