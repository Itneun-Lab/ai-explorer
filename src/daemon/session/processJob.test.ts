import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { __test, createProcessJob, readProcessNames, readProcessUsage } from './processJob.js';

const isWin = process.platform === 'win32';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

describe.skipIf(!isWin)('processJob (Windows)', () => {
  it('reads the PE subsystem: console for node.exe, GUI for notepad.exe', () => {
    expect(__test.imageSubsystem(process.execPath)).toBe(3);
    const notepad = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'notepad.exe');
    expect(__test.imageSubsystem(notepad)).toBe(2);
  });

  it('ends a detached grandchild started after the parent joined the job', async () => {
    const job = createProcessJob();
    expect(job).not.toBeNull();
    // The parent waits for a line on stdin before spawning, so the grandchild
    // is created after assign() — like a CLI launched by the PTY shell.
    const parentSrc = `
      process.stdin.once('data', () => {
        const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e5)'],
          { detached: true, stdio: 'ignore', windowsHide: true });
        c.unref();
        console.log(c.pid);
      });
      setInterval(() => {}, 1e5);`;
    const parent = spawn(process.execPath, ['-e', parentSrc], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let grandchild = 0;
    try {
      expect(job!.assign(parent.pid!)).toBe(true);
      const line = new Promise<string>((r) => parent.stdout!.once('data', (d: Buffer) => r(d.toString())));
      parent.stdin!.write('go\n');
      grandchild = Number((await line).trim());
      expect(alive(grandchild)).toBe(true);

      expect(job!.killConsoleMembers()).toBe(2);
      expect(await waitFor(() => !alive(grandchild) && !alive(parent.pid!))).toBe(true);
    } finally {
      job!.close();
      if (grandchild && alive(grandchild)) process.kill(grandchild);
      if (alive(parent.pid!)) parent.kill();
    }
  });

  it('close() releases the handle without killing members', async () => {
    const job = createProcessJob()!;
    const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e5)'], { stdio: 'ignore', windowsHide: true });
    try {
      expect(job.assign(p.pid!)).toBe(true);
      job.close();
      job.close(); // idempotent
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(p.pid!)).toBe(true);
    } finally {
      p.kill();
    }
  });

  it('lists members and reads their memory, read-only', async () => {
    const job = createProcessJob()!;
    // Hold ~40MB so the private working set is clearly above zero.
    const src = 'const b = Buffer.alloc(40 * 1024 * 1024, 1); console.log("ready"); setInterval(() => b[0]++, 1e5);';
    const p = spawn(process.execPath, ['-e', src], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    try {
      await new Promise((r) => p.stdout!.once('data', r));
      expect(job.assign(p.pid!)).toBe(true);
      expect(job.memberPids()).toContain(p.pid);

      const usage = readProcessUsage([p.pid!, p.pid!, 0, -1]);
      expect(usage).not.toBeNull();
      expect(usage!.processes).toHaveLength(1);
      const row = usage!.processes[0]!;
      expect(row.pid).toBe(p.pid);
      expect(row.name.toLowerCase()).toBe('node.exe');
      expect(row.gui).toBe(false);
      expect(row.memory).toBeGreaterThan(30 * 1024 * 1024);
      expect(row.commit).toBeGreaterThanOrEqual(row.memory);
      expect(alive(p.pid!)).toBe(true); // reading never touches the process
    } finally {
      job.close();
      p.kill();
    }
  });

  it('skips processes that are gone', async () => {
    const p = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => p.once('exit', r));
    expect(readProcessUsage([p.pid!])!.processes).toEqual([]);
    expect(readProcessNames([p.pid!])).toEqual([]);
  });

  it('names running processes without reading their memory', async () => {
    const p = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1e5);'],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    try {
      await new Promise((r) => p.stdout!.once('data', r));
      const names = readProcessNames([p.pid!, p.pid!, 0, -1]);
      expect(names).toHaveLength(1);
      expect(names![0]!.pid).toBe(p.pid);
      expect(names![0]!.name.toLowerCase()).toBe('node.exe');
      expect(names![0]!.gui).toBe(false);
      expect(alive(p.pid!)).toBe(true);
    } finally {
      p.kill();
    }
  });
});
