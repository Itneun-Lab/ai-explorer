import { describe, it, expect, vi } from 'vitest';
import { SessionsStore } from './sessionsStore.svelte';
import type { HttpClient } from '../api/httpClient';
import type { SessionRow } from '../api/types';

function row(id: string, paneId = 'pane-only', status: 'running' | 'orphaned' = 'running'): SessionRow {
  return { id, tool: 'claude', cwd: '/x', paneId, status } as unknown as SessionRow;
}

/** A daemon whose list is `server` (the order the daemon would send). */
function fakeDaemon(server: SessionRow[]) {
  const client = {
    listSessions: vi.fn(async () => server.map((s) => ({ ...s }))),
    acceptRestore: vi.fn(),
    restartSession: vi.fn(),
    setTabModel: vi.fn(),
  };
  /** The old row ends and a new one starts, listed first (newest). */
  const reopen = (oldId: string, newId: string): string => {
    const i = server.findIndex((s) => s.id === oldId);
    const old = server[i]!;
    server.splice(i, 1);
    server.unshift({ ...old, id: newId, status: 'running' });
    return newId;
  };
  return { client, reopen, store: new SessionsStore(client as unknown as HttpClient) };
}

const ids = (store: SessionsStore): string[] => store.sessions.map((s) => s.id);
const dim = { cols: 80, rows: 24 };

describe('sessionsStore — tab order from the daemon', () => {
  const at = (s: SessionRow, tabOrder: number | null, pinnedAt: number | null = null): SessionRow =>
    ({ ...s, tabOrder, pinnedAt });

  it('shows a pane’s tabs by their stored place, not the list order (running first, latest first)', async () => {
    const server = [at(row('C'), 3), at(row('A'), 1), at(row('B', 'pane-only', 'orphaned'), 2)];
    const { store } = fakeDaemon(server);
    await store.refresh();
    expect(store.tabsInPane('pane-only').map((s) => s.id)).toEqual(['A', 'B', 'C']);
    // The list itself keeps the daemon's order (most recent picks rely on it).
    expect(ids(store)).toEqual(['C', 'A', 'B']);
  });

  it('pinned tabs stay first in pin order; a row with no place goes after the rest', async () => {
    const server = [at(row('N'), null), at(row('C'), 3), at(row('P'), 9, 5), at(row('A'), 1), at(row('Q'), 2, 1)];
    const { store } = fakeDaemon(server);
    await store.refresh();
    expect(store.tabsInPane('pane-only').map((s) => s.id)).toEqual(['Q', 'P', 'A', 'C', 'N']);
  });
});

describe('sessionsStore — a reopened tab keeps its place', () => {
  it('다시 열기 puts the new row where the old one was, not at the end', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockImplementation(async () => reopen('B', 'B2'));
    expect(await store.acceptRestore('B', dim)).toBe('B2');
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
  });

  it('↻ (restart) does the same', async () => {
    const server = [row('A'), row('B'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.restartSession.mockImplementation(async () => reopen('A', 'A2'));
    await store.restart('A', dim);
    expect(ids(store)).toEqual(['A2', 'B', 'C']);
    client.restartSession.mockImplementation(async () => reopen('C', 'C2'));
    await store.restart('C', dim);
    expect(ids(store)).toEqual(['A2', 'B', 'C2']);
  });

  it('이 CLI 기본모델 변경 on a running tab (a new id) does the same, and sends the choice and size', async () => {
    const server = [row('A'), row('B'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.setTabModel.mockImplementation(async () => ({ id: reopen('B', 'B2') }));
    expect(await store.setModel('B', { model: 'opus', effort: 'high', ...dim })).toBe('B2');
    expect(client.setTabModel).toHaveBeenCalledWith('B', { model: 'opus', effort: 'high', cols: 80, rows: 24 });
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
  });

  it('이 CLI 기본모델 변경 on a tab with no process keeps its id and its place, and reads the list again', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned'), row('C')];
    const { client, store } = fakeDaemon(server);
    await store.refresh();
    client.setTabModel.mockImplementation(async () => {
      server[1] = { ...server[1]!, model: 'sonnet' } as SessionRow;
      return { id: 'B' };
    });
    expect(await store.setModel('B', { model: 'sonnet', effort: null, ...dim })).toBe('B');
    expect(ids(store)).toEqual(['A', 'B', 'C']);
    expect(store.sessions[1]!.model).toBe('sonnet');
    expect(client.listSessions).toHaveBeenCalledTimes(2);
  });

  it('a refused 이 CLI 기본모델 변경 changes nothing in the list', async () => {
    const server = [row('A'), row('B')];
    const { client, store } = fakeDaemon(server);
    await store.refresh();
    client.setTabModel.mockRejectedValue(new Error('boom'));
    await expect(store.setModel('A', { model: 'opus', effort: null, ...dim })).rejects.toThrow('boom');
    expect(ids(store)).toEqual(['A', 'B']);
    expect(client.listSessions).toHaveBeenCalledTimes(1);
  });

  it('keeps each pane’s order when panes share the list', async () => {
    const server = [row('A', 'p1'), row('X', 'p2', 'orphaned'), row('B', 'p1'), row('Y', 'p2')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockImplementation(async () => reopen('X', 'X2'));
    await store.acceptRestore('X', dim);
    expect(store.tabsInPane('p2').map((s) => s.id)).toEqual(['X2', 'Y']);
    expect(store.tabsInPane('p1').map((s) => s.id)).toEqual(['A', 'B']);
  });

  it('moves it back if another refresh listed it first, at the end', async () => {
    const server = [row('A', 'pane-only', 'orphaned'), row('B'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockImplementation(async () => {
      reopen('A', 'A2');
      await store.refresh(); // e.g. a refresh from another tab's action
      return 'A2';
    });
    await store.acceptRestore('A', dim);
    expect(ids(store)).toEqual(['A2', 'B', 'C']);
  });

  it('a neighbour that is gone: falls back to the other one, then to the index', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned'), row('C'), row('D')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockImplementation(async () => {
      server.splice(server.findIndex((s) => s.id === 'A'), 1); // A closed meanwhile
      return reopen('B', 'B2');
    });
    await store.acceptRestore('B', dim);
    expect(ids(store)).toEqual(['B2', 'C', 'D']);
  });

  it('two tabs reopened at once both keep their places', async () => {
    const server = [row('A', 'pane-only', 'orphaned'), row('B', 'pane-only', 'orphaned'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    let releaseA!: () => void;
    const aDone = new Promise<void>((r) => { releaseA = r; });
    client.acceptRestore.mockImplementation(async (id: string) => {
      if (id === 'A') { await aDone; return reopen('A', 'A2'); }
      return reopen('B', 'B2');
    });
    const a = store.acceptRestore('A', dim);
    await store.acceptRestore('B', dim); // B finishes first; A is still the old row
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
    releaseA();
    await a;
    expect(ids(store)).toEqual(['A2', 'B2', 'C']);
  });

  it('three side by side reopened at once, answers in any order', async () => {
    const server = [row('X'), row('A', 'pane-only', 'orphaned'), row('B', 'pane-only', 'orphaned'), row('C', 'pane-only', 'orphaned'), row('Y')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    const gates = new Map<string, () => void>();
    client.acceptRestore.mockImplementation(async (id: string) => {
      reopen(id, `${id}2`); // the daemon is done with all three at once…
      await new Promise<void>((r) => gates.set(id, r)); // …the answers come later
      return `${id}2`;
    });
    const a = store.acceptRestore('A', dim);
    const b = store.acceptRestore('B', dim);
    const c = store.acceptRestore('C', dim);
    gates.get('B')!(); await b;
    gates.get('A')!(); await a;
    gates.get('C')!(); await c;
    expect(ids(store)).toEqual(['X', 'A2', 'B2', 'C2', 'Y']);
  });

  it('two neighbours reopened at once, both listed at the end before either answer', async () => {
    for (const first of ['A', 'B']) {
      const server = [row('A', 'pane-only', 'orphaned'), row('B', 'pane-only', 'orphaned'), row('C')];
      const { client, reopen, store } = fakeDaemon(server);
      await store.refresh();
      const gates = new Map<string, () => void>();
      client.acceptRestore.mockImplementation(async (id: string) => {
        reopen(id, `${id}2`);
        await new Promise<void>((r) => gates.set(id, r));
        return `${id}2`;
      });
      const a = store.acceptRestore('A', dim);
      const b = store.acceptRestore('B', dim);
      await store.refresh(); // a sessions-changed refresh: both new rows, no answer yet
      expect(ids(store)).toEqual(['C', 'B2', 'A2']);
      const second = first === 'A' ? 'B' : 'A';
      gates.get(first)!();
      gates.get(second)!();
      await Promise.all([a, b]);
      expect(ids(store), `answers ${first} first`).toEqual(['A2', 'B2', 'C']);
    }
  });

  it('other panes’ tabs closing meanwhile do not move it past its own pane’s next tab', async () => {
    const server = [row('X', 'p2'), row('B', 'p1', 'orphaned'), row('Y', 'p2'), row('C', 'p1')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockImplementation(async () => {
      for (const gone of ['X', 'Y']) server.splice(server.findIndex((s) => s.id === gone), 1);
      return reopen('B', 'B2');
    });
    await store.acceptRestore('B', dim);
    expect(store.tabsInPane('p1').map((s) => s.id)).toEqual(['B2', 'C']);
  });

  it('a list answer older than one already applied does not bring the old tab back', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    // A refresh asked before the reopen, answered after it: the old list.
    const before = server.map((s) => ({ ...s }));
    let answerLate!: () => void;
    client.listSessions.mockImplementationOnce(() => new Promise((r) => { answerLate = () => r(before); }));
    const late = store.refresh();
    client.acceptRestore.mockImplementation(async () => reopen('B', 'B2'));
    await store.acceptRestore('B', dim);
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
    answerLate();
    await late;
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
  });

  it('a list that fails right after the reopen: the next one still puts it back', async () => {
    const server = [row('A'), row('B'), row('C')];
    const { client, reopen, store } = fakeDaemon(server);
    await store.refresh();
    client.restartSession.mockImplementation(async () => reopen('B', 'B2'));
    client.listSessions.mockRejectedValueOnce(new Error('HTTP 503'));
    await expect(store.restart('B', dim)).rejects.toThrow('HTTP 503');
    await store.refresh();
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
  });

  it('a failed reopen changes nothing', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned')];
    const { client, store } = fakeDaemon(server);
    await store.refresh();
    client.acceptRestore.mockRejectedValue(new Error('HTTP 500'));
    await expect(store.acceptRestore('B', dim)).rejects.toThrow('HTTP 500');
    expect(ids(store)).toEqual(['A', 'B']);
  });

  it('a tab a schedule reopened (session-replaced) takes the old one’s place, even with sessions-changed racing it', async () => {
    const server = [row('A'), row('B', 'pane-only', 'orphaned'), row('C')];
    const { reopen, store } = fakeDaemon(server);
    await store.refresh();
    reopen('B', 'B2');
    // session-replaced first, then the same reopen's sessions-changed.
    const placed = store.placeReplaced('B', 'B2');
    const changed = store.refresh();
    await Promise.all([placed, changed]);
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
    // A repeat changes nothing.
    await store.placeReplaced('B', 'B2');
    expect(ids(store)).toEqual(['A', 'B2', 'C']);
  });

  it('a new tab still goes to the end', async () => {
    const server = [row('A'), row('B')];
    const { store } = fakeDaemon(server);
    await store.refresh();
    server.unshift(row('N'));
    await store.refresh();
    expect(ids(store)).toEqual(['A', 'B', 'N']);
  });
});
