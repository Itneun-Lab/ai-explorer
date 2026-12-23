import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { keepAltScreenWithoutScrollback } from '../../../../shared/altScreenCapacity';

// Same line-wrap option as TerminalInstance: with it, a grow keeps baseY.
const OPTIONS = { cols: 80, rows: 24, allowProposedApi: true, windowsPty: { backend: 'conpty' as const, buildNumber: 26100 } };

const write = (t: Terminal, s: string): Promise<void> => new Promise((done) => t.write(s, done));
const numbered = (n: number): string => Array.from({ length: n }, (_, i) => String(i + 1)).join('\r\n');
/** Screen row `y` as the renderer sees it (from baseY). */
const row = (t: Terminal, y: number): string => t.buffer.active.getLine(t.buffer.active.baseY + y)?.translateToString(true) ?? '';

/** A tab replayed into a new terminal: its sizes first (spawn 120x30, then its
 *  old 4-split slot 83x23), then the CLI's output enters the alternate screen
 *  and scrolls it; then the tab's new 2-split slot grows the rows.
 *  Returns the alternate screen's baseY after the scroll and after the grow. */
async function replayIntoBiggerSlot(t: Terminal): Promise<[number, number]> {
  t.resize(120, 30);
  t.resize(83, 23);
  await write(t, '\x1b[?1049h' + numbered(40));
  const afterScroll = t.buffer.active.baseY;
  t.resize(83, 49);
  await write(t, '');
  return [afterScroll, t.buffer.active.baseY];
}

describe('alternate screen capacity (xterm 6.0)', () => {
  it('xterm still gives the alternate screen scrollback after a shrink — drop the workaround once this fails', async () => {
    const t = new Terminal(OPTIONS);
    expect(t.buffer.active.type).toBe('normal');
    expect(await replayIntoBiggerSlot(t)).toEqual([7, 7]);
    t.dispose();
  });

  it('keeps the alternate screen without scrollback', async () => {
    const t = new Terminal(OPTIONS);
    keepAltScreenWithoutScrollback(t);
    expect(await replayIntoBiggerSlot(t)).toEqual([0, 0]);
    expect(t.buffer.active.type).toBe('alternate');
    // The 23 rows the CLI left, in order, then the rows the grow added.
    expect([row(t, 0), row(t, 22), row(t, 23), row(t, 48)]).toEqual(['18', '40', '', '']);
    t.dispose();
  });

  it('still lets xterm resize the alternate screen while it is shown', async () => {
    const t = new Terminal(OPTIONS);
    keepAltScreenWithoutScrollback(t);
    t.resize(83, 30);
    await write(t, '\x1b[?1049h' + numbered(40));
    t.resize(83, 15);
    t.resize(83, 49);
    await write(t, '');
    expect(t.buffer.active.baseY).toBe(0);
    expect(t.buffer.active.length).toBe(49);
    t.dispose();
  });

  it('every time the alternate screen is entered, also after leaving it and shrinking again', async () => {
    const t = new Terminal(OPTIONS);
    keepAltScreenWithoutScrollback(t);
    await write(t, '\x1b[?1049h\x1b[?1049l');
    t.resize(83, 60);
    t.resize(83, 20);
    await write(t, '\x1b[?1049h' + 'x\r\n'.repeat(80));
    expect(t.buffer.active.type).toBe('alternate');
    expect(t.buffer.active.baseY).toBe(0);
    expect(t.buffer.active.length).toBe(20);
    t.dispose();
  });

  it('leaves the normal screen\'s scrollback alone', async () => {
    const t = new Terminal({ ...OPTIONS, scrollback: 100 });
    keepAltScreenWithoutScrollback(t);
    await write(t, 'x\r\n'.repeat(60));
    const before = t.buffer.active.baseY;
    expect(before).toBeGreaterThan(0);
    await write(t, '\x1b[?1049h\x1b[?1049l');
    expect(t.buffer.active.type).toBe('normal');
    expect(t.buffer.active.baseY).toBe(before);
    t.dispose();
  });

  it('is a no-op on a terminal without xterm internals', () => {
    let listener: ((b: { type: string }) => void) | null = null;
    const fake = { rows: 10, buffer: { onBufferChange: (cb: (b: { type: string }) => void) => { listener = cb; return { dispose() {} }; } } };
    keepAltScreenWithoutScrollback(fake);
    expect(() => listener!({ type: 'alternate' })).not.toThrow();
  });
});
