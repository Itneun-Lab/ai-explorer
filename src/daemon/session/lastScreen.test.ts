import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { lastScreenSteps, screenSteps } from './lastScreen.js';

let seq = 0;
const ev = (kind: SessionEvent['kind'], payload: Record<string, unknown>): SessionEvent =>
  ({ seq: ++seq, ts: seq, kind, payload });
const out = (data: string): SessionEvent => ev('output', { data });

describe('screenSteps', () => {
  it('keeps sizes and output in order, joins output, drops input and exit', () => {
    const steps = screenSteps([
      ev('spawn', { cwd: 'X', cols: 80, rows: 24 }),
      out('a'), out('b'),
      ev('input', { data: 'ls\r' }),
      ev('resize', { cols: 100, rows: 30 }),
      out('c'),
      ev('exit', { code: 0 }),
    ]);
    expect(steps).toEqual([{ cols: 80, rows: 24 }, { data: 'ab' }, { cols: 100, rows: 30 }, { data: 'c' }]);
  });

  it('starts a long log at its end, at the size that end was written at', () => {
    const steps = screenSteps([
      ev('spawn', { cwd: 'X', cols: 80, rows: 24 }),
      out('x'.repeat(500)),
      ev('resize', { cols: 120, rows: 40 }),
      out('y'.repeat(500)),
      out('z'.repeat(50)),
    ], 100, 200);
    expect(steps[0]).toEqual({ cols: 120, rows: 40 });
    expect(steps.some((s) => 'data' in s && s.data.includes('x'))).toBe(false);
    expect(steps.at(-1)).toEqual({ data: 'z'.repeat(50) });
  });

  it('ignores a size without numbers', () => {
    expect(screenSteps([ev('resize', {}), out('a')])).toEqual([{ data: 'a' }]);
  });
});

describe('lastScreenSteps', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-lastscreen-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('reads further back until it knows the width the end was written at', () => {
    const log = EventLog.open(root, 'sess-w');
    log.write({ ts: 1, kind: 'spawn', payload: { cwd: 'X', cols: 90, rows: 20 } });
    for (let i = 0; i < 200; i++) log.write({ ts: 2 + i, kind: 'output', payload: { data: `row ${i}\r\n` } });
    log.close();
    const steps = lastScreenSteps(join(root, 'sess-w'), 500);
    expect(steps[0]).toEqual({ cols: 90, rows: 20 });
    expect(steps.at(-1)).toMatchObject({ data: expect.stringContaining('row 199') });
  });

  it('gives nothing for a log that is gone', () => {
    expect(lastScreenSteps(join(root, 'sess-none'))).toEqual([]);
  });
});
