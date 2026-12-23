import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { resolve } from 'node:path';

export default defineConfig({
  root: import.meta.dirname,
  // Root-absolute asset URLs (/assets/...), so deep links like /#/tab/<id>
  // and the service worker scope (/) resolve the same files.
  base: '/',
  plugins: [svelte()],
  build: {
    // Not vite's default (es2020): lowering `||=` there makes esbuild drop a
    // `let` in xterm 6, and the terminal dies on the first mode query (codex, agy)
    // (src/build-checks/xtermBundle.test.ts).
    target: 'es2021',
    // <repo>/build/remote — served only by the remote server and copied next
    // to the Electron bundle (build/electron/remote) by electron.vite.config.ts.
    outDir: resolve(import.meta.dirname, '../../build/remote'),
    emptyOutDir: true,
  },
  resolve: {
    conditions: ['browser'],
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
    globals: true,
  },
} as any);
