import { describe, expect, it, vi } from 'vitest';
import { createLogFile, teeConsole, type LogFs } from './appLog';

function memFs(initial: Record<string, string> = {}): LogFs & { files: Map<string, string>; fail: boolean } {
  const files = new Map(Object.entries(initial));
  const fs = {
    files,
    fail: false,
    mkdir: () => {},
    size: (p: string) => {
      const s = files.get(p);
      if (s === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return Buffer.byteLength(s, 'utf8');
    },
    append: (p: string, s: string) => {
      if (fs.fail) throw new Error('EIO');
      files.set(p, (files.get(p) ?? '') + s);
    },
    rename: (from: string, to: string) => {
      const s = files.get(from);
      if (s === undefined) throw new Error('ENOENT');
      files.set(to, s);
      files.delete(from);
    },
  };
  return fs;
}

const at = new Date(2026, 11, 4, 9, 5, 7, 42);

describe('createLogFile', () => {
  it('writes one line per call with the local time and level', () => {
    const fs = memFs();
    const log = createLogFile('C:\\cfg\\daemon.log', { fs, now: () => at });
    log.write('ERROR', '[ai-explorer] data folder unreachable');
    log.write('INFO', 'two\nlines');
    expect(fs.files.get('C:\\cfg\\daemon.log')).toBe(
      '2026-12-04 09:05:07.042 ERROR [ai-explorer] data folder unreachable\n'
      + '2026-12-04 09:05:07.042 INFO  two\n    lines\n',
    );
  });

  it('moves a full log to daemon.1.log and starts a new one', () => {
    const fs = memFs({ 'd.1.log': 'oldest\n' });
    const log = createLogFile('d.log', { fs, now: () => at, maxBytes: 100 });
    log.write('INFO', 'a'.repeat(40));
    log.write('INFO', 'b'.repeat(40));
    expect(fs.files.get('d.1.log')).toContain('a'.repeat(40));
    expect(fs.files.get('d.1.log')).not.toContain('oldest');
    expect(fs.files.get('d.log')).toContain('b'.repeat(40));
    expect(fs.files.get('d.log')).not.toContain('a'.repeat(40));
  });

  it('counts what an earlier run left in the file', () => {
    const fs = memFs({ 'd.log': 'x'.repeat(90) + '\n' });
    const log = createLogFile('d.log', { fs, now: () => at, maxBytes: 100 });
    log.write('INFO', 'next run');
    expect(fs.files.get('d.1.log')).toBe('x'.repeat(90) + '\n');
    expect(fs.files.get('d.log')).toContain('next run');
  });

  it('cuts a runaway line', () => {
    const fs = memFs();
    const log = createLogFile('d.log', { fs, now: () => at, maxLineChars: 20 });
    log.write('INFO', 'y'.repeat(50));
    expect(fs.files.get('d.log')).toContain('y'.repeat(20) + ' …(30 chars cut)\n');
  });

  it('never throws when the disk refuses, and writes again once it recovers', () => {
    const fs = memFs();
    const log = createLogFile('d.log', { fs, now: () => at });
    fs.fail = true;
    expect(() => log.write('ERROR', 'lost')).not.toThrow();
    fs.fail = false;
    log.write('INFO', 'kept');
    expect(fs.files.get('d.log')).toContain('kept');
    expect(fs.files.get('d.log')).not.toContain('lost');
  });
});

describe('teeConsole', () => {
  it('keeps printing and also hands each formatted message to the sink', () => {
    const printed: unknown[][] = [];
    const target = {
      log: (...a: unknown[]) => { printed.push(a); },
      info: (...a: unknown[]) => { printed.push(a); },
      warn: (...a: unknown[]) => { printed.push(a); },
      error: (...a: unknown[]) => { printed.push(a); },
    };
    const sink = { write: vi.fn() };
    const restore = teeConsole(target, sink);
    target.error('[x] %s failed', 'probe', 3);
    target.log('[y] plain');
    target.warn('careful');
    expect(printed).toEqual([['[x] %s failed', 'probe', 3], ['[y] plain'], ['careful']]);
    expect(sink.write.mock.calls).toEqual([['ERROR', '[x] probe failed 3'], ['INFO', '[y] plain'], ['WARN', 'careful']]);
    restore();
    target.error('after');
    expect(sink.write).toHaveBeenCalledTimes(3);
  });

  it('a sink that throws does not break the console call', () => {
    const target = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const orig = target.error;
    teeConsole(target, { write: () => { throw new Error('boom'); } });
    expect(() => target.error('still printed')).not.toThrow();
    expect(orig).toHaveBeenCalledWith('still printed');
  });
});
