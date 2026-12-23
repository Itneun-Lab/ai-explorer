import { describe, expect, it } from 'vitest';
import { WheelScroller } from './wheelScroll';

function scroller() {
  let t = 0;
  const s = new WheelScroller(() => t);
  return { s, at: (ms: number) => { t = ms; } };
}
const notch = (dir = 1) => ({ deltaY: 100 * dir, deltaMode: 0, altKey: false });

describe('WheelScroller', () => {
  it('slow notches average 2.5 lines each (2, 3, 2, 3…)', () => {
    const { s, at } = scroller();
    const out: number[] = [];
    for (let i = 0; i < 4; i++) { at(i * 200); out.push(s.lines(notch(), 30)); }
    expect(out).toEqual([2, 3, 2, 3]);
  });

  it('damps a fast spin: notches < 40ms apart move 60% as far', () => {
    const slow = scroller(); const fast = scroller();
    let slowTotal = 0, fastTotal = 0;
    for (let i = 0; i < 10; i++) {
      slow.at(i * 200); slowTotal += slow.s.lines(notch(), 30);
      fast.at(i * 10);  fastTotal += fast.s.lines(notch(), 30);
    }
    expect(slowTotal).toBe(25);
    expect(fastTotal).toBeLessThan(slowTotal);
    expect(fastTotal).toBeGreaterThanOrEqual(15);
  });

  it('small touchpad deltas scroll proportionally and are not damped', () => {
    const { s, at } = scroller();
    let total = 0;
    for (let i = 0; i < 20; i++) { at(i * 8); total += s.lines({ deltaY: 10, deltaMode: 0, altKey: false }, 30); }
    expect(total).toBe(5); // 200px ≙ 2 notches ≙ 5 lines
  });

  it('Alt + wheel pages by one screen minus a line', () => {
    const { s } = scroller();
    expect(s.lines({ deltaY: -100, deltaMode: 0, altKey: true }, 30)).toBe(-29);
  });

  it('reversing direction drops the leftover fraction', () => {
    const { s, at } = scroller();
    at(0); expect(s.lines(notch(1), 30)).toBe(2);    // 0.5 left over downward
    at(300); expect(s.lines(notch(-1), 30)).toBe(-2); // not -3: fraction reset
  });

  it('line-mode deltas (Windows reports 3 per notch) map to 2.5 lines', () => {
    const { s, at } = scroller();
    at(0); const a = s.lines({ deltaY: 3, deltaMode: 1, altKey: false }, 30);
    at(300); const b = s.lines({ deltaY: 3, deltaMode: 1, altKey: false }, 30);
    expect(a + b).toBe(5);
  });
});
