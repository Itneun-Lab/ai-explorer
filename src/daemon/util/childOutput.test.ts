import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { whenOutputDone } from './childOutput.js';

/** Stand-in child: only the events whenOutputDone listens to. */
const fakeChild = (): ChildProcess => new EventEmitter() as unknown as ChildProcess;

describe('whenOutputDone', () => {
  it('waits past exit for close (the last of stdout may come between them)', async () => {
    const child = fakeChild();
    const codes: (number | null)[] = [];
    whenOutputDone(child, (c) => codes.push(c), 1000);
    child.emit('exit', 0, null);
    expect(codes).toEqual([]);
    child.emit('close', 0, null);
    expect(codes).toEqual([0]);
  });

  it('a grandchild holding the pipe: done the grace time after exit, once', async () => {
    const child = fakeChild();
    const codes: (number | null)[] = [];
    whenOutputDone(child, (c) => codes.push(c), 30);
    child.emit('exit', 3, null);
    await new Promise((r) => setTimeout(r, 80));
    expect(codes).toEqual([3]);
    child.emit('close', 3, null);
    expect(codes).toEqual([3]);
  });

  it('close without a separate exit is done too', () => {
    const child = fakeChild();
    const codes: (number | null)[] = [];
    whenOutputDone(child, (c) => codes.push(c));
    child.emit('close', 1, null);
    expect(codes).toEqual([1]);
  });
});

describe.runIf(process.platform === 'win32')('whenOutputDone with real processes', () => {
  // `start /b` leaves a grandchild with the parent's stdout: it writes after
  // cmd.exe has exited (after 'exit'), or keeps the pipe without writing.
  const run = (inner: string): Promise<{ out: string; ms: number }> => new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(`${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\cmd.exe`,
      [`/d /s /c "echo first & start /b cmd /d /c "${inner}""`],
      { windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (t: string) => { out += t; });
    whenOutputDone(child, () => resolve({ out, ms: Date.now() - started }), 2000);
  });

  it('output written after exit is kept', async () => {
    const r = await run('ping -n 2 127.0.0.1 >nul & echo late');
    expect(r.out).toMatch(/first[\s\S]*late/);
  }, 20_000);

  it('a grandchild that keeps the pipe does not hold the answer past the grace time', async () => {
    const r = await run('ping -n 7 127.0.0.1 >nul');
    expect(r.out).toMatch(/first/);
    expect(r.ms).toBeLessThan(4500);
  }, 20_000);
});
