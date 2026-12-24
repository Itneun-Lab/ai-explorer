import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import GroupSlot from './GroupSlot.svelte';
import { stubHost, unstubHost } from '../testHost';
import type { SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 's1', tool: 'claude', cwd: 'D:\\work\\proj', command: null, profile: null, paneId: 'pane-top-left', tabLabel: '로그인 작업',
  cliSessionId: null, status: 'orphaned', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

function show(session: SessionRow | null): void {
  mounted = mount(GroupSlot, { target: document.body, props: { session, groupId: null, layout: null, slot: 0, current: true } });
  flushSync();
}
const badge = (): HTMLElement | null => document.querySelector('.slot-head .model-badge');

beforeEach(() => {
  document.body.innerHTML = '';
  stubHost();
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  unstubHost();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GroupSlot — 모델 badge in the slot header', () => {
  it('a tab with a model shows it after the name, with a title', () => {
    show(row({ model: 'opus', effort: 'high' }));
    expect(badge()!.textContent).toBe('opus·high');
    expect(badge()!.getAttribute('title')).toBe('모델: opus·high');
    const head = [...document.querySelector('.slot-head')!.children];
    const at = (cls: string): number => head.findIndex((c) => c.classList.contains(cls));
    expect(at('model-badge')).toBe(at('name') + 1);
  });

  it('only an effort is shown too', () => {
    show(row({ model: null, effort: 'max' }));
    expect(badge()!.textContent).toBe('max');
  });

  it('a tab on the CLI’s defaults (or a row from before the columns) shows none', () => {
    show(row({ model: null, effort: null }));
    expect(badge()).toBeNull();
    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    show(row());
    expect(badge()).toBeNull();
  });

  it('an empty slot has none', () => {
    show(null);
    expect(badge()).toBeNull();
  });
});
