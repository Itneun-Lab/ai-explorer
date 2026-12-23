import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { systemRoot } from './systemRoot.js';

/** How long to wait for taskkill before giving up on it. */
export const KILL_WAIT_MS = 10_000;

/**
 * End a child process and everything it started. On Windows child.kill() ends
 * only the direct child: for `cmd.exe /c npm install -g …` that leaves npm and
 * node running, still writing into the CLI's folder after the caller has given
 * up — and a CLI started meanwhile can be left half-replaced. taskkill /T
 * walks the tree.
 *
 * Resolves once taskkill has finished (or after `waitMs`), so a caller that
 * reports "stopped" only does so when the tree is gone. If taskkill cannot
 * run or fails, the direct child is still killed. Never rejects.
 */
export function killProcessTree(child: ChildProcess, waitMs = KILL_WAIT_MS): Promise<void> {
  const direct = (): void => { try { child.kill(); } catch { /* already gone */ } };
  const pid = child.pid;
  if (process.platform !== 'win32' || pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    direct();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const cap = setTimeout(() => end(true), waitMs);
    function end(fallback: boolean): void {
      if (done) return;
      done = true;
      clearTimeout(cap);
      if (fallback) direct();
      resolve();
    }
    try {
      // Absolute path: never a taskkill found in the current folder.
      const exe = join(systemRoot(), 'System32', 'taskkill.exe');
      const k = spawn(exe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => end(true));
      k.on('exit', (code) => end(code !== 0));
    } catch {
      end(true);
    }
  });
}
