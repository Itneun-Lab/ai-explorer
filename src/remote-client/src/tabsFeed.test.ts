import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabsFeed } from './tabsFeed';
import { FakeSocket, makeFakeSocket } from './fakeSocket';
import type { RemoteTab } from './types';

const tab = (id: string): RemoteTab => ({
  id, name: id, tool: 'claude', ai: true, group: null, state: 'idle', canInstruct: true, canKeys: true, canEsc: true, reason: null, workAt: null,
});

let tabs: RemoteTab[][];
let connected: boolean[];
let checkAuth: ReturnType<typeof vi.fn>;
let feed: TabsFeed;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.reset();
  tabs = [];
  connected = [];
  checkAuth = vi.fn(async () => true);
  feed = new TabsFeed({
    url: 'ws://h/api/events',
    onTabs: (t) => tabs.push(t),
    onConnected: (c) => connected.push(c),
    checkAuth,
    makeSocket: makeFakeSocket,
  });
  feed.start();
});

afterEach(() => {
  feed.stop();
  vi.useRealTimers();
});

describe('TabsFeed', () => {
  it('passes every tabs message on and reports the connection', () => {
    const ws = FakeSocket.last();
    expect(ws.url).toBe('ws://h/api/events');
    ws.open();
    ws.emit({ t: 'tabs', tabs: [tab('a')] });
    ws.emit({ t: 'tabs', tabs: [tab('a'), tab('b')] });
    ws.emit({ t: 'other' });
    ws.onmessage?.({ data: '{bad' });
    expect(tabs.map((l) => l.map((t) => t.id))).toEqual([['a'], ['a', 'b']]);
    expect(connected).toEqual([true]);
    expect(ws.sent).toEqual([]);
  });

  it('reconnects 3 s after a drop, checking the device first', async () => {
    FakeSocket.last().open();
    FakeSocket.last().drop();
    expect(connected).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkAuth).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stops when the device is no longer paired', async () => {
    checkAuth.mockResolvedValue(false);
    FakeSocket.last().drop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('keeps retrying while the PC cannot be reached, waiting longer each time', async () => {
    FakeSocket.last().drop();
    await vi.advanceTimersByTimeAsync(3_000);
    FakeSocket.last().drop();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(3);
  });

  /** Drops the current socket and returns how many ms the next connect took (0 = not within 70 s). */
  const waitAfterDrop = async (): Promise<number> => {
    const n = FakeSocket.all.length;
    FakeSocket.last().drop();
    for (let ms = 1_000; ms <= 70_000; ms += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      if (FakeSocket.all.length > n) return ms;
    }
    return 0;
  };

  it('waits 3 s, then 6, 12, 24, 48 and at most 60 s between failed retries', async () => {
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) waits.push(await waitAfterDrop());
    expect(waits).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000]);
  });

  it('starts again at 3 s once a connection delivers the tab list', async () => {
    await waitAfterDrop();
    await waitAfterDrop();
    await waitAfterDrop(); // the next wait would be 24 s
    FakeSocket.last().open();
    FakeSocket.last().emit({ t: 'tabs', tabs: [tab('a')] });
    expect(await waitAfterDrop()).toBe(3_000);
    expect(await waitAfterDrop()).toBe(6_000);
  });

  it('a socket that opens but sends no tab list does not shorten the wait', async () => {
    await waitAfterDrop();
    await waitAfterDrop();
    FakeSocket.last().open();
    expect(await waitAfterDrop()).toBe(12_000);
  });

  it('poke reconnects at once; the waits go on from there, not from 3 s', async () => {
    await waitAfterDrop();
    await waitAfterDrop(); // the next wait would be 12 s
    FakeSocket.last().drop();
    feed.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(await waitAfterDrop()).toBe(24_000);
  });

  it('reports a drop only once while retrying', async () => {
    FakeSocket.last().drop();
    await vi.advanceTimersByTimeAsync(3_000);
    FakeSocket.last().drop();
    expect(connected).toEqual([false]);
  });

  it('poke reconnects at once while waiting', async () => {
    FakeSocket.last().drop();
    feed.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stop closes the socket and nothing comes back', async () => {
    const ws = FakeSocket.last();
    feed.stop();
    expect(ws.closedByClient).toBe(true);
    ws.drop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(connected).toEqual([]);
  });
});
