import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { systemRoot } from './systemRoot.js';

export interface OpenFolderResult { ok: boolean; reason?: string; }

/** Show a folder in the file manager. Only ever a folder: Explorer given a
 *  file opens it with its default program, which runs a .bat or .exe. */
export function openFolder(path: string): OpenFolderResult {
  let isDir: boolean;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    return { ok: false, reason: 'path does not exist' };
  }
  if (!isDir) return { ok: false, reason: 'not a folder' };
  const platform = process.platform;
  try {
    if (platform === 'win32') {
      // Full path: a bare name is also looked up in the current folder first.
      launch(join(systemRoot(), 'explorer.exe'), [path]);
    } else if (platform === 'darwin') {
      launch('open', [path]);
    } else {
      launch('xdg-open', [path]);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** Start a program and let it go. A start failure (missing program) arrives
 *  later as an 'error' event; without a listener it would crash the daemon. */
export function launch(cmd: string, args: string[]): void {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => console.error(`[ai-explorer] could not start ${cmd}: ${err.message}`));
  child.unref();
}
