import { describe, expect, it, vi } from 'vitest';
import { MutationBus } from './mutationBus.js';

describe('MutationBus', () => {
  it('tells every listener, and stops when one unsubscribes', () => {
    const bus = new MutationBus();
    const a = vi.fn();
    const b = vi.fn();
    const offA = bus.onChange(a);
    bus.onChange(b);
    bus.emit();
    offA();
    bus.emit();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('a listener that throws does not stop the others', () => {
    const bus = new MutationBus();
    const after = vi.fn();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    bus.onChange(() => { throw new Error('boom'); });
    bus.onChange(after);
    bus.emit();
    expect(after).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('hold: what happens inside is announced once, after it ends', () => {
    const bus = new MutationBus();
    const log: string[] = [];
    bus.onChange(() => log.push('changed'));
    const result = bus.hold(() => {
      bus.emit();
      bus.emit();
      log.push('inside');
      return 42;
    });
    expect(result).toBe(42);
    expect(log).toEqual(['inside', 'changed']);
  });

  it('hold: nothing is sent when nothing changed, and a change() asks for one', () => {
    const bus = new MutationBus();
    const fn = vi.fn();
    bus.onChange(fn);
    bus.hold(() => undefined);
    expect(fn).not.toHaveBeenCalled();
    bus.hold((changed) => { changed(); });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('hold: nested holds send one change, when the outermost ends, and a throw still releases', () => {
    const bus = new MutationBus();
    const fn = vi.fn();
    bus.onChange(fn);
    bus.hold(() => {
      bus.hold(() => { bus.emit(); });
      expect(fn).not.toHaveBeenCalled();
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(() => bus.hold(() => { bus.emit(); throw new Error('x'); })).toThrow('x');
    expect(fn).toHaveBeenCalledTimes(2);
    bus.emit(); // not held any more
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
