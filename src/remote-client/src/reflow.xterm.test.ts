import { describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { reflow } from './reflow';

// xterm probes a canvas when its module loads; jsdom has none and logs noise.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

/** The real xterm buffer (no DOM needed to parse), to check the assumptions reflow makes. */
function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

describe('reflow over a real xterm buffer', () => {
  it('joins auto-wrapped rows and keeps the space at the boundary', async () => {
    const term = new Terminal({ cols: 6, rows: 4, allowProposedApi: true });
    await write(term, 'hello world\r\nnext');
    expect(reflow(term.buffer.active)).toBe('hello world\nnext');
    term.dispose();
  });

  it('does not join rows separated by a real line break', async () => {
    const term = new Terminal({ cols: 10, rows: 4 });
    await write(term, 'abc\r\ndef');
    expect(reflow(term.buffer.active)).toBe('abc\ndef');
    term.dispose();
  });

  it('drops the padding cell when a wide character wraps', async () => {
    const term = new Terminal({ cols: 5, rows: 4 });
    await write(term, '가나다라');
    expect(reflow(term.buffer.active)).toBe('가나다라');
    term.dispose();
  });
});
