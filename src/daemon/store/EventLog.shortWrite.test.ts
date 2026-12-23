// writeSync may report writing fewer bytes than asked. Simulated here by
// letting every call write at most 7 bytes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeSync: (fd: number, buf: Buffer, off = 0, len = buf.length - off) => fs.writeSync(fd, buf, off, Math.min(len, 7)),
  };
});

const { EventLog } = await import('./EventLog.js');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-eventlog-short-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('EventLog with short writes', () => {
  it('keeps writing until the whole line is on disk', () => {
    const log = EventLog.open(root, 's1');
    const data = '한글 output that is longer than seven bytes';
    expect(log.tryWrite({ ts: 1, kind: 'output', payload: { data } }).error).toBeNull();
    expect(log.tryWrite({ ts: 2, kind: 'output', payload: { data: 'second' } }).error).toBeNull();
    log.close();
    const back = [...EventLog.open(root, 's1').readFrom(1)].map((e) => e.payload['data']);
    expect(back).toEqual([data, 'second']);
  });
});
