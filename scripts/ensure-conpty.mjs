// Puts node-pty's bundled ConPTY (conpty.dll + OpenConsole.exe) where
// node-pty loads it from: build/Release/conpty next to its .node files.
// node-pty's own post-install does this, but it is skipped when the module
// is built from source, so the folder can be missing. See
// src/daemon/session/conpty.ts.
//
// Run by the npm scripts, and by electron-builder as `afterExtract` (after it
// compiled native modules, before it copies them): on a fresh install that
// compile empties build/Release.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export default function ensureConpty() {
  if (process.platform !== 'win32') return;
  const arch = process.env.npm_config_arch || process.arch;
  if (!['x64', 'arm64'].includes(arch)) return;

  const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const thirdParty = join(root, 'third_party', 'conpty');
  const version = readdirSync(thirdParty)[0];
  const from = join(thirdParty, version, `win10-${arch}`);
  const to = join(root, 'build', 'Release', 'conpty');
  mkdirSync(to, { recursive: true });
  for (const f of ['conpty.dll', 'OpenConsole.exe']) {
    copyFileSync(join(from, f), join(to, f));
  }
  if (!existsSync(join(to, 'conpty.dll'))) throw new Error('conpty.dll copy failed');
  console.log(`ensure-conpty: ConPTY ${version} (${arch}) -> ${to}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) ensureConpty();
