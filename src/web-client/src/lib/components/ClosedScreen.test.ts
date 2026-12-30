import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ClosedScreen from './ClosedScreen.svelte';
import { stubHost, unstubHost } from '../testHost';
import type { SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
const onreopen = vi.fn();

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 's1', tool: 'claude', cwd: 'D:\\x', command: null, profile: null, paneId: null, tabLabel: null, cliSessionId: null,
  status: 'orphaned', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: 1, pinnedAt: null, groupId: null, groupSlot: null, ...over,
});
function show(session: SessionRow, busy = false): HTMLElement {
  mounted = mount(ClosedScreen, {
    target: document.body,
    props: { session, show: false, measure: () => ({ cols: 80, rows: 24 }), keyed: true, busy, onreopen },
  });
  flushSync();
  return document.querySelector<HTMLElement>('.closed')!;
}
const press = (el: HTMLElement, init: KeyboardEventInit): void => {
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
};

beforeEach(() => {
  document.body.innerHTML = '';
  stubHost();
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  onreopen.mockClear();
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  unstubHost();
  vi.unstubAllGlobals();
});

describe('ClosedScreen — one screen for every closed tab', () => {
  // 3.5.85 and before: standbyAt set = the app closed it (then 대기), null = the user did.
  it.each([['closed on purpose', 5], ['cut off by an app quit', null]])('%s: same words, and a key reopens it', (_n, standbyAt) => {
    const el = show(row({ standbyAt }));
    expect(el.querySelector('.ph-title')!.textContent).toBe('세션이 닫혀 있습니다.');
    expect(el.textContent).not.toContain('대기');
    press(el, { key: 'a' });
    expect(onreopen).toHaveBeenCalledTimes(1);
  });

  it('the button reopens it', () => {
    show(row()).querySelector<HTMLButtonElement>('.ph-primary')!.click();
    expect(onreopen).toHaveBeenCalledTimes(1);
  });

  it('a key held down since before it closed, a shortcut or a bare modifier does not', () => {
    const el = show(row());
    press(el, { key: 'Enter', repeat: true });
    press(el, { key: 'a', ctrlKey: true });
    press(el, { key: 'Shift' });
    expect(onreopen).not.toHaveBeenCalled();
  });

  it.each([['claude', true], ['codex', true], ['agy', true], ['opencode', false], ['shell', false]] as const)(
    '%s: promises the same conversation: %s', (tool, kept) => {
      expect(show(row({ tool })).textContent!.includes('대화')).toBe(kept);
    });

  it('nothing more while it is reopening', () => {
    press(show(row(), true), { key: 'Enter' });
    expect(onreopen).not.toHaveBeenCalled();
  });
});
