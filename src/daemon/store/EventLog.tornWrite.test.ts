// A line cut short on disk (a write that stopped partway, then failed, as on
// a full disk) must not swallow the next event, and neither must a file
// left ending mid-line by a crash.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 'tear': the next write puts 5 bytes on disk, the one after fails. */
const plan = { mode: 'normal' as 'normal' | 'tear' | 'fail' };

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeSync: (fd: number, buf: Buffer, off = 0, len = buf.length - off) => {
      if (plan.mode === 'tear') { plan.mode = 'fail'; return fs.writeSync(fd, buf, off, Math.min(len, 5)); }
      if (plan.mode === 'fail') { plan.mode = 'normal'; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
      return fs.writeSync(fd, buf, off, len);
    },
  };
});

const { EventLog } = await import('./EventLog.js');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-eventlog-torn-')); plan.mode = 'normal'; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const data = (log: ReturnType<typeof EventLog.open>): unknown[] => [...log.readFrom(1)].map((e) => e.payload['data']);

describe('EventLog after a line cut short', () => {
  it('starts the next event on a new line once the disk takes writes again', () => {
    const log = EventLog.open(root, 's1');
    expect(log.tryWrite({ ts: 1, kind: 'output', payload: { data: 'first' } }).error).toBeNull();
    plan.mode = 'tear';
    expect(log.tryWrite({ ts: 2, kind: 'output', payload: { data: 'torn' } }).error).toBeNull(); // tried again
    expect(log.tryWrite({ ts: 3, kind: 'output', payload: { data: 'third' } }).error).toBeNull();
    expect(log.tryWrite({ ts: 4, kind: 'output', payload: { data: 'fourth' } }).error).toBeNull();
    log.close();
    expect(data(EventLog.open(root, 's1'))).toEqual(['first', 'torn', 'third', 'fourth']);
  });

  it('does the same for a file that already ends mid-line', () => {
    mkdirSync(join(root, 's2'), { recursive: true });
    const file = join(root, 's2', 'events.ndjson');
    appendFileSync(file, '{"seq":1,"ts":1,"kind":"output","payload":{"data":"old"}}\n{"seq":2,"ts":2,"ki');
    const log = EventLog.open(root, 's2');
    expect(log.tryWrite({ ts: 3, kind: 'output', payload: { data: 'new' } }).error).toBeNull();
    log.close();
    expect(readFileSync(file, 'utf8').endsWith('"ki\n')).toBe(false);
    expect(data(EventLog.open(root, 's2'))).toEqual(['old', 'new']);
  });
});
