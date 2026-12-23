import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabSwitcher from './TabSwitcher.svelte';
import { HttpClient } from '../api/httpClient';
import { HOVER_DELAY_MS } from '../stores/tabInfoStore.svelte';
import type { SessionRow, TabInfo } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const U = '11111111-2222-4333-8444-555555555555';
const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: 'p', tabLabel: `탭 ${id}`, cliSessionId: U,
  status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null, ...over,
});
const info = (id: string): TabInfo => ({
  id, tabLabel: `탭 ${id}`, tool: 'claude', command: null, profile: null, cwd: `D:\\${id}`, state: 'running', createdAt: 1, lastSeenAt: 2,
  logDir: `D:\\l\\${id}`, conversation: { id: U, title: '교체된 제목' },
});

const rest = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS); flushSync(); };

function show(sessions: SessionRow[], activeSid: string): void {
  mounted = mount(TabSwitcher, {
    target: document.body,
    props: {
      sessions, activeSid, restoringIds: new Set<string>(), hasActivity: () => false,
      onActivate: () => undefined, onClose: () => undefined, onTogglePin: () => undefined, onContextMenu: () => undefined,
      onDragStart: () => undefined, onDragEnd: () => undefined,
    },
  });
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.useFakeTimers();
  // jsdom has no scrollIntoView (the open list scrolls its active row into view).
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('TabSwitcher tooltips', () => {
  it('the header’s tooltip gets the CLI title and id once the mouse has rested on it; leaving first asks nothing', async () => {
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => info(id));
    show([row('sw-1'), row('sw-2')], 'sw-1');
    const header = document.querySelector('button.header') as HTMLElement;
    expect(header.getAttribute('title')).toBe('탭 sw-1 — 클릭하여 탭 목록');

    header.dispatchEvent(new MouseEvent('mouseenter'));
    header.dispatchEvent(new MouseEvent('mouseleave'));
    await rest();
    expect(get).not.toHaveBeenCalled();

    header.dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(get).toHaveBeenCalledWith('sw-1');
    expect(header.getAttribute('title')).toBe(`탭 sw-1 — 클릭하여 탭 목록\nCLI 대화 제목: 교체된 제목\nCLI 대화 id: ${U}`);
  });

  it('a list row keeps its folder tooltip and gets the info below it', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => info(id));
    show([row('sw-3'), row('sw-4')], 'sw-3');
    (document.querySelector('button.header') as HTMLElement).click();
    flushSync();
    const rowEl = document.querySelectorAll('[role="option"]')[1] as HTMLElement;
    expect(rowEl.getAttribute('title')).toBe('D:\\sw-4');
    rowEl.dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(rowEl.getAttribute('title')).toBe(`D:\\sw-4\nCLI 대화 제목: 교체된 제목\nCLI 대화 id: ${U}`);
  });
});
