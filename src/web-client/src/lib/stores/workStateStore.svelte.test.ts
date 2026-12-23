import { flushSync } from 'svelte';
import { describe, expect, it } from 'vitest';
import { WorkStateStore } from './workStateStore.svelte';

describe('WorkStateStore in an $effect', () => {
  it('a mark set on the shown tab is not cleared by the effect that shows it', () => {
    const s = new WorkStateStore();
    s.apply({ items: [{ id: 'a', state: 'done', since: 5 }] });
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => { runs++; s.markSeen('a'); });
    });
    flushSync();
    expect(runs).toBe(1);
    // The window lost focus while tab a (the active one) finished.
    s.markUnseen('a');
    flushSync();
    expect(runs).toBe(1);
    expect(s.mark('a')).toBe('done');
    stop();
  });
});
