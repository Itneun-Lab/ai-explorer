import { describe, it, expect } from 'vitest';
import type { SessionRow } from '../api/types';
import {
  arrange, placeMoves, unassignMoves, shrinkDisplaced, firstEmptySlot, launchTarget,
  screenOrder, stepScreen, resolveScreen, screenKey, parseScreen, visibleIds, shownIds, locate,
  nextGroupName, nameTaken, slotPaneId, slotCount, reorderIds, planDrop, openIn, closedGroupsOf, closedAgo, type TabGroup,
} from './groupModel';

function s(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: 'pane-top-left',
    tabLabel: id, cliSessionId: null, status: 'running', exitCode: null,
    createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, ...over,
  };
}
const g = (id: string, layout: 'two' | 'four' = 'four', sortOrder = 0): TabGroup =>
  ({ id, name: id, layout, sortOrder, collapsed: false });

describe('arrange', () => {
  it('places members in their slots and leaves the rest ungrouped in list order', () => {
    const arr = arrange([g('a')], [
      s('x'), s('m1', { groupId: 'a', groupSlot: 2 }), s('y'), s('m0', { groupId: 'a', groupSlot: 0 }),
    ]);
    expect(arr.slots.get('a')!.map((r) => r?.id ?? null)).toEqual(['m0', null, 'm1', null]);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['x', 'y']);
  });

  it('sends a tab of a missing group, or a slot past the split, to ungrouped', () => {
    const arr = arrange([g('a', 'two')], [
      s('gone', { groupId: 'zzz', groupSlot: 0 }), s('far', { groupId: 'a', groupSlot: 3 }),
    ]);
    expect(arr.slots.get('a')).toEqual([null, null]);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['gone', 'far']);
  });

  it('on a slot clash keeps the running tab, then the most recently seen', () => {
    const arr = arrange([g('a')], [
      s('old', { groupId: 'a', groupSlot: 1, status: 'orphaned', lastSeenAt: 9 }),
      s('live', { groupId: 'a', groupSlot: 1, lastSeenAt: 1 }),
      s('o2', { groupId: 'a', groupSlot: 0, status: 'orphaned', lastSeenAt: 1 }),
      s('o3', { groupId: 'a', groupSlot: 0, status: 'orphaned', lastSeenAt: 5 }),
    ]);
    expect(arr.slots.get('a')!.map((r) => r?.id ?? null)).toEqual(['o3', 'live', null, null]);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['old', 'o2']);
  });

  it('lists 미배치 tabs by their stored place, not the list order', () => {
    const arr = arrange([g('a')], [
      s('c', { tabOrder: 3 }), s('a', { tabOrder: 1, status: 'orphaned' }), s('m', { groupId: 'a', groupSlot: 0, tabOrder: 0 }),
      s('b', { tabOrder: 2 }),
    ]);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('ignores exited sessions', () => {
    const arr = arrange([g('a')], [s('e', { status: 'exited', groupId: 'a', groupSlot: 0 }), s('e2', { status: 'exited' })]);
    expect(arr.slots.get('a')).toEqual([null, null, null, null]);
    expect(arr.ungrouped).toEqual([]);
  });
});

describe('placeMoves', () => {
  const groups = [g('a'), g('b', 'two')];
  it('moves into an empty slot', () => {
    const arr = arrange(groups, [s('x')]);
    expect(placeMoves(arr, 'x', 'a', 3)).toEqual([{ id: 'x', groupId: 'a', slot: 3 }]);
  });
  it('a tab coming from elsewhere pushes the occupant to ungrouped', () => {
    const arr = arrange(groups, [s('x', { groupId: 'b', groupSlot: 0 }), s('o', { groupId: 'a', groupSlot: 1 })]);
    expect(placeMoves(arr, 'x', 'a', 1)).toEqual([
      { id: 'o', groupId: null, slot: null },
      { id: 'x', groupId: 'a', slot: 1 },
    ]);
  });
  it('within one group the two tabs swap places', () => {
    const arr = arrange(groups, [s('x', { groupId: 'a', groupSlot: 0 }), s('o', { groupId: 'a', groupSlot: 2 })]);
    expect(placeMoves(arr, 'x', 'a', 2)).toEqual([
      { id: 'o', groupId: 'a', slot: 0 },
      { id: 'x', groupId: 'a', slot: 2 },
    ]);
  });
  it('dropping a tab on its own slot changes nothing', () => {
    const arr = arrange(groups, [s('x', { groupId: 'a', groupSlot: 0 })]);
    expect(placeMoves(arr, 'x', 'a', 0)).toEqual([]);
  });
  it('unassignMoves clears the membership', () => {
    expect(unassignMoves('x')).toEqual([{ id: 'x', groupId: null, slot: null }]);
  });
});

describe('slots', () => {
  it('shrinkDisplaced lists the tabs past the new split', () => {
    const arr = arrange([g('a')], [s('p', { groupId: 'a', groupSlot: 1 }), s('q', { groupId: 'a', groupSlot: 3 })]);
    expect(shrinkDisplaced(arr, g('a'), 'two').map((r) => r.id)).toEqual(['q']);
    expect(shrinkDisplaced(arr, g('a'), 'four')).toEqual([]);
  });
  it('firstEmptySlot prefers the given slot when it is empty', () => {
    expect(firstEmptySlot([s('a'), null, null])).toBe(1);
    expect(firstEmptySlot([s('a'), null, null], 2)).toBe(2);
    expect(firstEmptySlot([s('a'), null, null], 0)).toBe(1);
    expect(firstEmptySlot([s('a'), s('b')])).toBe(-1);
  });
  it('slotPaneId maps slots onto the panes of the old layout', () => {
    expect(slotPaneId('four', 3)).toBe('pane-bottom-right');
    expect(slotPaneId('two', 1)).toBe('pane-right');
    expect(slotCount('two')).toBe(2);
  });
});

describe('launchTarget', () => {
  const groups = [g('a', 'two')];
  it('uses the focused slot when it is empty, else the first empty one', () => {
    const arr = arrange(groups, [s('x', { groupId: 'a', groupSlot: 0 })]);
    expect(launchTarget(groups, arr, { kind: 'group', id: 'a' }, 1)).toEqual({ groupId: 'a', slot: 1 });
    expect(launchTarget(groups, arr, { kind: 'group', id: 'a' }, 0)).toEqual({ groupId: 'a', slot: 1 });
  });
  it('is null when the group is full or the screen is a lone tab', () => {
    const arr = arrange(groups, [s('x', { groupId: 'a', groupSlot: 0 }), s('y', { groupId: 'a', groupSlot: 1 }), s('z')]);
    expect(launchTarget(groups, arr, { kind: 'group', id: 'a' }, null)).toBeNull();
    expect(launchTarget(groups, arr, { kind: 'tab', id: 'z' }, null)).toBeNull();
    expect(launchTarget(groups, arr, null, null)).toBeNull();
  });
});

describe('screens', () => {
  const groups = [g('b', 'four', 2), g('a', 'four', 1)];
  const arr = arrange(groups, [s('u1'), s('m', { groupId: 'a', groupSlot: 0 }), s('u2', { status: 'orphaned' })]);
  it('orders groups by sortOrder, then the ungrouped tabs', () => {
    expect(screenOrder(groups, arr).map(screenKey)).toEqual(['g:a', 'g:b', 't:u1', 't:u2']);
  });
  it('stepScreen wraps around both ways', () => {
    const order = screenOrder(groups, arr);
    expect(screenKey(stepScreen(order, { kind: 'tab', id: 'u2' }, 1)!)).toBe('g:a');
    expect(screenKey(stepScreen(order, { kind: 'group', id: 'a' }, -1)!)).toBe('t:u2');
    expect(screenKey(stepScreen(order, null, 1)!)).toBe('g:a');
    expect(stepScreen([], null, 1)).toBeNull();
  });
  it('resolveScreen falls back when the saved screen is gone', () => {
    expect(screenKey(resolveScreen('g:b', groups, arr)!)).toBe('g:b');
    expect(screenKey(resolveScreen('t:u1', groups, arr)!)).toBe('t:u1');
    // a tab that now sits in a group is not a lone-tab screen any more
    expect(screenKey(resolveScreen('t:m', groups, arr)!)).toBe('g:a');
    expect(screenKey(resolveScreen('g:zzz', [], arrange([], [s('u1')]))!)).toBe('t:u1');
    expect(resolveScreen(null, [], arrange([], []))).toBeNull();
  });
  it('parseScreen round-trips and rejects junk', () => {
    expect(parseScreen('g:a')).toEqual({ kind: 'group', id: 'a' });
    expect(parseScreen('t:x')).toEqual({ kind: 'tab', id: 'x' });
    expect(parseScreen('q:x')).toBeNull();
    expect(parseScreen('g:')).toBeNull();
  });
  it('visibleIds and locate', () => {
    expect(visibleIds({ kind: 'group', id: 'a' }, arr)).toEqual(['m']);
    expect(visibleIds({ kind: 'tab', id: 'u1' }, arr)).toEqual(['u1']);
    expect(locate(arr, 'm')).toEqual({ groupId: 'a', slot: 0 });
    expect(locate(arr, 'u2')).toEqual({ ungrouped: true });
    expect(locate(arr, 'nope')).toBeNull();
  });
  it('shownIds: with a slot maximized, only that slot’s tab is drawn', () => {
    const four = arrange([g('q')], [s('q0', { groupId: 'q', groupSlot: 0 }), s('q2', { groupId: 'q', groupSlot: 2 })]);
    const screen = { kind: 'group' as const, id: 'q' };
    expect(shownIds(screen, four, null)).toEqual(['q0', 'q2']);
    expect(shownIds(screen, four, 2)).toEqual(['q2']);
    expect(shownIds(screen, four, 1)).toEqual([]); // an empty slot maximized
    expect(shownIds({ kind: 'tab', id: 'u1' }, arr, 0)).toEqual(['u1']);
    expect(shownIds(null, arr, null)).toEqual([]);
  });
});

describe('names', () => {
  it('nextGroupName takes the smallest free number', () => {
    expect(nextGroupName([])).toBe('그룹 1');
    expect(nextGroupName([{ ...g('a'), name: '그룹 1' }, { ...g('b'), name: '그룹 3' }])).toBe('그룹 2');
  });
  it('nameTaken ignores case and surrounding spaces, and the group itself', () => {
    const gs = [{ ...g('a'), name: 'Proj' }];
    expect(nameTaken(gs, '  proj ')).toBe(true);
    expect(nameTaken(gs, 'proj', 'a')).toBe(false);
    expect(nameTaken(gs, 'other')).toBe(false);
  });
});

describe('reorderIds', () => {
  const ids = ['a', 'b', 'c', 'd'];
  it('moves before or after the target', () => {
    expect(reorderIds(ids, 'a', 'c', false)).toEqual(['b', 'a', 'c', 'd']);
    expect(reorderIds(ids, 'a', 'c', true)).toEqual(['b', 'c', 'a', 'd']);
    expect(reorderIds(ids, 'd', 'a', false)).toEqual(['d', 'a', 'b', 'c']);
    expect(reorderIds(ids, 'c', 'b', false)).toEqual(['a', 'c', 'b', 'd']);
  });
  it('leaves the order alone for itself or unknown ids', () => {
    expect(reorderIds(ids, 'b', 'b', true)).toEqual(ids);
    expect(reorderIds(ids, 'x', 'b', true)).toEqual(ids);
    expect(reorderIds(ids, 'b', 'x', true)).toEqual(ids);
  });
});

describe('planDrop', () => {
  const groups = [g('a', 'four', 1), g('b', 'two', 2), g('c', 'two', 3)];
  const arr = arrange(groups, [
    s('a0', { groupId: 'a', groupSlot: 0 }), s('a2', { groupId: 'a', groupSlot: 2 }),
    s('b0', { groupId: 'b', groupSlot: 0 }), s('b1', { groupId: 'b', groupSlot: 1 }),
    s('u'),
  ]);
  const tab = (sid: string) => ({ kind: 'tab' as const, sid });
  const grp = (id: string) => ({ kind: 'group' as const, id });

  it('a tab onto an empty slot moves it there', () => {
    expect(planDrop(groups, arr, tab('u'), { kind: 'slot', groupId: 'a', slot: 1 }))
      .toEqual({ kind: 'moves', moves: [{ id: 'u', groupId: 'a', slot: 1 }], groupId: 'a', slot: 1 });
  });
  it('a tab onto its own slot does nothing', () => {
    expect(planDrop(groups, arr, tab('a0'), { kind: 'slot', groupId: 'a', slot: 0 })).toBeNull();
  });
  it('within a group the occupant swaps; from elsewhere it goes to 미배치', () => {
    expect(planDrop(groups, arr, tab('a0'), { kind: 'slot', groupId: 'a', slot: 2 })).toEqual({
      kind: 'moves', groupId: 'a', slot: 2,
      moves: [{ id: 'a2', groupId: 'a', slot: 0 }, { id: 'a0', groupId: 'a', slot: 2 }],
    });
    expect(planDrop(groups, arr, tab('u'), { kind: 'slot', groupId: 'b', slot: 1 })).toEqual({
      kind: 'moves', groupId: 'b', slot: 1,
      moves: [{ id: 'b1', groupId: null, slot: null }, { id: 'u', groupId: 'b', slot: 1 }],
    });
  });
  it('a tab onto a group row takes its first empty slot, never a full or its own group', () => {
    expect(planDrop(groups, arr, tab('u'), { kind: 'group', groupId: 'a', after: false }))
      .toEqual({ kind: 'moves', moves: [{ id: 'u', groupId: 'a', slot: 1 }], groupId: 'a', slot: 1 });
    expect(planDrop(groups, arr, tab('u'), { kind: 'group', groupId: 'b', after: false })).toBeNull();
    expect(planDrop(groups, arr, tab('a0'), { kind: 'group', groupId: 'a', after: false })).toBeNull();
    expect(planDrop(groups, arr, tab('b0'), { kind: 'group', groupId: 'c', after: true }))
      .toEqual({ kind: 'moves', moves: [{ id: 'b0', groupId: 'c', slot: 0 }], groupId: 'c', slot: 0 });
  });
  it('미배치 takes grouped tabs only', () => {
    expect(planDrop(groups, arr, tab('a2'), { kind: 'ungrouped' }))
      .toEqual({ kind: 'moves', moves: [{ id: 'a2', groupId: null, slot: null }], groupId: null, slot: null });
    expect(planDrop(groups, arr, tab('u'), { kind: 'ungrouped' })).toBeNull();
  });
  it('a vanished tab or a missing group drops nowhere', () => {
    expect(planDrop(groups, arr, tab('gone'), { kind: 'slot', groupId: 'a', slot: 1 })).toBeNull();
    expect(planDrop(groups, arr, tab('u'), { kind: 'slot', groupId: 'zzz', slot: 0 })).toBeNull();
  });
  it('a group reorders before/after another group, and nowhere else', () => {
    expect(planDrop(groups, arr, grp('a'), { kind: 'group', groupId: 'c', after: true }))
      .toEqual({ kind: 'order', order: ['b', 'c', 'a'] });
    expect(planDrop(groups, arr, grp('c'), { kind: 'group', groupId: 'a', after: false }))
      .toEqual({ kind: 'order', order: ['c', 'a', 'b'] });
    expect(planDrop(groups, arr, grp('a'), { kind: 'group', groupId: 'b', after: false })).toBeNull();
    expect(planDrop(groups, arr, grp('a'), { kind: 'slot', groupId: 'b', slot: 0 })).toBeNull();
    expect(planDrop(groups, arr, grp('a'), { kind: 'ungrouped' })).toBeNull();
  });
});

describe('closed groups (그룹 닫기)', () => {
  const closed = (id: string, closedAt: number, sortOrder = 0, layout: 'two' | 'four' = 'four'): TabGroup =>
    ({ ...g(id, layout, sortOrder), closedAt });
  const rows = [
    s('u'),
    s('o0', { groupId: 'c', groupSlot: 0, status: 'orphaned' }),
    s('o1', { groupId: 'c', groupSlot: 1, status: 'orphaned', standbyAt: 5 }),
    s('o2', { groupId: 'c', groupSlot: null, status: 'orphaned' }),
    s('a0', { groupId: 'a', groupSlot: 0 }),
  ];

  it('hides a closed group and its tabs: they are not in a slot and do not spill into ungrouped', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2)];
    const arr = arrange(groups, rows);
    expect([...arr.slots.keys()]).toEqual(['a']);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['u']);
    expect(arr.hidden.get('c')!.map((r) => r.id).sort()).toEqual(['o0', 'o1', 'o2']);
    expect(locate(arr, 'o0')).toBeNull();
  });

  it('a closed group with a running tab counts as open: its tabs sit in their slots', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2)];
    const arr = arrange(groups, [...rows, s('live', { groupId: 'c', groupSlot: 3 })]);
    expect(arr.slots.get('c')!.map((r) => r?.id ?? null)).toEqual(['o0', 'o1', null, 'live']);
    expect(arr.hidden.size).toBe(0);
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['u', 'o2']);
  });

  it('a group closed with closedAt null/absent is open; unknown-group tabs still go ungrouped', () => {
    const arr = arrange([{ ...g('c'), closedAt: null }], [s('o', { groupId: 'c', groupSlot: 0, status: 'orphaned' }), s('z', { groupId: 'gone', groupSlot: 0 })]);
    expect(arr.slots.get('c')![0]!.id).toBe('o');
    expect(arr.ungrouped.map((r) => r.id)).toEqual(['z']);
  });

  it('the screens skip a closed group, and the saved screen moves on', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2)];
    const arr = arrange(groups, rows);
    expect(screenOrder(groups, arr).map(screenKey)).toEqual(['g:a', 't:u']);
    expect(screenKey(resolveScreen('g:c', groups, arr)!)).toBe('g:a');
    // a tab hidden with its group is not a lone-tab screen either
    expect(screenKey(resolveScreen('t:o0', groups, arr)!)).toBe('g:a');
    // nothing else to show: no screen at all (the intro), not the hidden group
    const only = [closed('c', 1)];
    expect(resolveScreen('g:c', only, arrange(only, [s('o', { groupId: 'c', groupSlot: 0, status: 'orphaned' })]))).toBeNull();
    expect(screenKey(resolveScreen('g:a', groups, arr)!)).toBe('g:a');
  });

  it('screens come back once the group is open again', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2)];
    const reopened = groups.map((x) => (x.id === 'c' ? { ...x, closedAt: null } : x));
    const arr = arrange(reopened, rows);
    expect(screenKey(resolveScreen('g:c', reopened, arr)!)).toBe('g:c');
    expect(arr.slots.get('c')!.map((r) => r?.id ?? null)).toEqual(['o0', 'o1', null, null]);
  });

  it('launchTarget never targets a closed group', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2)];
    const arr = arrange(groups, rows);
    expect(launchTarget(groups, arr, { kind: 'group', id: 'c' }, 0)).toBeNull();
    expect(launchTarget(groups, arr, { kind: 'group', id: 'a' }, 2)).toEqual({ groupId: 'a', slot: 2 });
  });

  it('planDrop reorders the open groups only and drops nothing onto a closed one', () => {
    const groups = [g('a', 'four', 1), closed('c', 100, 2), g('b', 'two', 3)];
    const arr = arrange(groups, rows);
    expect(planDrop(groups, arr, { kind: 'group', id: 'a' }, { kind: 'group', groupId: 'b', after: true }))
      .toEqual({ kind: 'order', order: ['b', 'a'] });
    expect(planDrop(groups, arr, { kind: 'tab', sid: 'u' }, { kind: 'slot', groupId: 'c', slot: 2 })).toBeNull();
    expect(planDrop(groups, arr, { kind: 'group', id: 'c' }, { kind: 'group', groupId: 'a', after: true })).toBeNull();
  });

  it('openIn keeps the open groups; closedGroupsOf lists the closed ones, newest first', () => {
    const groups = [g('a', 'four', 1), closed('c1', 100, 2), closed('c2', 300, 3), closed('c3', 200, 4), g('b', 'two', 5)];
    const arr = arrange(groups, []);
    expect(openIn(groups, arr).map((x) => x.id)).toEqual(['a', 'b']);
    expect(closedGroupsOf(groups, arr).map((x) => x.id)).toEqual(['c2', 'c3', 'c1']);
    const withRunning = arrange(groups, [s('r', { groupId: 'c2', groupSlot: 0 })]);
    expect(openIn(groups, withRunning).map((x) => x.id)).toEqual(['a', 'c2', 'b']);
    expect(closedGroupsOf(groups, withRunning).map((x) => x.id)).toEqual(['c3', 'c1']);
  });

  it('names count closed groups too', () => {
    const gs = [{ ...closed('c', 1), name: '그룹 1' }, { ...g('b'), name: '그룹 2' }];
    expect(nameTaken(gs, '그룹 1')).toBe(true);
    expect(nextGroupName(gs)).toBe('그룹 3');
  });

  it('closedAgo reads as a relative time', () => {
    const now = 10 * 86_400_000;
    expect(closedAgo(now - 5_000, now)).toBe('방금');
    expect(closedAgo(now - 5 * 60_000, now)).toBe('5분 전');
    expect(closedAgo(now - 3 * 3_600_000, now)).toBe('3시간 전');
    expect(closedAgo(now - 2 * 86_400_000, now)).toBe('2일 전');
    expect(closedAgo(now + 60_000, now)).toBe('방금');
  });
});
