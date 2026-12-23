import { describe, expect, it } from 'vitest';
import {
  afterShow, agoText, goBack, groupsBefore, panesBefore, refusalText, type GroupsView, type PanesView,
} from './standbyView';
import type { Screen } from './groups/groupModel';
import type { StandbyRefusal } from './api/types';

function panes(active: Record<string, string | null>, focused: string | null = 'L', maximized: string | null = null) {
  const v: PanesView & { active: Record<string, string | null> } = {
    active: { ...active },
    focusedPaneId: focused,
    maximizedPaneId: maximized,
    getActive: (p) => v.active[p] ?? null,
    setActive: (p, sid) => { v.active[p] = sid; },
    setFocused: (p) => { v.focusedPaneId = p; },
  };
  return v;
}

function groups(screen: Screen | null, slot: number | null = 0, maximized: number | null = null,
  slots: Record<string, number | null> = {}) {
  const v: GroupsView & { current: Screen | null } = {
    current: screen,
    get screen() { return v.current; },
    focusedSlot: slot,
    maximizedSlot: maximized,
    show: (s, sl) => {
      const changed = JSON.stringify(s) !== JSON.stringify(v.current);
      v.current = s;
      if (changed) v.maximizedSlot = null;
      if (sl !== undefined) v.focusedSlot = sl;
    },
    slotsOf: (s) => (s.id in slots ? slots[s.id]! : 4),
  };
  return v;
}

const all = () => true;

/** 보기 in 영역별 탭 as focusTab does it. */
function peekPanes(v: ReturnType<typeof panes>, pane: string, sid: string) {
  const before = panesBefore(v, pane, sid);
  if (v.maximizedPaneId && v.maximizedPaneId !== pane) v.maximizedPaneId = pane;
  v.setActive(pane, sid);
  v.setFocused(pane);
  return afterShow(before, v, groups(null));
}

describe('영역별 탭: 보기 then back', () => {
  it('another pane: its earlier tab comes back and the keyboard returns to the first pane', () => {
    const v = panes({ L: 'mine', R: 'r-old' }, 'L');
    const back = peekPanes(v, 'R', 'offered');
    expect(goBack(back, { panes: v, groups: groups(null), canShow: all })).toBe(true);
    expect(v.active).toEqual({ L: 'mine', R: 'r-old' });
    expect(v.focusedPaneId).toBe('L');
  });

  it('same pane: the tab the user was on comes back', () => {
    const v = panes({ L: 'mine' }, 'L');
    const back = peekPanes(v, 'L', 'offered');
    goBack(back, { panes: v, groups: groups(null), canShow: all });
    expect(v.active.L).toBe('mine');
  });

  it('restores 최대화 as it was', () => {
    const v = panes({ L: 'mine', R: 'x' }, 'L', 'L');
    const back = peekPanes(v, 'R', 'offered');
    expect(v.maximizedPaneId).toBe('R');
    goBack(back, { panes: v, groups: groups(null), canShow: all });
    expect(v.maximizedPaneId).toBe('L');
  });

  it('does nothing once another tab shows in that pane', () => {
    const v = panes({ L: 'mine', R: 'r-old' }, 'L');
    const back = peekPanes(v, 'R', 'offered');
    v.setActive('R', 'picked-later');
    expect(goBack(back, { panes: v, groups: groups(null), canShow: all })).toBe(false);
    expect(v.active.R).toBe('picked-later');
    expect(v.focusedPaneId).toBe('R');
  });

  it('does nothing once the user works in another pane, or changed 최대화', () => {
    const v = panes({ L: 'mine', R: 'r-old', B: 'b' }, 'L');
    const back = peekPanes(v, 'R', 'offered');
    v.setFocused('B');
    expect(goBack(back, { panes: v, groups: groups(null), canShow: all })).toBe(false);
    expect(v.focusedPaneId).toBe('B');
    expect(v.active.R).toBe('offered');

    const w = panes({ L: 'mine', R: 'r-old' }, 'L');
    const back2 = peekPanes(w, 'R', 'offered');
    w.maximizedPaneId = 'R';
    expect(goBack(back2, { panes: w, groups: groups(null), canShow: all })).toBe(false);
  });

  it('keeps the offered tab shown when the earlier one can no longer be drawn', () => {
    const v = panes({ L: 'mine', R: 'gone' }, 'L');
    const back = peekPanes(v, 'R', 'offered');
    goBack(back, { panes: v, groups: groups(null), canShow: (sid) => sid !== 'gone' });
    expect(v.active.R).toBe('offered');
    expect(v.focusedPaneId).toBe('L');
  });
});

describe('세로탭 그룹: 보기 then back', () => {
  function peek(g: ReturnType<typeof groups>, screen: Screen, slot?: number) {
    const before = groupsBefore(g);
    g.show(screen, slot);
    return afterShow(before, panes({}), g);
  }

  it('the earlier screen, slot and 최대화 come back', () => {
    const g = groups({ kind: 'group', id: 'g1' }, 2, 2);
    const back = peek(g, { kind: 'group', id: 'g2' }, 1);
    expect(goBack(back, { panes: panes({}), groups: g, canShow: all })).toBe(true);
    expect(g.current).toEqual({ kind: 'group', id: 'g1' });
    expect(g.focusedSlot).toBe(2);
    expect(g.maximizedSlot).toBe(2);
  });

  it('does nothing once the user has gone to another screen or slot', () => {
    const g = groups({ kind: 'group', id: 'g1' });
    const back = peek(g, { kind: 'tab', id: 'offered' });
    g.show({ kind: 'group', id: 'g3' }, 0);
    expect(goBack(back, { panes: panes({}), groups: g, canShow: all })).toBe(false);
    expect(g.current).toEqual({ kind: 'group', id: 'g3' });

    const h = groups({ kind: 'group', id: 'g2' }, 0);
    const back2 = peek(h, { kind: 'group', id: 'g1' }, 2);
    h.focusedSlot = 1; // another slot of the same group
    expect(goBack(back2, { panes: panes({}), groups: h, canShow: all })).toBe(false);
    expect(h.current).toEqual({ kind: 'group', id: 'g1' });
  });

  it('a group cut to two slots meanwhile: slot and 최대화 kept within it', () => {
    const slots: Record<string, number | null> = {};
    const g = groups({ kind: 'group', id: 'g1' }, 3, 3, slots);
    const back = peek(g, { kind: 'group', id: 'g2' }, 0);
    slots.g1 = 2;
    expect(goBack(back, { panes: panes({}), groups: g, canShow: all })).toBe(true);
    expect(g.current).toEqual({ kind: 'group', id: 'g1' });
    expect(g.focusedSlot).toBe(0);
    expect(g.maximizedSlot).toBe(null);
  });

  it('a screen that is gone is not gone back to', () => {
    const slots: Record<string, number | null> = {};
    const g = groups({ kind: 'group', id: 'g1' }, 1, null, slots);
    const back = peek(g, { kind: 'group', id: 'g2' }, 0);
    slots.g1 = null;
    expect(goBack(back, { panes: panes({}), groups: g, canShow: all })).toBe(false);
    expect(g.current).toEqual({ kind: 'group', id: 'g2' });
  });
});

describe('texts', () => {
  it('has a sentence for every refusal', () => {
    const reasons: StandbyRefusal[] = [
      'closed', 'no-conversation', 'background', 'working', 'input', 'typed', 'process', 'not-ready', 'withdrawn',
    ];
    for (const r of reasons) expect(refusalText(r).length).toBeGreaterThan(5);
  });

  it('says how long ago', () => {
    expect(agoText(20_000)).toBe('방금');
    expect(agoText(12 * 60_000)).toBe('12분 전');
    expect(agoText(60 * 60_000)).toBe('1시간 전');
    expect(agoText(65 * 60_000)).toBe('1시간 5분 전');
    expect(agoText(-5)).toBe('방금');
  });
});
