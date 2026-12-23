import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killProcessTree } from './killTree.js';

const dirs: string[] = [];
const started: number[] = [];
afterEach(() => {
  // A failed run must not leave its grandchild behind: end it by its pid.
  for (const pid of started.splice(0)) { try { process.kill(pid); } catch { /* already gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('killProcessTree', () => {
  it.runIf(process.platform === 'win32')('ends the child and what it started (cmd.exe → node)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-killtree-'));
    dirs.push(dir);
    const pidFile = join(dir, 'grandchild.pid');
    // cmd.exe starts a node that records its pid and stays up, like npm under
    // the cmd.exe that runNpmInstallGlobal starts.
    const scriptFile = join(dir, 'stay.cjs');
    writeFileSync(scriptFile, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const child = spawn('cmd.exe', ['/c', process.execPath, scriptFile], { windowsHide: true, stdio: 'ignore' });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    started.push(grandchild);
    expect(alive(grandchild)).toBe(true);

    const exited = new Promise<void>((r) => child.on('exit', () => r()));
    await killProcessTree(child);
    await exited;
    await until(() => !alive(grandchild), 3_000);
  }, 20_000);

  it('is harmless for a child that already ended', async () => {
    const child = spawn(process.execPath, ['-e', ''], { windowsHide: true, stdio: 'ignore' });
    await new Promise<void>((r) => child.on('exit', () => r()));
    await expect(killProcessTree(child)).resolves.toBeUndefined();
  });
});
