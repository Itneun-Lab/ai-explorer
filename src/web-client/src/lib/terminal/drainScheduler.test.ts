import { describe, expect, it } from 'vitest';
import { drainWithBudget, yieldFrame } from './drainScheduler';

/**
 * The drain helper is the heart of the "no main-thread freeze" guarantee for
 * replay-end and visibility flushes. These tests pin its contract:
 *   1. Drains all data take() offers, in order, then exits.
 *   2. Stays synchronous (no yieldOnce call) as long as each slice stays
 *      under the wall-time budget.
 *   3. Yields exactly once the slice exceeds budget, then resets the slice
 *      timer and continues.
 *   4. Side-effects (onChunkWritten) fire after each write and before any
 *      following yield.
 * The injected clock + yield make this testable without RAF or xterm.
 */

interface Recorded {
  writes: string[];
  yields: number[];
  sideEffects: string[];
}

function makeDeps(chunks: string[], perWriteMs: number, recorded: Recorded, clock: { t: number }) {
  let i = 0;
  return {
    take: (_max: number): string | null => (i < chunks.length ? (chunks[i++] ?? null) : null),
    write: async (chunk: string): Promise<void> => {
      recorded.writes.push(chunk);
      clock.t += perWriteMs;
    },
    yieldOnce: async (): Promise<void> => {
      recorded.yields.push(clock.t);
    },
    now: (): number => clock.t,
  };
}

describe('drainWithBudget', () => {
  it('drains chunks in order then exits when take() returns null', async () => {
    const rec: Recorded = { writes: [], yields: [], sideEffects: [] };
    const clock = { t: 0 };
    await drainWithBudget(
      makeDeps(['a', 'b', 'c'], 5, rec, clock),
      { budgetMs: 40, maxChunkChars: 100 },
    );
    expect(rec.writes).toEqual(['a', 'b', 'c']);
  });

  it('does not yield when total wall time stays under budget', async () => {
    const rec: Recorded = { writes: [], yields: [], sideEffects: [] };
    const clock = { t: 0 };
    await drainWithBudget(
      makeDeps(['a', 'b', 'c'], 5, rec, clock), // 15ms total << 40ms budget
      { budgetMs: 40, maxChunkChars: 100 },
    );
    expect(rec.yields).toEqual([]);
  });

  it('yields after a slice exceeds budget and resets the slice timer', async () => {
    const rec: Recorded = { writes: [], yields: [], sideEffects: [] };
    const clock = { t: 0 };
    // Each chunk takes 30ms, budget is 40ms.
    //   write c1 → t=30, under budget, no yield
    //   write c2 → t=60, over budget, yield (yields=[60]), reset slice start
    //   write c3 → t=90, slice (90-60=30) under budget, no yield
    //   write c4 → t=120, slice (120-60=60) over budget, yield (yields=[60,120])
    await drainWithBudget(
      makeDeps(['c1', 'c2', 'c3', 'c4'], 30, rec, clock),
      { budgetMs: 40, maxChunkChars: 100 },
    );
    expect(rec.writes).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(rec.yields).toEqual([60, 120]);
  });

  it('runs onChunkWritten after each write and before any following yield', async () => {
    const rec: Recorded = { writes: [], yields: [], sideEffects: [] };
    const clock = { t: 0 };
    const events: string[] = [];
    const deps = makeDeps(['x', 'y'], 50, rec, clock);
    // Inject ordered logging via wrappers.
    await drainWithBudget(
      {
        take: deps.take,
        write: async (chunk) => { await deps.write(chunk); events.push(`write:${chunk}`); },
        yieldOnce: async () => { await deps.yieldOnce(); events.push('yield'); },
        now: deps.now,
      },
      {
        budgetMs: 40,
        maxChunkChars: 100,
        onChunkWritten: () => events.push('after-chunk'),
      },
    );
    // Each 50ms write exceeds 40ms budget → yield fires after each.
    expect(events).toEqual([
      'write:x', 'after-chunk', 'yield',
      'write:y', 'after-chunk', 'yield',
    ]);
  });

  it('exits immediately without writing or yielding when buffer is empty', async () => {
    const rec: Recorded = { writes: [], yields: [], sideEffects: [] };
    const clock = { t: 0 };
    await drainWithBudget(
      {
        take: () => null,
        write: async (c) => { rec.writes.push(c); },
        yieldOnce: async () => { rec.yields.push(clock.t); },
        now: () => clock.t,
      },
      { budgetMs: 40, maxChunkChars: 100 },
    );
    expect(rec.writes).toEqual([]);
    expect(rec.yields).toEqual([]);
  });
});

describe('yieldFrame', () => {
  it('resolves on the next frame', async () => {
    let fire: () => void = () => {};
    const p = yieldFrame(10_000, (cb) => { fire = cb; return 1; }, () => {});
    fire();
    await expect(p).resolves.toBeUndefined();
  });

  it('resolves after the fallback when no frame comes (hidden window)', async () => {
    let cancelled = -1;
    const p = yieldFrame(5, () => 7, (id) => { cancelled = id; });
    await expect(p).resolves.toBeUndefined();
    expect(cancelled).toBe(7);
  });
});
