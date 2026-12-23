import { describe, expect, it } from 'vitest';
import { createPageErrorLog, RateLimit } from './rendererGuard.js';

describe('RateLimit', () => {
  it('stops after max within the window and allows again later', () => {
    let t = 0;
    const l = new RateLimit(3, 60_000, () => t);
    expect([l.allow(), l.allow(), l.allow(), l.allow()]).toEqual([true, true, true, false]);
    t = 60_000;
    expect(l.allow()).toBe(true);
    l.reset();
    expect([l.allow(), l.allow(), l.allow(), l.allow()]).toEqual([true, true, true, false]);
  });
  it('a clock set back does not block for good', () => {
    let t = 1_000_000;
    const l = new RateLimit(1, 60_000, () => t);
    l.allow();
    t = 0;
    expect(l.allow()).toBe(true);
  });
});

describe('createPageErrorLog', () => {
  it('writes errors only, with the file and line, and counts what it dropped', () => {
    let t = 0;
    const got: string[] = [];
    const log = createPageErrorLog((l) => got.push(l), () => t);
    log('warning', 'w', 'app://ai-explorer/a.js', 1);
    log('error', 'Uncaught TypeError: x', 'app://ai-explorer/assets/index-1.js', 7);
    expect(got).toEqual(['[page] Uncaught TypeError: x (index-1.js:7)']);
    for (let i = 0; i < 50; i++) log('error', 'again', '', 0);
    expect(got).toHaveLength(20);
    t = 61_000;
    log('error', 'later', '', 0);
    expect(got.slice(20)).toEqual(['[page] (31 more errors not shown)', '[page] later']);
  });
});
