import { describe, expect, it } from 'vitest';
import { WorkStateStore } from './workStateStore.svelte';

describe('WorkStateStore', () => {
  it('takes the full list on connect without reporting changes', () => {
    const s = new WorkStateStore();
    const changes = s.apply({ full: true, items: [{ id: 'a', state: 'working', since: 1 }, { id: 'b', state: 'done', since: 2 }] });
    expect(changes).toEqual([]);
    expect(s.tracked('a')).toBe(true);
    expect(s.get('b')).toEqual({ state: 'done', since: 2 });
    expect(s.mark('a')).toBe('working');
    // A finish from before the connection is history: no ✓ until it is news.
    expect(s.mark('b')).toBeNull();
  });

  it('reports each change with the state before it', () => {
    const s = new WorkStateStore();
    s.apply({ full: true, items: [{ id: 'a', state: 'idle', since: 1 }] });
    const changes = s.apply({ items: [{ id: 'a', state: 'working', since: 5 }] });
    expect(changes).toEqual([{ id: 'a', prev: { state: 'idle', since: 1 }, next: { state: 'working', since: 5 } }]);
  });

  it('shows ✓ / ! only while unseen', () => {
    const s = new WorkStateStore();
    s.apply({ items: [{ id: 'a', state: 'done', since: 5, runMs: 4000 }] });
    expect(s.mark('a')).toBeNull();
    s.markUnseen('a');
    expect(s.mark('a')).toBe('done');
    expect(s.unseenIds()).toEqual(['a']);
    s.markSeen('a');
    expect(s.mark('a')).toBeNull();
    s.apply({ items: [{ id: 'a', state: 'input', since: 9 }] });
    s.markUnseen('a');
    expect(s.mark('a')).toBe('input');
  });

  it('clears unseen when the tab works again or goes idle', () => {
    const s = new WorkStateStore();
    s.apply({ items: [{ id: 'a', state: 'done', since: 5 }] });
    s.markUnseen('a');
    s.apply({ items: [{ id: 'a', state: 'working', since: 6 }] });
    expect(s.isUnseen('a')).toBe(false);
    s.apply({ items: [{ id: 'a', state: 'done', since: 7 }] });
    s.markUnseen('a');
    s.apply({ items: [{ id: 'a', state: 'idle', since: 8 }] });
    expect(s.isUnseen('a')).toBe(false);
  });

  it('forgets a tab that is gone', () => {
    const s = new WorkStateStore();
    s.apply({ items: [{ id: 'a', state: 'done', since: 5 }] });
    s.markUnseen('a');
    const changes = s.apply({ items: [{ id: 'a', gone: true }] });
    expect(changes).toEqual([{ id: 'a', prev: { state: 'done', since: 5 }, next: null }]);
    expect(s.tracked('a')).toBe(false);
    expect(s.isUnseen('a')).toBe(false);
  });

  it('keeps unseen across a reconnect only for tabs still finished', () => {
    const s = new WorkStateStore();
    s.apply({ items: [{ id: 'a', state: 'done', since: 5 }, { id: 'b', state: 'done', since: 5 }] });
    s.markUnseen('a');
    s.markUnseen('b');
    s.apply({ full: true, items: [{ id: 'a', state: 'done', since: 5 }, { id: 'b', state: 'working', since: 9 }] });
    expect(s.isUnseen('a')).toBe(true);
    expect(s.isUnseen('b')).toBe(false);
  });
});
