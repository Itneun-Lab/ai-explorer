import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOVER_DELAY_MS, TAB_INFO_TTL_MS, TabInfoStore } from './tabInfoStore.svelte';
import { HttpError, type HttpClient } from '../api/httpClient';
import type { TabInfo } from '../api/types';

const U1 = '11111111-2222-4333-8444-555555555555';
const U2 = '99999999-8888-4777-8666-555555555555';

function info(id: string, title: string | null = 'T', conversationId: string | null = U1): TabInfo {
  return {
    id, tabLabel: id, tool: 'claude', command: null, profile: null, cwd: '/x', state: 'running',
    createdAt: 1, lastSeenAt: 2, logDir: `/l/${id}`, conversation: { id: conversationId, title },
  };
}

const claude = (id: string, cliSessionId: string | null | undefined = U1) => ({ id, tool: 'claude', cliSessionId });

function setup(answer: (id: string) => Promise<TabInfo> = async (id) => info(id)) {
  const getTabInfo = vi.fn(answer);
  const store = new TabInfoStore({ getTabInfo } as unknown as HttpClient);
  /** The mouse rests long enough, and the answer arrives. */
  const rest = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS); };
  return { store, getTabInfo, rest };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('tabInfoStore', () => {
  it('opens and closes the window for a tab', () => {
    const { store } = setup();
    expect(store.sid).toBeNull();
    store.open('a');
    expect(store.sid).toBe('a');
    store.close();
    expect(store.sid).toBeNull();
  });

  it('hover fetches only after the mouse has rested; before that there is nothing', async () => {
    const { store, getTabInfo } = setup();
    expect(store.peek('a')).toBeNull();
    store.hover(claude('a'));
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS - 1);
    expect(getTabInfo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    expect(store.peek('a')?.id).toBe('a');
  });

  it('leaving cancels the wait; sweeping across tabs asks only about the one rested on', async () => {
    const { store, getTabInfo, rest } = setup();
    store.hover(claude('a'));
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS - 10);
    store.leave();
    await rest();
    expect(getTabInfo).not.toHaveBeenCalled();

    store.hover(claude('a'));
    store.leave();
    store.hover(claude('b'));
    store.leave();
    store.hover(claude('c'));
    await rest();
    expect(getTabInfo.mock.calls.map((c) => c[0])).toEqual(['c']);
  });

  it('a tab with no CLI conversation (a terminal) is never asked about', async () => {
    const { store, getTabInfo, rest } = setup();
    for (const tool of ['shell', 'cursor', 'opencode']) store.hover({ id: tool, tool, cliSessionId: null });
    await rest();
    expect(getTabInfo).not.toHaveBeenCalled();
    for (const tool of ['claude', 'codex', 'agy']) {
      store.hover({ id: tool, tool, cliSessionId: null });
      await rest();
    }
    expect(getTabInfo.mock.calls.map((c) => c[0])).toEqual(['claude', 'codex', 'agy']);
  });

  it('hover again within the cache time asks nothing; after it, asks again and replaces', async () => {
    let title = 'old';
    const { store, getTabInfo, rest } = setup(async (id) => info(id, title));
    store.hover(claude('a'));
    await rest();
    expect(store.peek('a')?.conversation?.title).toBe('old');
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    // The next hover's wait ends 1 ms short of the cache time (counted from the answer).
    await vi.advanceTimersByTimeAsync(TAB_INFO_TTL_MS - HOVER_DELAY_MS - 1);
    title = 'new';
    store.hover(claude('a'));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    expect(store.peek('a')?.conversation?.title).toBe('old');
    // One more hover: now past it.
    store.hover(claude('a'));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(2);
    expect(store.peek('a')?.conversation?.title).toBe('new');
  });

  it('the conversation changed (/clear): info naming the old id is not shown and is asked for again at once, inside the cache time', async () => {
    let current = U1;
    const { store, getTabInfo, rest } = setup(async (id) => info(id, 'T', current));
    store.hover(claude('a', U1));
    await rest();
    expect(store.peek('a', U1)?.conversation?.id).toBe(U1);
    expect(getTabInfo).toHaveBeenCalledTimes(1);

    // The row now has another id; the daemon too.
    current = U2;
    expect(store.peek('a', U2)).toBeNull(); // the old id is not shown for the new row
    store.hover(claude('a', U2));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(2);
    expect(store.peek('a', U2)?.conversation?.id).toBe(U2);

    // Same id again, inside the cache time: no new request.
    store.hover(claude('a', U2));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(2);
  });

  it('a row id that is no conversation id counts as none, as the daemon reports it (no endless asking)', async () => {
    const { store, getTabInfo, rest } = setup(async (id) => info(id, null, null));
    store.hover(claude('a', 'not-an-id'));
    await rest();
    store.hover(claude('a', 'not-an-id'));
    await rest();
    store.hover(claude('a', null));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    expect(store.peek('a', 'not-an-id')).not.toBeNull();
  });

  it('a request under way is joined, by hover and by the window', async () => {
    let release!: (i: TabInfo) => void;
    const { store, getTabInfo, rest } = setup(() => new Promise<TabInfo>((r) => { release = r; }));
    store.hover(claude('a'));
    await rest();
    const p = store.load('a');
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    release(info('a'));
    expect((await p).id).toBe('a');
  });

  it('load always asks (the window wants the present), even inside the cache time', async () => {
    const { store, getTabInfo } = setup();
    await store.load('a');
    await store.load('a');
    expect(getTabInfo).toHaveBeenCalledTimes(2);
  });

  it('a gone tab (404): load rejects and the held info is dropped', async () => {
    let gone = false;
    const { store } = setup(async (id) => {
      if (gone) throw new HttpError(404, `/api/sessions/${id}/info`, '', '{"error":"not found"}');
      return info(id);
    });
    await store.load('a');
    expect(store.peek('a')).not.toBeNull();
    gone = true;
    await expect(store.load('a')).rejects.toBeInstanceOf(HttpError);
    expect(store.peek('a')).toBeNull();
  });

  it('any other failure (daemon busy, 500, no answer) keeps the held info', async () => {
    let fail: Error | null = null;
    const { store } = setup(async (id) => {
      if (fail) throw fail;
      return info(id, 'kept');
    });
    await store.load('a');
    fail = new Error('boom');
    await expect(store.load('a')).rejects.toThrow('boom');
    expect(store.peek('a')?.conversation?.title).toBe('kept');
    fail = new HttpError(500, '/api/sessions/a/info', '', '{"error":"x"}');
    await expect(store.load('a')).rejects.toBeInstanceOf(HttpError);
    expect(store.peek('a')?.conversation?.title).toBe('kept');
  });

  it('a failed hover is silent (no unhandled rejection) and is asked again next time', async () => {
    let fail = true;
    const { store, getTabInfo, rest } = setup(async (id) => {
      if (fail) throw new Error('boom');
      return info(id);
    });
    store.hover(claude('a'));
    await rest();
    expect(getTabInfo).toHaveBeenCalledTimes(1);
    fail = false;
    store.hover(claude('a'));
    await rest();
    expect(store.peek('a')).not.toBeNull();
    expect(getTabInfo).toHaveBeenCalledTimes(2);
  });
});
