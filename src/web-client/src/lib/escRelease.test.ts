import { describe, it, expect, vi } from 'vitest';
import { onEscRelease } from './escRelease';

const key = (type: string, k: string): void => { window.dispatchEvent(new KeyboardEvent(type, { key: k })); };

describe('onEscRelease', () => {
  it('runs once, when Esc is released (held-key repeats do nothing)', () => {
    const back = vi.fn();
    onEscRelease(back);
    key('keydown', 'Escape'); key('keydown', 'Escape');
    key('keyup', 'a');
    expect(back).not.toHaveBeenCalled();
    key('keyup', 'Escape');
    key('keyup', 'Escape');
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('a click before the release cancels it; a key typed before it does not', () => {
    const back = vi.fn();
    onEscRelease(back);
    window.dispatchEvent(new Event('pointerdown'));
    key('keyup', 'Escape');
    expect(back).not.toHaveBeenCalled();
    onEscRelease(back);
    key('keydown', 'x');
    key('keyup', 'Escape');
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('leaving the window before the release cancels it', () => {
    const back = vi.fn();
    onEscRelease(back);
    window.dispatchEvent(new Event('blur'));
    key('keyup', 'Escape');
    expect(back).not.toHaveBeenCalled();
  });
});
