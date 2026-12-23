/**
 * Wheel → scrollback lines for the normal screen buffer.
 *
 * The previous handler scrolled a fixed 3 lines per wheel *event*. Input
 * devices differ wildly in how many events one gesture produces — a notched
 * wheel sends one event per click, a free-spinning or high-resolution wheel
 * and touchpads send bursts of small deltas — so a quick flick multiplied into
 * dozens of lines while a slow turn felt sluggish. Here the distance follows
 * the actual delta, and a rapid burst of notch-sized events is damped.
 */

/** Lines per standard wheel notch (Chromium reports 100px). */
export const LINES_PER_NOTCH = 2.5;
const NOTCH_PX = 100;
/** Notch-sized events closer together than this count as "spinning fast". */
const FAST_INTERVAL_MS = 40;
/** Distance multiplier while spinning fast. */
const FAST_FACTOR = 0.6;

export interface WheelInput {
  deltaY: number;
  /** WheelEvent.deltaMode: 0 pixel, 1 line, 2 page. */
  deltaMode: number;
  altKey: boolean;
}

export class WheelScroller {
  private acc = 0;
  private lastNotchAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Whole lines to scroll for this event (signed; negative = up). */
  lines(ev: WheelInput, rows: number): number {
    if (ev.deltaY === 0) return 0;
    // Alt + wheel: page at a time (one screen minus a line of overlap).
    if (ev.altKey) {
      this.acc = 0;
      return Math.sign(ev.deltaY) * Math.max(1, rows - 1);
    }
    let lines: number;
    let notchLike: boolean;
    if (ev.deltaMode === 1) {
      // DOM_DELTA_LINE: Windows reports the system "lines per notch" (3).
      lines = (ev.deltaY / 3) * LINES_PER_NOTCH;
      notchLike = true;
    } else if (ev.deltaMode === 2) {
      lines = ev.deltaY * rows;
      notchLike = true;
    } else {
      lines = (ev.deltaY / NOTCH_PX) * LINES_PER_NOTCH;
      // Touchpads / smooth wheels send small deltas at display rate; only
      // notch-sized events take part in the fast-spin damping.
      notchLike = Math.abs(ev.deltaY) >= NOTCH_PX / 2;
    }
    if (notchLike) {
      const t = this.now();
      if (t - this.lastNotchAt < FAST_INTERVAL_MS) lines *= FAST_FACTOR;
      this.lastNotchAt = t;
    }
    // Reversing direction drops any leftover fraction from the other way.
    if (this.acc !== 0 && Math.sign(lines) !== Math.sign(this.acc)) this.acc = 0;
    this.acc += lines;
    const whole = Math.trunc(this.acc);
    this.acc -= whole;
    return whole;
  }
}
