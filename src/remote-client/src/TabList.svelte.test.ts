import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabList from './TabList.svelte';
import type { RemoteTab } from './types';

const NOW = new Date(2026, 11, 11, 15, 0, 0).getTime();

const tab = (id: string, over: Partial<RemoteTab> = {}): RemoteTab => ({
  id, name: id, tool: 'claude', ai: true, group: null, state: 'idle',
  canInstruct: true, canKeys: true, canEsc: true, reason: null, workAt: null, ...over,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

function show(tabs: RemoteTab[]): void {
  mounted = mount(TabList, { target: document.body, props: { tabs, loaded: true, selectedId: null } });
  flushSync();
}

const metaOf = (i: number): string => document.querySelectorAll('.meta')[i]?.textContent ?? '';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('TabList recent work time', () => {
  it('shows the tool alone when there is no work time', () => {
    show([tab('a')]);
    expect(metaOf(0)).toBe('claude');
  });

  it('shows how long a working tab has gone on and how long ago others stopped', () => {
    show([
      tab('a', { state: 'working', workAt: NOW - 5 * 60_000 }),
      tab('b', { state: 'done', workAt: NOW - 3 * 60_000 }),
      tab('c', { state: 'input', workAt: NOW - 30_000 }),
    ]);
    expect(metaOf(0)).toBe('claude · 5분째');
    expect(metaOf(1)).toBe('claude · 3분 전');
    expect(metaOf(2)).toBe('claude · 방금');
  });

  it('keeps the name on its own line', () => {
    show([tab('a', { name: 'api 서버', state: 'done', workAt: NOW - 60_000 })]);
    expect(document.querySelector('.name')?.textContent).toBe('api 서버');
  });

  it('re-reads the clock every 30 seconds and stops the timer on destroy', () => {
    show([tab('a', { state: 'done', workAt: NOW - 30_000 })]);
    expect(metaOf(0)).toBe('claude · 방금');
    vi.advanceTimersByTime(30_000);
    flushSync();
    expect(metaOf(0)).toBe('claude · 1분 전');
    unmount(mounted!);
    mounted = null;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('re-reads the clock when new tabs arrive, without waiting for the timer', () => {
    const props = $state({ tabs: [tab('a', { state: 'done', workAt: NOW - 30_000 })], loaded: true, selectedId: null as string | null });
    mounted = mount(TabList, { target: document.body, props });
    flushSync();
    expect(metaOf(0)).toBe('claude · 방금');
    vi.setSystemTime(NOW + 5 * 60_000); // asleep: no timer tick ran
    props.tabs = [tab('a', { state: 'done', workAt: NOW - 30_000 })];
    flushSync();
    expect(metaOf(0)).toBe('claude · 5분 전');
  });

  it('re-reads the clock when the page becomes visible and drops the listener on destroy', () => {
    show([tab('a', { state: 'done', workAt: NOW - 30_000 })]);
    vi.setSystemTime(NOW + 10 * 60_000);
    document.dispatchEvent(new Event('visibilitychange')); // jsdom: visible
    flushSync();
    expect(metaOf(0)).toBe('claude · 10분 전');
    const remove = vi.spyOn(document, 'removeEventListener');
    unmount(mounted!);
    mounted = null;
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });
});
