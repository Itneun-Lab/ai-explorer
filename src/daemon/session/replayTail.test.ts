import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '../types/session.js';
import { replayTail, TerminalModeTracker } from './replayTail.js';

let seq = 0;
const out = (data: string): SessionEvent => ({ seq: ++seq, ts: seq, kind: 'output', payload: { data } });
const resize = (cols: number, rows: number): SessionEvent => ({ seq: ++seq, ts: seq, kind: 'resize', payload: { cols, rows } });
const outputText = (evs: SessionEvent[]): string =>
  evs.filter((e) => e.kind === 'output').map((e) => e.payload['data'] as string).join('');

describe('replayTail', () => {
  it('returns the whole log when it fits', () => {
    seq = 0;
    const log = [resize(80, 24), out('hello '), out('world')];
    expect(replayTail(log, 100)).toEqual(log);
  });

  it('keeps only the last output, bounded, with seqs still increasing', () => {
    seq = 0;
    const log = [resize(80, 24)];
    for (let i = 0; i < 1000; i++) log.push(out(`line ${String(i).padStart(4, '0')}\r\n`));
    const r = replayTail(log, 1000, 1000);
    const text = outputText(r);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text.endsWith('line 0999\r\n')).toBe(true);
    expect(text).not.toContain('line 0000');
    const seqs = r.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('restores the modes and size the skipped part left behind', () => {
    seq = 0;
    const log = [
      resize(80, 24),
      out('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b='), // TUI start
      resize(120, 40),
      out('x'.repeat(500)),
      out('\x1b[?1000l'), // mouse off later
      out('y'.repeat(500)),
      out('\x1b[2;30r'),
      out('z'.repeat(500)),
      out('TAIL'),
    ];
    const r = replayTail(log, 600, 600);
    // Last size before the cut comes first.
    expect(r[0]).toMatchObject({ kind: 'resize', payload: { cols: 120, rows: 40 } });
    const text = outputText(r);
    expect(text).toContain('\x1b[?1049h');
    expect(text).toContain('\x1b[?1000l');
    expect(text).not.toContain('\x1b[?1000h');
    expect(text).toContain('\x1b[?2004h');
    expect(text).toContain('\x1b=');
    expect(text).toContain('\x1b[2;30r');
    expect(text.endsWith('TAIL')).toBe(true);
    expect(text).not.toContain('x');
  });

  it('sees a mode sequence split across two output chunks', () => {
    const t = new TerminalModeTracker();
    t.feed('abc\x1b[?10');
    t.feed('49h def');
    expect(t.prefix()).toBe('\x1b[?1049h');
  });

  it('does not print the tail of an escape sequence cut in half', () => {
    seq = 0;
    const log = [out('a'.repeat(50)), out('\x1b[38;2;1;2;3'), out(';4mred\x1b[0m after')];
    const r = replayTail(log, 25, 25);
    const text = outputText(r);
    expect(text.startsWith(';4m')).toBe(false);
    expect(text).toBe('\x1b[0m after');
  });

  it('never drops the newest event even if it alone is too big', () => {
    seq = 0;
    const big = 'b'.repeat(5000);
    const r = replayTail([out('a'), out(big)], 100, 100);
    expect(outputText(r)).toBe(big);
  });

  // TUIs repaint only changed cells, so a status bar drawn before a plain cut
  // would come back half-missing. The cut moves back to a full redraw.
  it('moves the cut back to the last resize (the CLI redraws everything)', () => {
    seq = 0;
    const log = [
      resize(80, 24), out('\x1b[?1049h'), out('A'.repeat(300)),
      resize(100, 30), out('C'.repeat(300)), out('D'.repeat(300)),
    ];
    const r = replayTail(log, 500, 5000);
    expect(r[0]).toMatchObject({ kind: 'resize', payload: { cols: 100, rows: 30 } });
    const text = outputText(r);
    expect(text).toBe('\x1b[?1049h' + 'C'.repeat(300) + 'D'.repeat(300));
    expect(r.filter((e) => e.kind === 'resize')).toHaveLength(1);
  });

  it('moves the cut back to a screen clear', () => {
    seq = 0;
    const log = [resize(80, 24), out('old'.repeat(200)), out('\x1b[H\x1b[2Jfresh frame'), out('E'.repeat(400)), out('F'.repeat(400))];
    const text = outputText(replayTail(log, 500, 5000));
    expect(text.startsWith('\x1b[H\x1b[2Jfresh frame')).toBe(true);
    expect(text).not.toContain('old');
  });

  it('falls back to the plain tail when no redraw point is within reach', () => {
    seq = 0;
    const log = [resize(80, 24), out('G'.repeat(3000)), out('H'.repeat(400)), out('I'.repeat(400))];
    const r = replayTail(log, 500, 1000);
    expect(outputText(r)).toBe('I'.repeat(400));
    expect(r[0]).toMatchObject({ kind: 'resize' });
  });
});
