import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Tab from './Tab.svelte';
import { HttpClient } from '../api/httpClient';
import { HOVER_DELAY_MS, tabInfoStore } from '../stores/tabInfoStore.svelte';
import type { TabInfo } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const U = '11111111-2222-4333-8444-555555555555';
const info = (id: string): TabInfo => ({
  id, tabLabel: '로그인 작업', tool: 'claude', command: null, profile: null, cwd: 'D:\\w', state: 'running',
  createdAt: 1, lastSeenAt: 2, logDir: `D:\\l\\${id}`, conversation: { id: U, title: '로그인 고치기' },
});

const tab = (): HTMLElement => document.querySelector('[role="tab"]') as HTMLElement;

function show(props: Record<string, unknown>): void {
  mounted = mount(Tab, {
    target: document.body,
    props: {
      tool: 'claude', label: '로그인 작업', active: false,
      onActivate: () => undefined, onClose: () => undefined, onTogglePin: () => undefined, onRename: () => undefined,
      onContextMenu: () => undefined, onDragStart: () => undefined, onDragEnd: () => undefined,
      ...props,
    },
  });
  flushSync();
}

beforeEach(() => { document.body.innerHTML = ''; vi.useFakeTimers(); });
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const rest = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS); flushSync(); };

describe('Tab tooltip', () => {
  it('is the tab’s name until the mouse has rested on it; then the CLI title and id come below it', async () => {
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => info(id));
    show({ infoSid: 'tab-hover-1', infoCliId: U });
    expect(tab().getAttribute('title')).toBe('로그인 작업');
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS - 1);
    expect(get).not.toHaveBeenCalled();
    await rest();
    expect(get).toHaveBeenCalledWith('tab-hover-1');
    expect(tab().getAttribute('title')).toBe(`로그인 작업\nCLI 대화 제목: 로그인 고치기\nCLI 대화 id: ${U}`);
  });

  it('passing over the tab without resting asks nothing', async () => {
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => info(id));
    show({ infoSid: 'tab-hover-2', infoCliId: U });
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS - 20);
    tab().dispatchEvent(new MouseEvent('mouseleave'));
    await rest();
    expect(get).not.toHaveBeenCalled();
    expect(tab().getAttribute('title')).toBe('로그인 작업');
  });

  it('after a /clear the old conversation’s id is not shown: the row has another id, so the tooltip is the name until the new info is in', async () => {
    const V = '99999999-8888-4777-8666-555555555555';
    let current = U;
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => ({ ...info(id), conversation: { id: current, title: current === U ? '옛 제목' : '새 제목' } }));
    show({ infoSid: 'tab-hover-3', infoCliId: U });
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(tab().getAttribute('title')).toContain(U);
    tab().dispatchEvent(new MouseEvent('mouseleave'));

    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    current = V;
    show({ infoSid: 'tab-hover-3', infoCliId: V }); // the row now carries the new id
    expect(tab().getAttribute('title')).toBe('로그인 작업'); // the held info names the old one
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(get).toHaveBeenCalledTimes(2); // inside the cache time, asked again because the id differs
    expect(tab().getAttribute('title')).toBe(`로그인 작업\nCLI 대화 제목: 새 제목\nCLI 대화 id: ${V}`);
  });

  it('keeps the existing wording for a pinned or closed tab, with the info below', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockImplementation(async (id) => info(id));
    show({ infoSid: 'tab-hover-4', infoCliId: U, pinned: true });
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(tab().getAttribute('title')!.split('\n')[0]).toBe('로그인 작업 (고정됨)');
    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    show({ infoSid: 'tab-hover-4', infoCliId: U, orphaned: true });
    expect(tab().getAttribute('title')!.split('\n')[0]).toBe('로그인 작업 (세션 닫힘 · 클릭하면 다시 엶)');
  });

  it('a terminal tab is never asked about, and with no session id nothing is either', async () => {
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo');
    show({ tool: 'shell', infoSid: 'tab-hover-5', infoCliId: null });
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    show({});
    tab().dispatchEvent(new MouseEvent('mouseenter'));
    await rest();
    expect(get).not.toHaveBeenCalled();
    expect(tab().getAttribute('title')).toBe('로그인 작업');
    expect(tabInfoStore.peek('x')).toBeNull();
  });
});

describe('Tab model badge', () => {
  const badge = (): HTMLElement | null => document.querySelector('.model-badge');

  it('a tab with a model shows it small after its name, with a title that says what it is', () => {
    show({ badge: 'opus·high' });
    expect(badge()!.textContent).toBe('opus·high');
    expect(badge()!.getAttribute('title')).toBe('모델: opus·high');
    // After the name, before the tab's buttons.
    const at = (cls: string): number => [...tab().children].findIndex((c) => c.classList.contains(cls));
    expect(at('label')).toBeGreaterThanOrEqual(0);
    expect(at('model-badge')).toBe(at('label') + 1);
  });

  it('a tab on the CLI’s defaults shows nothing (no badge, no empty span)', () => {
    show({ badge: null });
    expect(badge()).toBeNull();
    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    show({});
    expect(badge()).toBeNull();
    expect(document.querySelector('.label')!.classList.contains('has-badge')).toBe(false);
  });

  it('the name keeps its room: it is marked while a badge is beside it', () => {
    show({ badge: 'gpt-5.5·xhigh' });
    expect(document.querySelector('.label')!.classList.contains('has-badge')).toBe(true);
  });

  it('the tab’s own tooltip stays its name', () => {
    show({ badge: 'opus' });
    expect(tab().getAttribute('title')).toBe('로그인 작업');
  });
});
