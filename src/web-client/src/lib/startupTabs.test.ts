import { describe, it, expect } from 'vitest';
import type { SessionRow } from './api/types';
import { pickRunningTabs, pickStartupTabs } from './startupTabs';

function s(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: 'p1',
    tabLabel: id, cliSessionId: null, status: 'orphaned', exitCode: null,
    createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, standbyAt: null, ...over,
  };
}
const ids = (r: { restore: SessionRow[]; rest: SessionRow[] }) =>
  ({ restore: r.restore.map((x) => x.id), rest: r.rest.map((x) => x.id) });
const none = () => false;

describe('pickStartupTabs', () => {
  it('brings back the tab each pane showed, not the one with the latest output', () => {
    const sessions = [
      s('seen', { lastSeenAt: 100 }),
      s('night', { lastSeenAt: 900 }), // a schedule ran here after the user left
      s('other', { paneId: 'p2', lastSeenAt: 5 }),
    ];
    const r = pickStartupTabs(sessions, new Map([['p1', 'seen'], ['p2', 'other']]), none);
    expect(ids(r)).toEqual({ restore: ['seen', 'other'], rest: [] });
  });

  it('a tab closed on purpose that was shown comes back closed', () => {
    const r = pickStartupTabs([s('a', { standbyAt: 5 }), s('b')], new Map([['p1', 'a']]), none);
    expect(ids(r)).toEqual({ restore: [], rest: ['a'] });
  });

  it('no record, or a recorded tab that is not one of the pane’s closed tabs: nothing', () => {
    const sessions = [
      s('a'), s('b', { paneId: 'p2' }), s('c', { paneId: 'p3' }), s('moved', { paneId: 'p4' }),
      s('live', { paneId: 'p3', status: 'running' }), s('d', { paneId: 'p4' }),
    ];
    const shown = new Map([['p2', 'gone'], ['p3', 'live'], ['p4', 'moved-away']]);
    const r = pickStartupTabs(sessions, shown, none);
    expect(ids(r)).toEqual({ restore: [], rest: [] });
    // The record names a tab now in another pane.
    expect(ids(pickStartupTabs([s('x', { paneId: 'p2' }), s('y')], new Map([['p1', 'x']]), none)))
      .toEqual({ restore: [], rest: [] });
  });

  it('skips a pane that already shows a tab', () => {
    const r = pickStartupTabs([s('a')], new Map([['p1', 'a']]), (p) => p === 'p1');
    expect(ids(r)).toEqual({ restore: [], rest: [] });
  });
});

describe('pickRunningTabs', () => {
  const run = (id: string, over: Partial<SessionRow> = {}) => s(id, { status: 'running', ...over });

  it('shows the running tab the pane showed last, not the first one', () => {
    const sessions = [run('night'), run('seen'), run('x', { paneId: 'p2' })];
    expect(pickRunningTabs(sessions, new Map([['p1', 'seen']]), true))
      .toEqual(new Map([['p1', 'seen'], ['p2', 'x']]));
  });

  it('leaves the pane empty for auto-restore when the shown tab is a closed one', () => {
    const sessions = [run('night'), s('seen')];
    const shown = new Map([['p1', 'seen']]);
    expect(pickRunningTabs(sessions, shown, true)).toEqual(new Map());
    // Auto-restore off (or the groups screen): the running tab, as before.
    expect(pickRunningTabs(sessions, shown, false)).toEqual(new Map([['p1', 'night']]));
  });

  it('no record, or a record naming a tab elsewhere or gone: the first running tab', () => {
    const sessions = [run('a'), run('b'), run('c', { paneId: 'p2' }), s('d', { paneId: 'p3' })];
    expect(pickRunningTabs(sessions, new Map(), true)).toEqual(new Map([['p1', 'a'], ['p2', 'c']]));
    expect(pickRunningTabs(sessions, new Map([['p1', 'c'], ['p2', 'gone']]), true))
      .toEqual(new Map([['p1', 'a'], ['p2', 'c']]));
  });
});
