// A handle that stopped working (the drive dropped out and came back) must be
// replaced, and a disk that keeps failing left alone for a moment at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const disk = { failOnce: false, full: false, writes: 0, opens: 0 };

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (path: string, flags: string) => { if (flags === 'a') disk.opens++; return fs.openSync(path, flags); },
    writeSync: (fd: number, buf: Buffer, off = 0, len = buf.length - off) => {
      disk.writes++;
      if (disk.full) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      if (disk.failOnce) { disk.failOnce = false; throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); }
      return fs.writeSync(fd, buf, off, len);
    },
  };
});

const { EventLog } = await import('./EventLog.js');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-eventlog-rec-')); Object.assign(disk, { failOnce: false, full: false, writes: 0, opens: 0 }); });
afterEach(async () => { vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });

const out = (data: string) => ({ ts: 1, kind: 'output' as const, payload: { data } });
const saved = (): unknown[] => { const l = EventLog.open(root, 's'); const r = [...l.readFrom(1)].map((e) => e.payload['data']); l.close(); return r; };

describe('EventLog recovery', () => {
  it('opens the file again when the old handle no longer works, losing nothing', () => {
    const log = EventLog.open(root, 's');
    log.write(out('a'));
    disk.failOnce = true;
    expect(log.tryWrite(out('b')).error).toBeNull();
    log.close();
    expect(disk.opens).toBe(2);
    expect(saved()).toEqual(['a', 'b']);
  });

  it('a full disk is tried once in a while, and saving goes on when there is room', () => {
    vi.useFakeTimers();
    const log = EventLog.open(root, 's');
    log.write(out('a'));
    disk.full = true; disk.writes = 0;
    for (let i = 0; i < 100; i++) expect(log.tryWrite(out('lost')).error?.message).toMatch(/ENOSPC/);
    expect(disk.writes).toBe(2); // the write and its one retry
    disk.full = false;
    vi.advanceTimersByTime(2_100);
    expect(log.tryWrite(out('b')).error).toBeNull();
    log.close();
    expect(saved()).toEqual(['a', 'b']);
  });
});
