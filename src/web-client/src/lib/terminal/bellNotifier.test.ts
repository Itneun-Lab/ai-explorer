import { describe, expect, it, vi } from 'vitest';
import { BellNotifier, BELL_THROTTLE_MS } from './bellNotifier';

function make(opts: { inactive?: boolean } = {}) {
  const clock = { t: 100_000 };
  const notify = vi.fn();
  const notifier = new BellNotifier({
    now: () => clock.t,
    isWindowInactive: () => opts.inactive ?? true,
    notify,
  });
  return { notifier, notify, clock };
}

describe('BellNotifier', () => {
  it('notifies with the tab label when the window is inactive', () => {
    const { notifier, notify } = make({ inactive: true });
    expect(notifier.onBell('s1', 'auth-service')).toBe(true);
    expect(notify).toHaveBeenCalledWith("'auth-service' 탭이 알림을 보냈습니다");
  });

  it('stays silent while the window is focused', () => {
    const { notifier, notify } = make({ inactive: false });
    expect(notifier.onBell('s1', 'x')).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('throttles repeat bells from the same session', () => {
    const { notifier, notify, clock } = make();
    notifier.onBell('s1', 'x');
    clock.t += BELL_THROTTLE_MS - 1;
    expect(notifier.onBell('s1', 'x')).toBe(false);
    clock.t += 2;
    expect(notifier.onBell('s1', 'x')).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('throttles per session — another session may still notify immediately', () => {
    const { notifier, notify } = make();
    notifier.onBell('s1', 'x');
    expect(notifier.onBell('s2', 'y')).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('a bell suppressed by focus does not consume the throttle window', () => {
    let inactive = false;
    const notify = vi.fn();
    const notifier = new BellNotifier({ now: () => 0, isWindowInactive: () => inactive, notify });
    notifier.onBell('s1', 'x'); // focused → silent
    inactive = true;
    expect(notifier.onBell('s1', 'x')).toBe(true); // same instant, still notifies
  });
});
