import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog, readLogTail } from './EventLog.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-events-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('EventLog writer', () => {
  it('appends one NDJSON line per event, with monotonic seq', () => {
    const log = EventLog.open(root, 'sess-1');
    log.write({ ts: 100, kind: 'spawn', payload: { cwd: 'X', cols: 80, rows: 24 } });
    log.write({ ts: 101, kind: 'output', payload: { data: 'hi' } });
    log.close();

    const file = join(root, 'sess-1', 'events.ndjson');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!);
    const second = JSON.parse(lines[1]!);
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(first.kind).toBe('spawn');
    expect(second.payload.data).toBe('hi');
  });

  it('retries a persistently-unopenable folder, consumes backoff, then throws', () => {
    // A plain file where the session directory should be makes mkdirSync fail
    // every attempt — stands in for a folder that stays locked. open() should
    // retry (spending backoff) and finally throw rather than hang.
    writeFileSync(join(root, 'sess-blocked'), 'x');
    const t0 = Date.now();
    expect(() =>
      EventLog.open(root, 'sess-blocked', { openRetries: 3, openRetryDelayMs: 15 }),
    ).toThrow();
    // 3 attempts → 2 backoff gaps of ~15ms each were spent before giving up.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(20);
  });

  it('seq persists across reopen of the same session directory', () => {
    EventLog.open(root, 'sess-1').write({ ts: 1, kind: 'output', payload: { data: 'a' } });
    EventLog.open(root, 'sess-1').write({ ts: 2, kind: 'output', payload: { data: 'b' } });
    const file = join(root, 'sess-1', 'events.ndjson');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(JSON.parse(lines[0]!).seq).toBe(1);
    expect(JSON.parse(lines[1]!).seq).toBe(2);
  });

  it('rotates to events-2.ndjson when the active file exceeds the threshold', () => {
    const log = EventLog.open(root, 'sess-1', { rotateBytes: 200 });
    const chunk = 'x'.repeat(120);
    log.write({ ts: 1, kind: 'output', payload: { data: chunk } });
    log.write({ ts: 2, kind: 'output', payload: { data: chunk } });
    log.write({ ts: 3, kind: 'output', payload: { data: chunk } });
    log.close();
    const files = readdirSync(join(root, 'sess-1')).sort();
    expect(files).toContain('events.ndjson');
    expect(files).toContain('events-2.ndjson');
  });
});

describe('EventLog.tryWrite (a log that cannot be written)', () => {
  it('returns the error with a numbered event instead of throwing, and keeps counting', () => {
    const log = EventLog.open(root, 'sess-1');
    log.write({ ts: 1, kind: 'output', payload: { data: 'a' } });
    // The folder goes and can't be made again (a file has its name), as on a
    // dropped drive: the old handle fails, and so does opening a new one.
    log.close();
    rmSync(join(root, 'sess-1'), { recursive: true });
    writeFileSync(join(root, 'sess-1'), '');
    const r = log.tryWrite({ ts: 2, kind: 'output', payload: { data: 'b' } });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.event).toMatchObject({ seq: 2, kind: 'output', payload: { data: 'b' } });
    expect(() => log.write({ ts: 3, kind: 'output', payload: { data: 'c' } })).toThrow();
    expect(log.tryWrite({ ts: 4, kind: 'output', payload: { data: 'd' } }).event.seq).toBe(4);
  });
});

describe('EventLog reader', () => {
  it('readFrom yields events with seq >= fromSeq', () => {
    const log = EventLog.open(root, 'sess-1');
    log.write({ ts: 1, kind: 'output', payload: { data: 'a' } });
    log.write({ ts: 2, kind: 'output', payload: { data: 'b' } });
    log.write({ ts: 3, kind: 'input',  payload: { data: '\r' } });
    log.close();

    const reader = EventLog.open(root, 'sess-1');
    const collected = [...reader.readFrom(2)];
    expect(collected.map((e) => e.seq)).toEqual([2, 3]);
    expect(collected[0]?.payload.data).toBe('b');
    reader.close();
  });

  it('readFrom returns empty iterable when fromSeq is past lastSeq', () => {
    const log = EventLog.open(root, 'sess-1');
    log.write({ ts: 1, kind: 'output', payload: { data: 'a' } });
    log.close();
    const reader = EventLog.open(root, 'sess-1');
    expect([...reader.readFrom(99)]).toEqual([]);
    reader.close();
  });

  it('tailOutput returns concatenated output data, bounded by maxBytes', () => {
    const log = EventLog.open(root, 'sess-1');
    log.write({ ts: 1, kind: 'output', payload: { data: 'AAAA' } });
    log.write({ ts: 2, kind: 'output', payload: { data: 'BBBB' } });
    log.write({ ts: 3, kind: 'input',  payload: { data: 'ignore me' } });
    log.write({ ts: 4, kind: 'output', payload: { data: 'CCCC' } });
    log.close();
    const reader = EventLog.open(root, 'sess-1');
    expect(reader.tailOutput(1024)).toBe('AAAABBBBCCCC');
    // maxBytes only keeps the most recent N bytes of concatenated output
    expect(reader.tailOutput(8)).toBe('BBBBCCCC');
    expect(reader.tailOutput(2)).toBe('CC');
    reader.close();
  });
});

describe('readLogTail (a closed tab\'s last screen)', () => {
  const write = (n: number, opts = {}): void => {
    const log = EventLog.open(root, 'sess-t', opts);
    for (let i = 1; i <= n; i++) log.write({ ts: i, kind: 'output', payload: { data: `line ${i} ${'x'.repeat(40)}` } });
    log.close();
  };

  it('reads the whole log when it fits the window', () => {
    write(5);
    const t = readLogTail(join(root, 'sess-t'), 1 << 20);
    expect(t.complete).toBe(true);
    expect(t.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps only the end and drops the line the window cuts into', () => {
    write(50);
    const t = readLogTail(join(root, 'sess-t'), 1000);
    expect(t.complete).toBe(false);
    const seqs = t.events.map((e) => e.seq);
    expect(seqs.at(-1)).toBe(50);
    expect(seqs.length).toBeGreaterThan(3);
    expect(seqs.length).toBeLessThan(50);
    // contiguous: no half-parsed event in front
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
  });

  it('continues into the previous file right after a rotation', () => {
    write(6, { rotateBytes: 300 });
    const dir = join(root, 'sess-t');
    expect(readdirSync(dir).length).toBeGreaterThan(1);
    const t = readLogTail(dir, 1 << 20);
    expect(t.complete).toBe(true);
    expect(t.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('gives nothing for a missing folder and does not create it', () => {
    const dir = join(root, 'sess-gone');
    expect(readLogTail(dir, 1000)).toEqual({ events: [], complete: true });
    expect(readdirSync(root)).not.toContain('sess-gone');
  });
});
