import { describe, expect, it } from 'vitest';
import { Backoff } from './backoff';

describe('Backoff', () => {
  it('goes 3 s, 6, 12, 24, 48 and then stays at 60 s', () => {
    const b = new Backoff();
    expect([...Array(8)].map(() => b.next())).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000]);
  });

  it('starts over after reset', () => {
    const b = new Backoff();
    b.next(); b.next(); b.next();
    b.reset();
    expect(b.next()).toBe(3_000);
    expect(b.next()).toBe(6_000);
  });

  it('takes its own first wait and cap, and never passes the cap', () => {
    const b = new Backoff(100, 250);
    expect([b.next(), b.next(), b.next(), b.next()]).toEqual([100, 200, 250, 250]);
    expect(new Backoff(500, 200).next()).toBe(200);
  });
});
