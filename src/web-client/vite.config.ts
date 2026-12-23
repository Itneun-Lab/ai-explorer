import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { resolve } from 'node:path';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [svelte()],
  build: {
    // Not vite's default (es2020): lowering `||=` there makes esbuild drop a
    // `let` in xterm 6, and the terminal dies on the first mode query (codex, agy)
    // (src/build-checks/xtermBundle.test.ts).
    target: 'es2021',
    // <repo>/build/web — copied next to the Electron bundle by electron.vite.config.ts.
    outDir: resolve(import.meta.dirname, '../../build/web'),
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
