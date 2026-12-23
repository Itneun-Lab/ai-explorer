/**
 * TabMenu on its own: the parts both screens rely on that the screens' own
 * tests (tabMenuBehavior.test.ts) don't show — the callbacks each screen
 * hands in, and what the shared close reports now that both screens do. (That
 * the questions outlive the menu is covered there, through each screen.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabMenu from './TabMenu.svelte';
import { stubHost, unstubHost } from '../testHost';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import { layoutStore } from '../stores/layoutStore.svelte';
import type { SessionRow } from '../api/types';
import type { TabMenuAction, TabMenuVariant } from '../tabMenu';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let host: ReturnType<typeof stubHost>;
const failing = new Set<string>();
let open: { sid: string; x: number; y: number } | null = null;

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: 'pane-top-left', tabLabel: id, cliSessionId: null,
  status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null, ...over,
});
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};
const menuLabels = (): string[] => [...document.querySelectorAll('.menu button')].map((b) => b.textContent!.trim());
const click = (selector: string, label: string): void => {
  const b = [...document.querySelectorAll<HTMLButtonElement>(selector)].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no ${selector} ${label}`);
  b.click();
  flushSync();
};
const writes = (): string[] => host.request.mock.calls
  .map(([m, u, b]) => (b ? `${m} ${u} ${b}` : `${m} ${u}`)).filter((s) => s !== 'GET /api/sessions');

interface Hooks {
  onMenuClose: ReturnType<typeof vi.fn>;
  dims: ReturnType<typeof vi.fn>;
  restarted: ReturnType<typeof vi.fn>;
  restartStopped: ReturnType<typeof vi.fn>;
  onOther: ReturnType<typeof vi.fn>;
}

function show(variant: TabMenuVariant, over: { inGroup?: boolean } = {}): Hooks & { api: { requestClose(s: SessionRow): void; requestRestart(sid: string): void } } {
  const hooks: Hooks = {
    onMenuClose: vi.fn(),
    dims: vi.fn(() => ({ cols: 90, rows: 30 })),
    restarted: vi.fn(),
    restartStopped: vi.fn(),
    onOther: vi.fn(),
  };
  const api = mount(TabMenu, {
    target: document.body,
    props: {
      variant, menu: open, onMenuClose: hooks.onMenuClose, dims: hooks.dims, restarted: hooks.restarted,
      restartStopped: hooks.restartStopped, inGroup: () => over.inGroup ?? false, onOther: hooks.onOther,
    },
  });
  mounted = api;
  flushSync();
  return { ...hooks, api: api as unknown as { requestClose(s: SessionRow): void; requestRestart(sid: string): void } };
}

beforeEach(() => {
  document.body.innerHTML = '';
  failing.clear();
  open = null;
  let rows: SessionRow[] = [];
  host = stubHost((method, url) => {
    const key = `${method} ${url}`;
    if (failing.has(key)) return { status: 500, body: JSON.stringify({ error: 'boom' }) };
    if (key === 'GET /api/sessions') { rows = sessionsStore.sessions.map((s) => ({ ...s })); return { status: 200, body: JSON.stringify({ sessions: rows }) }; }
    if (/\/restart$/.test(key)) return { status: 200, body: JSON.stringify({ id: 'new' }) };
    return { status: 200, body: '{}' };
  });
  layoutStore.activeByPane = {};
  sessionsStore.sessions = [row('a'), row('b', { tool: 'shell' }), row('c', { status: 'orphaned' })];
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  sessionsStore.sessions = [];
  toastStore.dismiss();
  unstubHost();
  vi.restoreAllMocks();
});

/** Mount with the menu open on `sid` (the menu prop is set at mount). */
function showMenu(variant: TabMenuVariant, sid: string, over: { inGroup?: boolean } = {}): ReturnType<typeof show> {
  open = { sid, x: 20, y: 30 };
  return show(variant, over);
}

describe.each(['pane', 'group'] as const)('TabMenu (%s)', (variant) => {
  it('shows no menu for a tab that is not there', () => {
    showMenu(variant, 'gone');
    expect(document.querySelector('.menu')).toBeNull();
  });

  it('tells the screen the menu closed when its tab goes away', () => {
    const h = showMenu(variant, 'a');
    sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== 'b');
    flushSync();
    expect(h.onMenuClose).not.toHaveBeenCalled();
    sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== 'a');
    flushSync();
    expect(document.querySelector('.menu')).toBeNull();
    expect(h.onMenuClose).toHaveBeenCalledTimes(1);
  });

  it('the menu is placed where it was asked and its items follow the tab', () => {
    showMenu(variant, 'a');
    const el = document.querySelector<HTMLElement>('.menu')!;
    expect(el.style.left).toBe('20px');
    expect(el.style.top).toBe('30px');
    expect(menuLabels()).toContain('탭 닫기');
    expect(menuLabels()).toContain('세션 닫기');
  });

  it('choosing 탭 닫기 asks the screen to close the menu and opens the question (it stays when the menu is gone)', () => {
    const h = showMenu(variant, 'a');
    click('.menu button', '탭 닫기');
    expect(h.onMenuClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.overlay h3')!.textContent).toBe('탭 종료');
  });

  it('탭 닫기, confirmed, that fails is reported — on both screens', async () => {
    failing.add('DELETE /api/sessions/a');
    const h = showMenu(variant, 'a');
    click('.menu button', '탭 닫기');
    click('.overlay button', '종료');
    await settle();
    expect(toastStore.message).toBe('탭 닫기 실패: boom');
    expect(sessionsStore.sessions.some((s) => s.id === 'a')).toBe(true);
    expect(h.onMenuClose).toHaveBeenCalled();
  });

  it('requestClose from outside the menu (a tab’s ×): asks for a running tab, removes one with no process', async () => {
    const h = show(variant);
    h.api.requestClose(sessionsStore.sessions[0]!);
    flushSync();
    expect(document.querySelector('.overlay h3')!.textContent).toBe('탭 종료');
    click('.overlay button', '취소');
    expect(writes()).toEqual([]);

    h.api.requestClose(sessionsStore.sessions[2]!);
    await settle();
    expect(document.querySelector('.overlay')).toBeNull();
    expect(writes()).toEqual(['POST /api/sessions/discard-restore {"id":"c"}']);
  });

  it('requestRestart asks only for a running tab', () => {
    const h = show(variant);
    h.api.requestRestart('c');
    h.api.requestRestart('gone');
    flushSync();
    expect(document.querySelector('.overlay')).toBeNull();
    h.api.requestRestart('a');
    flushSync();
    expect(document.querySelector('.overlay h3')!.textContent).toBe('탭 다시 시작');
  });

  it('a restart measures the size when confirmed and hands the new id to the screen', async () => {
    const h = show(variant);
    h.api.requestRestart('a');
    flushSync();
    expect(h.dims).not.toHaveBeenCalled();
    click('.overlay button', '다시 시작');
    await settle();
    expect(h.dims).toHaveBeenCalledWith('a');
    expect(writes()[0]).toBe('POST /api/sessions/a/restart {"cols":90,"rows":30,"yoloMode":false}');
    expect(h.restarted).toHaveBeenCalledWith('new', 'a');
    expect(h.restartStopped).not.toHaveBeenCalled();
  });

  it('a restart that failed after stopping the old tab tells the screen', async () => {
    failing.add('POST /api/sessions/a/restart');
    const h = show(variant);
    h.api.requestRestart('a');
    flushSync();
    click('.overlay button', '다시 시작');
    await settle();
    expect(toastStore.message).toBe('탭 다시 시작 실패: boom');
    expect(h.restartStopped).toHaveBeenCalledWith('a');
    expect(h.restarted).not.toHaveBeenCalled();
  });
});

describe('TabMenu — items only the 세로탭 has go to the screen', () => {
  it('그룹으로 이동… and 그룹에서 빼기 are handed over with the tab and where the menu was', async () => {
    const h = showMenu('group', 'a', { inGroup: true });
    click('.menu button', '그룹으로 이동…');
    await settle();
    expect(h.onOther).toHaveBeenCalledTimes(1);
    const [action, s, at] = h.onOther.mock.calls[0] as [TabMenuAction, SessionRow, { x: number; y: number }];
    expect(action).toBe('place');
    expect(s.id).toBe('a');
    expect(at).toEqual({ x: 20, y: 30 });
    expect(writes()).toEqual([]);
  });

  it('the 가로탭 menu has neither', () => {
    showMenu('pane', 'a', { inGroup: true });
    expect(menuLabels()).not.toContain('그룹으로 이동…');
    expect(menuLabels()).not.toContain('그룹에서 빼기');
    expect(menuLabels()).not.toContain('탭 다시 시작');
  });
});
