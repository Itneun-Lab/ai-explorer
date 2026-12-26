import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import { GroupsStore } from './groupsStore.svelte';
import { sessionsStore } from './sessionsStore.svelte';
import type { SessionRow, TabGroupDto } from '../api/types';

const grp = (id: string, sortOrder: number, over: Partial<TabGroupDto> = {}): TabGroupDto =>
  ({ id, name: `그룹 ${sortOrder}`, layout: 'four', sortOrder, collapsed: false, color: null, closedAt: null, ...over });

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: null, tabLabel: id, cliSessionId: null,
  status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

function api(groups: TabGroupDto[]) {
  return {
    listGroups: vi.fn(async () => ({ groups: groups.map((g) => ({ ...g })), screen: null as string | null })),
    createGroup: vi.fn(),
    updateGroup: vi.fn(async () => {}),
    deleteGroup: vi.fn(async () => {}),
    setGroupView: vi.fn(async () => {}),
    applyGroupMoves: vi.fn(async () => {}),
  };
}

async function loaded(groups: TabGroupDto[], sessions: SessionRow[]) {
  const a = api(groups);
  sessionsStore.sessions = sessions;
  const store = new GroupsStore(a as never);
  await store.load();
  flushSync();
  return { a, store };
}

beforeEach(() => { sessionsStore.sessions = []; });
afterEach(() => { sessionsStore.sessions = []; });

describe('GroupsStore — 그룹 닫기 / 최근 그룹 열기', () => {
  const groups = [grp('a', 1), grp('b', 2), grp('c', 3)];
  const sessions = () => [
    row('a0', { groupId: 'a', groupSlot: 0, status: 'orphaned' }),
    row('b0', { groupId: 'b', groupSlot: 0, status: 'orphaned' }),
    row('b1', { groupId: 'b', groupSlot: 1, status: 'orphaned', standbyAt: 3 }),
    row('u'),
  ];

  it('closing hides the group and its tabs, lists it under closedGroups, and keeps everything stored', async () => {
    const { a, store } = await loaded(groups, sessions());
    store.show({ kind: 'group', id: 'b' });
    await store.closeGroup('b');
    expect(a.updateGroup).toHaveBeenCalledWith('b', { closedAt: expect.any(Number) });
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'c']);
    expect(store.closedGroups.map((g) => g.id)).toEqual(['b']);
    expect(store.arrangement.ungrouped.map((s) => s.id)).toEqual(['u']);
    expect(store.arrangement.hidden.get('b')!.map((s) => s.id).sort()).toEqual(['b0', 'b1']);
    // The tabs still belong to the group; nothing was deleted or moved.
    expect(sessionsStore.sessions.filter((s) => s.groupId === 'b').map((s) => [s.id, s.groupSlot])).toEqual([['b0', 0], ['b1', 1]]);
    expect(a.deleteGroup).not.toHaveBeenCalled();
    expect(a.applyGroupMoves).not.toHaveBeenCalled();
    // The screen moved on, and the saved screen with it (a later reopen must not yank the view back).
    expect(store.screen).toEqual({ kind: 'group', id: 'a' });
    expect(store.savedScreen).toBe('g:a');
  });

  it('refuses to close a group that still has a running tab', async () => {
    const { a, store } = await loaded(groups, [row('r', { groupId: 'a', groupSlot: 3 })]); // slot 3 of 4, not clashing
    await expect(store.closeGroup('a')).rejects.toThrow(/실행 중/);
    expect(a.updateGroup).not.toHaveBeenCalled();
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'b', 'c']);
  });

  it('a failed save leaves the group open', async () => {
    const { a, store } = await loaded(groups, sessions());
    a.updateGroup.mockRejectedValueOnce(new Error('daemon down'));
    await expect(store.closeGroup('b')).rejects.toThrow('daemon down');
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'b', 'c']);
  });

  it('reopening clears closedAt, puts the group back in its old place and shows it', async () => {
    const { a, store } = await loaded(groups, sessions());
    await store.closeGroup('b');
    expect(store.closedGroups.map((g) => g.id)).toEqual(['b']);
    await store.reopen('b');
    expect(a.updateGroup).toHaveBeenLastCalledWith('b', { closedAt: null });
    expect(store.closedGroups).toEqual([]);
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'b', 'c']);
    expect(store.screen).toEqual({ kind: 'group', id: 'b' });
    // Its tabs are back, still closed sessions ready for 다시 열기.
    expect(store.arrangement.slots.get('b')!.map((s) => s?.id ?? null)).toEqual(['b0', 'b1', null, null]);
    expect(store.arrangement.slots.get('b')!.every((s) => s === null || s.status === 'orphaned')).toBe(true);
  });

  it('closedGroups is newest first', async () => {
    const { store } = await loaded([grp('a', 1, { closedAt: 100 }), grp('b', 2, { closedAt: 300 }), grp('c', 3)], []);
    expect(store.closedGroups.map((g) => g.id)).toEqual(['b', 'a']);
  });

  it('a closed group whose tab runs again counts as open, and the local closedAt is cleared', async () => {
    const { store } = await loaded([grp('a', 1), grp('b', 2, { closedAt: 100 })],
      [row('b0', { groupId: 'b', groupSlot: 0, status: 'orphaned' })]);
    expect(store.sorted.map((g) => g.id)).toEqual(['a']);
    // 다시 열기 / a schedule: a new running row in the group.
    sessionsStore.sessions.push(row('b0-new', { groupId: 'b', groupSlot: 0 }));
    sessionsStore.sessions.splice(0, 1);
    flushSync();
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'b']);
    expect(store.group('b')!.closedAt).toBeNull();
    // It stays open when that tab is closed again later (the daemon cleared closed_at too).
    sessionsStore.sessions[0]!.status = 'orphaned';
    flushSync();
    expect(store.sorted.map((g) => g.id)).toEqual(['a', 'b']);
    expect(store.closedGroups).toEqual([]);
  });

  it('moving and reordering only deal with the open groups', async () => {
    const { a, store } = await loaded([grp('a', 1), grp('x', 2, { closedAt: 50 }), grp('c', 3)], []);
    await store.moveGroup('c', -1);
    expect(a.updateGroup.mock.calls).toEqual([['c', { sortOrder: 1 }], ['a', { sortOrder: 2 }]]);
    expect(store.sorted.map((g) => g.id)).toEqual(['c', 'a']);
    expect(store.group('x')!.closedAt).toBe(50);
  });

  it('new group names and the name check count closed groups too', async () => {
    const { a, store } = await loaded([grp('a', 1, { name: '그룹 1', closedAt: 9 })], []);
    a.createGroup.mockImplementation(async (name: string) => grp('n', 2, { name }));
    const made = await store.createGroup('two');
    expect(a.createGroup.mock.calls[0]![0]).toBe('그룹 2');
    expect(made.closedAt).toBeNull();
    await expect(store.rename('n', '그룹 1')).rejects.toThrow('이미 사용 중인 그룹 이름입니다.');
  });
});

describe('GroupsStore — changing a group’s split', () => {
  it('leaves the maximized and focused slot alone when another group is on screen', async () => {
    const { store } = await loaded([grp('a', 1), grp('b', 2)], []);
    store.show({ kind: 'group', id: 'a' });
    store.maximizedSlot = 3;
    store.focusedSlot = 3;
    await store.setLayout('b', 'two');
    expect([store.maximizedSlot, store.focusedSlot]).toEqual([3, 3]);
    await store.setLayout('a', 'two');
    expect([store.maximizedSlot, store.focusedSlot]).toEqual([null, 0]);
  });
});
