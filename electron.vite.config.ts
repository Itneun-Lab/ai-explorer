import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { cpSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The daemon resolves runtime assets relative to its module dir
 * (store/schema.sql, ../web, ../remote). Bundling flattens the module dir to
 * build/electron/main, so mirror those assets next to the bundle.
 */
function copyDaemonAssets() {
  return {
    name: 'copy-daemon-assets',
    closeBundle() {
      cpSync(
        resolve(__dirname, 'src/daemon/store/schema.sql'),
        resolve(__dirname, 'build/electron/main/schema.sql'),
      );
      // Empty the copies first: cpSync only adds, so every earlier build's
      // hashed chunks would pile up here and ship in the installer.
      rmSync(resolve(__dirname, 'build/electron/web'), { recursive: true, force: true });
      rmSync(resolve(__dirname, 'build/electron/remote'), { recursive: true, force: true });
      cpSync(
        resolve(__dirname, 'build/web'),
        resolve(__dirname, 'build/electron/web'),
        { recursive: true },
      );
      // Remote web app (npm run build:remote), served only by the remote server.
      cpSync(
        resolve(__dirname, 'build/remote'),
        resolve(__dirname, 'build/electron/remote'),
        { recursive: true },
      );
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copyDaemonAssets()],
    build: {
      outDir: 'build/electron/main',
      lib: {
        entry: resolve(__dirname, 'src/electron/main/app.ts'),
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'build/electron/preload',
      lib: {
        entry: resolve(__dirname, 'src/electron/preload/index.ts'),
        formats: ['cjs'],
      },
    },
  },
  // No renderer entry: the screens are built by their own vite configs
  // (build:web, build:remote) and the window loads them from app://.
});
