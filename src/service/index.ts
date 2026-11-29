// Entry point of the project service bundle (dist/service/service.cjs), loaded by the Electron main
// process (electron/mcp-server.cjs). Built by the esbuild step in vite.config.ts.
export { createProjectService } from './projectService';
export type { ProjectService, ServiceHost, Client } from './projectService';
