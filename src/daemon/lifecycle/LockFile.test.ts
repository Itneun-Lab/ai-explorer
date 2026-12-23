import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCK_STALE_MS, LockFile, type LockData } from './LockFile.js';

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-lock-'));
  lockPath = join(dir, 'daemon.lock');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('LockFile.inspect', () => {
  it('reports "clean" when no file exists', () => {
    expect(LockFile.inspect(lockPath, () => false)).toEqual({ state: 'clean' });
  });

  it('reports "alive" when file exists and PID is alive', () => {
    writeFileSync(lockPath, JSON.stringify({
      pid: 1234, startedAt: 1, heartbeatAt: 2, version: 'v',
    } satisfies LockData));
    const result = LockFile.inspect(lockPath, (pid) => pid === 1234, () => 2 + 5000);
    expect(result.state).toBe('alive');
    if (result.state === 'alive') {
      expect(result.data.pid).toBe(1234);
    }
  });

  it('reports "dirty" when file exists but PID is dead', () => {
    writeFileSync(lockPath, JSON.stringify({
      pid: 9999, startedAt: 100, heartbeatAt: 200, version: 'v',
    } satisfies LockData));
    const result = LockFile.inspect(lockPath, () => false);
    expect(result.state).toBe('dirty');
    if (result.state === 'dirty' && result.data) {
      expect(result.data.heartbeatAt).toBe(200);
    }
  });

  it('reports "stale" when the PID runs but the heartbeat is far off (reused PID, or sleep / clock change)', () => {
    const data = { pid: 4, startedAt: 100, heartbeatAt: 200, version: 'v' } satisfies LockData;
    writeFileSync(lockPath, JSON.stringify(data));
    expect(LockFile.inspect(lockPath, () => true, () => 200 + LOCK_STALE_MS + 1)).toEqual({ state: 'stale', data });
    // The clock moved back: the heartbeat is in the future.
    expect(LockFile.inspect(lockPath, () => true, () => 200 - LOCK_STALE_MS - 1)).toEqual({ state: 'stale', data });
  });

  it('reports "dirty" when the lock names our own PID (its owner is gone)', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: 4321, startedAt: 1, heartbeatAt: 2, version: 'v' } satisfies LockData));
    expect(LockFile.inspect(lockPath, () => true, () => 2, 4321).state).toBe('dirty');
  });

  it('reports "dirty" without data for a lock that is not one (no usable pid or heartbeat)', () => {
    const bad: unknown[] = [
      null, [], 5, 'x',
      { pid: 'x', startedAt: 1, heartbeatAt: 1, version: 'v' },
      { pid: 1.5, startedAt: 1, heartbeatAt: 1, version: 'v' },
      { pid: 7, startedAt: 1, heartbeatAt: 'soon', version: 'v' },
      { pid: 7, startedAt: 1, version: 'v' },
    ];
    for (const b of bad) {
      writeFileSync(lockPath, JSON.stringify(b));
      expect(LockFile.inspect(lockPath, () => true, () => 1)).toEqual({ state: 'dirty', data: null });
    }
  });

  it('reports "dirty" when file is present but malformed (treat as crash)', () => {
    writeFileSync(lockPath, '{garbage');
    const result = LockFile.inspect(lockPath, () => true);
    expect(result.state).toBe('dirty');
  });
});

describe('LockFile.settle', () => {
  const stale = { pid: 4, startedAt: 100, heartbeatAt: 200, version: 'v' } satisfies LockData;
  const later = 200 + LOCK_STALE_MS + 1;

  it('passes clean, alive and dirty through without waiting', async () => {
    let slept = 0;
    const sleep = async (): Promise<void> => { slept++; };
    expect((await LockFile.settle(lockPath, 10, sleep, () => true, () => later)).state).toBe('clean');
    writeFileSync(lockPath, JSON.stringify({ ...stale, heartbeatAt: later }));
    expect((await LockFile.settle(lockPath, 10, sleep, () => true, () => later)).state).toBe('alive');
    writeFileSync(lockPath, JSON.stringify(stale));
    expect((await LockFile.settle(lockPath, 10, sleep, () => false, () => later)).state).toBe('dirty');
    expect(slept).toBe(0);
  });

  it('a stale lock whose owner writes a heartbeat while we wait is alive (it was asleep)', async () => {
    writeFileSync(lockPath, JSON.stringify(stale));
    const sleep = async (): Promise<void> => {
      writeFileSync(lockPath, JSON.stringify({ ...stale, heartbeatAt: later }));
    };
    const r = await LockFile.settle(lockPath, 6500, sleep, () => true, () => later);
    expect(r.state).toBe('alive');
  });

  it('a stale lock that stays stale is dirty (the PID was reused)', async () => {
    writeFileSync(lockPath, JSON.stringify(stale));
    let waited = 0;
    const sleep = async (ms: number): Promise<void> => { waited = ms; };
    const r = await LockFile.settle(lockPath, 6500, sleep, () => true, () => later);
    expect(r).toEqual({ state: 'dirty', data: stale });
    expect(waited).toBe(6500);
  });
});

describe('LockFile.acquire / heartbeat / release', () => {
  it('writes the lock file on acquire', () => {
    LockFile.acquire(lockPath, { pid: 42, version: '3.0.0-dev.0' }, () => 1000);
    const data = JSON.parse(readFileSync(lockPath, 'utf8')) as LockData;
    expect(data.pid).toBe(42);
    expect(data.startedAt).toBe(1000);
    expect(data.heartbeatAt).toBe(1000);
    expect(data.version).toBe('3.0.0-dev.0');
  });

  it('updates only heartbeatAt on heartbeat', () => {
    LockFile.acquire(lockPath, { pid: 42, version: 'v' }, () => 1000);
    LockFile.heartbeat(lockPath, () => 2500);
    const data = JSON.parse(readFileSync(lockPath, 'utf8')) as LockData;
    expect(data.pid).toBe(42);
    expect(data.startedAt).toBe(1000);
    expect(data.heartbeatAt).toBe(2500);
  });

  it('heartbeat is a no-op if the lock file is missing', () => {
    expect(() => LockFile.heartbeat(lockPath, () => 9999)).not.toThrow();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('removes the file on release', () => {
    LockFile.acquire(lockPath, { pid: 42, version: 'v' }, () => 1);
    expect(existsSync(lockPath)).toBe(true);
    LockFile.release(lockPath);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('release is a no-op if the file is already gone', () => {
    expect(() => LockFile.release(lockPath)).not.toThrow();
  });
});
