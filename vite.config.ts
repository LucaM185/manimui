import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { build } from 'esbuild';

/**
 * The project service (src/service) runs in the Electron main process: after the app bundle is
 * written, bundle it (with the domain code it shares with the app) into dist/service/service.cjs.
 */
function projectService(): Plugin {
  return {
    name: 'manimui-project-service',
    apply: 'build',
    async closeBundle() {
      await build({
        entryPoints: ['src/service/index.ts'],
        outfile: 'dist/service/service.cjs',
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node20',
        external: ['electron'],
        define: { 'process.env.NODE_ENV': '"production"' },
        logLevel: 'warning',
        legalComments: 'none',
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), projectService()],
  base: './',
  server: { port: 5199, strictPort: false },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});
