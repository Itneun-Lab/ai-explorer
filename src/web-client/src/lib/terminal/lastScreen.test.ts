import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HttpClient } from '../api/httpClient';
import { cachedLastScreen, fitLines, loadLastScreen, renderScreen } from './lastScreen';

const platform = vi.hoisted(() => ({ build: null as number | null }));
vi.mock('./platformInfo', async (orig) => ({
  ...(await orig<typeof import('./platformInfo')>()),
  getWindowsBuild: () => platform.build,
}));
afterEach(() => { platform.build = null; });

describe('renderScreen', () => {
  it('leaves the last screen, one string per row', async () => {
    const lines = await renderScreen(
      [{ cols: 20, rows: 3 }, { data: 'one\r\ntwo\r\n\x1b[31mthree\x1b[0m 한글\r\nfour' }],
      { cols: 80, rows: 24 },
    );
    expect(lines).toEqual(['two', 'three 한글', 'four']);
  });

  it('applies each size before the output that follows it', async () => {
    // 10 columns: "abcdefghijkl" wraps; then the screen grows and pulls the
    // first line back from scrollback, like the real tab.
    const lines = await renderScreen(
      [{ cols: 10, rows: 2 }, { data: 'top\r\nabcdefghijkl' }, { cols: 10, rows: 3 }],
      { cols: 80, rows: 24 },
    );
    expect(lines).toEqual(['top', 'abcdefghij', 'kl']);
  });

  it('uses the fallback size when the steps start with output', async () => {
    const lines = await renderScreen([{ data: 'x' }], { cols: 30, rows: 2 });
    expect(lines).toEqual(['x', '']);
  });

  // A full-screen CLI in a tab that was in a smaller slot (spawn 120x30, slot
  // 83x23), then in a bigger one: the picture keeps its rows in order and
  // without lines the alternate screen scrolled away (altScreenCapacity.ts).
  it.each([[null], [26100]])('keeps a full-screen CLI\'s rows in order after a shrink, Windows build %s', async (build) => {
    platform.build = build;
    let out = '\x1b[?1049h';
    for (let i = 1; i <= 40; i++) out += String(i) + (i < 40 ? '\r\n' : '');
    const lines = await renderScreen(
      [{ cols: 120, rows: 30 }, { cols: 83, rows: 23 }, { data: out }, { cols: 83, rows: 49 }],
      { cols: 80, rows: 24 },
    );
    expect(lines.slice(0, 23)).toEqual(Array.from({ length: 23 }, (_, i) => String(18 + i)));
    expect(lines.slice(23).every((l) => l === '')).toBe(true);
  });
});

describe('loadLastScreen', () => {
  const clientWith = (steps: unknown) =>
    ({ getLastScreen: vi.fn(async () => steps) }) as unknown as HttpClient & { getLastScreen: ReturnType<typeof vi.fn> };

  it('caches a screen so it shows at once next time', async () => {
    const c = clientWith([{ cols: 10, rows: 1 }, { data: 'hi' }]);
    expect(await loadLastScreen('s-cache', { cols: 10, rows: 1 }, c)).toEqual(['hi']);
    expect(cachedLastScreen('s-cache')).toEqual(['hi']);
    await loadLastScreen('s-cache', { cols: 10, rows: 1 }, c);
    expect(c.getLastScreen).toHaveBeenCalledTimes(1);
  });

  it('gives null, uncached, when the log is gone or shows nothing', async () => {
    const gone = clientWith([]);
    expect(await loadLastScreen('s-gone', { cols: 10, rows: 1 }, gone)).toBeNull();
    expect(cachedLastScreen('s-gone')).toBeNull();
    const blank = clientWith([{ cols: 10, rows: 2 }, { data: '\x1b[2J\x1b[H' }]);
    expect(await loadLastScreen('s-blank', { cols: 10, rows: 2 }, blank)).toBeNull();
  });
});

describe('fitLines', () => {
  it('drops trailing blank rows, then the oldest rows', () => {
    expect(fitLines(['a', 'b', '', ' '], 10)).toEqual(['a', 'b']);
    expect(fitLines(['a', 'b', 'c', 'd', ''], 2)).toEqual(['c', 'd']);
    expect(fitLines(['a', '', 'b', ''], 3)).toEqual(['a', '', 'b']);
  });
});
