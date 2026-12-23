import { describe, expect, it } from 'vitest';
import { applyReplaced, type ReplacedDeps } from './replacedTab';

function fake(over: { active?: Record<string, string | null>; screen?: string | null; pane?: string | null; groups?: boolean; focused?: string | null } = {}) {
  const state = {
    active: { ...(over.active ?? {}) } as Record<string, string | null>,
    screen: over.screen ?? null,
    pane: over.pane === undefined ? 'p1' : over.pane,
    placed: [] as Array<[string, string]>,
    moved: [] as Array<[string, string]>,
  };
  const deps: ReplacedDeps = {
    placeReplaced: async (o, n) => { state.placed.push([o, n]); },
    paneOf: () => state.pane,
    panes: () => ['p1', 'p2'],
    focusedPane: () => over.focused ?? null,
    activeByPane: () => state.active,
    setActive: (p, id) => { state.active[p] = id; },
    movePane: async (id, p) => { state.moved.push([id, p]); state.pane = p; },
    savedScreen: () => state.screen,
    setSavedScreen: (k) => { state.screen = k; },
    groupsMode: () => over.groups ?? false,
  };
  return { state, deps };
}

describe('applyReplaced', () => {
  it('a pane showing the old tab shows the new one; other panes are left alone', async () => {
    const { state, deps } = fake({ active: { p1: 'A', p2: 'X' } });
    await applyReplaced('A', 'A2', deps);
    expect(state.placed).toEqual([['A', 'A2']]);
    expect(state.active).toEqual({ p1: 'A2', p2: 'X' });
    expect(state.moved).toEqual([]);
  });

  it('a tab the user switched away from meanwhile stays switched', async () => {
    const { state, deps } = fake({ active: { p1: 'A' } });
    deps.placeReplaced = async () => { state.active['p1'] = 'B'; };
    await applyReplaced('A', 'A2', deps);
    expect(state.active).toEqual({ p1: 'B' });
  });

  it('a lone-tab screen follows the tab', async () => {
    const { state, deps } = fake({ screen: 't:A', groups: true });
    await applyReplaced('A', 'A2', deps);
    expect(state.screen).toBe('t:A2');
    const other = fake({ screen: 'g:grp', groups: true });
    await applyReplaced('A', 'A2', other.deps);
    expect(other.state.screen).toBe('g:grp');
  });

  it('a tab whose pane is not in this layout moves to the focused pane, else the first', async () => {
    const a = fake({ pane: 'pane-gone', focused: 'p2' });
    await applyReplaced('A', 'A2', a.deps);
    expect(a.state.moved).toEqual([['A2', 'p2']]);
    const b = fake({ pane: null });
    await applyReplaced('A', 'A2', b.deps);
    expect(b.state.moved).toEqual([['A2', 'p1']]);
  });

  it('never moves panes in 세로탭 그룹, nor a tab not listed yet', async () => {
    const g = fake({ pane: 'pane-gone', groups: true });
    await applyReplaced('A', 'A2', g.deps);
    expect(g.state.moved).toEqual([]);
    const n = fake();
    n.deps.paneOf = () => undefined;
    await applyReplaced('A', 'A2', n.deps);
    expect(n.state.moved).toEqual([]);
  });

  it('running it twice gives the same result', async () => {
    const { state, deps } = fake({ active: { p1: 'A' }, screen: 't:A' });
    await applyReplaced('A', 'A2', deps);
    await applyReplaced('A', 'A2', deps);
    expect(state.active).toEqual({ p1: 'A2' });
    expect(state.screen).toBe('t:A2');
    expect(state.moved).toEqual([]);
  });
});
