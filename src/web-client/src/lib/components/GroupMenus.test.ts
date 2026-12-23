import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import GroupMenus from './GroupMenus.svelte';
import { HttpClient } from '../api/httpClient';
import { groupUi } from '../groups/groupUi.svelte';
import { groupsStore } from '../stores/groupsStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import { tabInfoStore } from '../stores/tabInfoStore.svelte';
import type { SessionRow, TabGroupDto } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const grp = (id: string, sortOrder: number, over: Partial<TabGroupDto> = {}): TabGroupDto =>
  ({ id, name: `그룹 ${id}`, layout: 'four', sortOrder, collapsed: false, color: null, closedAt: null, ...over });
const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: null, tabLabel: id, cliSessionId: null,
  status: 'orphaned', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const menuItem = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('.menu button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const picker = (): HTMLElement | null => document.querySelector('.picker[aria-label="최근 그룹 열기"]');
const dialogButton = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('.overlay button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

let update: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  update = vi.spyOn(HttpClient.prototype, 'updateGroup').mockResolvedValue() as unknown as ReturnType<typeof vi.fn>;
  groupsStore.groups = [grp('a', 1), grp('b', 2, { color: 'blue' })];
  groupsStore.savedScreen = 'g:b';
  sessionsStore.sessions = [
    row('a0', { groupId: 'a', groupSlot: 0 }),
    row('b0', { groupId: 'b', groupSlot: 0 }),
    row('b1', { groupId: 'b', groupSlot: 2 }),
  ];
  mounted = mount(GroupMenus, { target: document.body });
  flushSync();
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  groupUi.close();
  tabInfoStore.close();
  groupsStore.groups = [];
  groupsStore.savedScreen = null;
  sessionsStore.sessions = [];
  toastStore.dismiss();
  vi.restoreAllMocks();
});

describe('GroupMenus — 그룹 닫기 / 최근 그룹 열기', () => {
  it('closes a group with no running tab at once; + menu → 최근 그룹 열기 brings it back', async () => {
    groupUi.open({ kind: 'group', groupId: 'b', x: 10, y: 10 });
    flushSync();
    menuItem('그룹 닫기')!.click();
    await tick();
    flushSync();
    expect(update).toHaveBeenCalledWith('b', { closedAt: expect.any(Number) });
    expect(groupsStore.sorted.map((g) => g.id)).toEqual(['a']);
    expect(groupsStore.screen).toEqual({ kind: 'group', id: 'a' });
    // Nothing was deleted: the tabs stay in the group, as closed sessions.
    expect(sessionsStore.sessions.filter((s) => s.groupId === 'b').map((s) => s.status)).toEqual(['orphaned', 'orphaned']);
    expect(groupsStore.arrangement.ungrouped).toEqual([]);

    groupUi.open({ kind: 'add', x: 10, y: 10 });
    flushSync();
    menuItem('최근 그룹 열기…')!.click();
    await tick(); // the picker opens on the next turn, after this click
    flushSync();
    const p = picker()!;
    expect(p).not.toBeNull();
    expect(p.textContent).toContain('그룹 b');
    expect(p.textContent).toContain('4분할');
    expect(p.textContent).toContain('탭 2개');
    expect(p.textContent).toContain('방금');

    p.querySelector<HTMLButtonElement>('.picker-grow')!.click();
    await tick();
    flushSync();
    expect(update).toHaveBeenLastCalledWith('b', { closedAt: null });
    expect(picker()).toBeNull();
    expect(groupsStore.closedGroups).toEqual([]);
    expect(groupsStore.sorted.map((g) => g.id)).toEqual(['a', 'b']);
    expect(groupsStore.screen).toEqual({ kind: 'group', id: 'b' });
    expect(groupsStore.arrangement.slots.get('b')!.map((s) => s?.id ?? null)).toEqual(['b0', null, 'b1', null]);
  });

  it('the + menu offers 최근 그룹 열기 only while a group is closed', async () => {
    groupUi.open({ kind: 'add', x: 10, y: 10 });
    flushSync();
    expect(menuItem('최근 그룹 열기…')).toBeUndefined();
    groupUi.close();
    groupsStore.groups = [grp('a', 1), grp('b', 2, { closedAt: Date.now() - 5 * 60_000 })];
    groupUi.open({ kind: 'add', x: 10, y: 10 });
    flushSync();
    expect(menuItem('최근 그룹 열기…')).toBeDefined();
  });

  it('lists the closed groups newest first; Esc and an outside click close the picker', async () => {
    const now = Date.now();
    groupsStore.groups = [
      grp('a', 1), grp('b', 2, { closedAt: now - 3 * 3_600_000 }), grp('c', 3, { closedAt: now - 60_000, layout: 'two' }),
    ];
    groupUi.open({ kind: 'recent', x: 10, y: 10 });
    flushSync();
    const rows = [...picker()!.querySelectorAll('.picker-grow')];
    expect(rows.map((r) => r.querySelector('.name')?.textContent)).toEqual(['그룹 c', '그룹 b']);
    expect(rows[0]!.textContent).toContain('2분할');
    expect(rows[0]!.textContent).toContain('1분 전');
    expect(rows[1]!.textContent).toContain('3시간 전');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(picker()).toBeNull();

    groupUi.open({ kind: 'recent', x: 10, y: 10 });
    flushSync();
    expect(picker()).not.toBeNull();
    window.dispatchEvent(new MouseEvent('click'));
    flushSync();
    expect(picker()).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('asks before closing a group with running sessions, ends them, then hides the group', async () => {
    sessionsStore.sessions[1]!.status = 'running';
    const suspend = vi.spyOn(sessionsStore, 'suspend').mockImplementation(async (id: string) => {
      sessionsStore.sessions.find((s) => s.id === id)!.status = 'orphaned';
    });
    groupUi.open({ kind: 'group', groupId: 'b', x: 10, y: 10 });
    flushSync();
    menuItem('그룹 닫기')!.click();
    flushSync();
    expect(document.querySelector('.overlay')?.textContent).toContain('실행 중인 세션 1개');
    expect(document.querySelector('.overlay')?.textContent).toContain('최근 그룹');
    expect(suspend).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    dialogButton('그룹 닫기')!.click();
    await tick();
    flushSync();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledWith('b0');
    expect(groupsStore.closedGroups.map((g) => g.id)).toEqual(['b']);
    expect(groupsStore.sorted.map((g) => g.id)).toEqual(['a']);
  });

  it('cancelling the question changes nothing', () => {
    sessionsStore.sessions[1]!.status = 'running';
    const suspend = vi.spyOn(sessionsStore, 'suspend').mockResolvedValue();
    groupUi.open({ kind: 'group', groupId: 'b', x: 10, y: 10 });
    flushSync();
    menuItem('그룹 닫기')!.click();
    flushSync();
    dialogButton('취소')!.click();
    flushSync();
    expect(document.querySelector('.overlay')).toBeNull();
    expect(suspend).not.toHaveBeenCalled();
    expect(groupsStore.sorted.map((g) => g.id)).toEqual(['a', 'b']);
  });

  it('a session that will not close keeps the group open', async () => {
    sessionsStore.sessions[1]!.status = 'running';
    vi.spyOn(sessionsStore, 'suspend').mockRejectedValue(new Error('busy'));
    groupUi.open({ kind: 'group', groupId: 'b', x: 10, y: 10 });
    flushSync();
    menuItem('그룹 닫기')!.click();
    flushSync();
    dialogButton('그룹 닫기')!.click();
    await tick();
    flushSync();
    expect(update).not.toHaveBeenCalled();
    expect(groupsStore.sorted.map((g) => g.id)).toEqual(['a', 'b']);
    expect(toastStore.message).toContain('닫지 못했습니다');
  });
});

describe('GroupMenus — 정보 보기', () => {
  it('a tab’s menu has 정보 보기…, which opens the info window for that tab', () => {
    groupUi.open({ kind: 'tab', sid: 'b1', x: 10, y: 10 });
    flushSync();
    const item = menuItem('정보 보기…');
    expect(item).toBeDefined();
    item!.click();
    flushSync();
    expect(tabInfoStore.sid).toBe('b1');
  });
});
