import { describe, expect, it } from 'vitest';
import { FontFitter, fitFont, MAX_FONT, MIN_FONT } from './fitFont';

describe('fitFont', () => {
  it('grows to fill the tighter axis, rounded down to 0.5 px', () => {
    // 100 cols at 13 px ≈ 720 px wide, 30 rows ≈ 430 px tall; room 1200×900 → width is tighter.
    expect(fitFont(13, 720, 430, 1200, 900)).toBe(21.5);
    // Same screen in a short room: the rows decide, so the prompt stays in view.
    expect(fitFont(13, 720, 430, 1200, 600)).toBe(18);
  });

  it('never goes below the phone size (a narrow screen scrolls sideways)', () => {
    expect(fitFont(13, 720, 430, 360, 600)).toBe(MIN_FONT);
  });

  it('caps a small PC pane in a big room', () => {
    expect(fitFont(13, 300, 200, 3000, 2000)).toBe(MAX_FONT);
  });

  it('shrinks back after an overshoot', () => {
    expect(fitFont(22, 1230, 700, 1200, 900)).toBe(21);
  });

  it('keeps the font when nothing can be measured (offscreen, not laid out)', () => {
    expect(fitFont(13, 0, 0, 1200, 900)).toBe(13);
    expect(fitFont(16, 720, 430, -20, 900)).toBe(16);
  });
});

describe('FontFitter', () => {
  // 83×49 PC tab. Row height jumps 16 → 18 px going 13.5 → 14 (as in the VM),
  // so a guess from 13.5 overshoots and fitFont alone flips forever.
  const cols = 83;
  const rows = 49;
  const cellW = (f: number): number => Math.round(f * 0.6 * 100) / 100;
  const rowH = (f: number): number => (f < 14 ? 16 : 18) + Math.max(0, Math.floor((f - 14) * 1.2));
  const screen = (f: number): [number, number] => [cols * cellW(f), rows * rowH(f)];
  const room: [number, number] = [2000, 850];

  function settle(step: (font: number) => number, start: number, passes = 12): number[] {
    const seen = [start];
    let font = start;
    for (let i = 0; i < passes; i += 1) {
      font = step(font);
      seen.push(font);
    }
    return seen;
  }

  it('the plain fit flips between two fonts on this screen (the bug)', () => {
    const seen = settle((f) => fitFont(f, ...screen(f), ...room), 13);
    expect(new Set(seen.slice(-4)).size).toBeGreaterThan(1);
  });

  it('settles on the largest font that fits and stays there', () => {
    const fitter = new FontFitter();
    const seen = settle((f) => fitter.next(f, ...screen(f), ...room, 'k'), 13);
    const last = seen[seen.length - 1] ?? 0;
    expect(seen.slice(-6).every((f) => f === last)).toBe(true);
    const [, h] = screen(last);
    expect(h).toBeLessThanOrEqual(room[1]);
    expect(last).toBeGreaterThanOrEqual(MIN_FONT);
  });

  it('forgets the ceiling when the room or the screen size changes', () => {
    const fitter = new FontFitter();
    expect(fitter.next(20, 1000, 1000, 900, 900, 'a')).toBeLessThan(20);
    // Same key: may not grow back to 20.
    expect(fitter.next(18, 900, 900, 1200, 1200, 'a')).toBe(19.5);
    // New key (window got bigger): free to grow again.
    expect(fitter.next(18, 900, 900, 1200, 1200, 'b')).toBe(24);
  });
});
