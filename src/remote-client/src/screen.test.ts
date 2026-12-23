import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenFeed, splitForWrite, type ScreenStatus, type ScreenTerm } from './screen';
import { FakeSocket, makeFakeSocket } from './fakeSocket';

class FakeTerm implements ScreenTerm {
  log: string[] = [];
  resize(cols: number, rows: number): void { this.log.push(`size ${cols}x${rows}`); }
  write(data: string, cb?: () => void): void { this.log.push(`data ${data}`); cb?.(); }
  reset(): void { this.log.push('reset'); }
}

let term: FakeTerm;
let statuses: ScreenStatus[];
let ended: ReturnType<typeof vi.fn>;
let written: ReturnType<typeof vi.fn>;
let feed: ScreenFeed;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.reset();
  term = new FakeTerm();
  statuses = [];
  ended = vi.fn();
  written = vi.fn();
  feed = new ScreenFeed({
    url: 'ws://h/api/tabs/t1/screen',
    term,
    onStatus: (s) => statuses.push(s),
    onEnded: ended,
    onWritten: written,
    makeSocket: makeFakeSocket,
  });
  feed.start();
});

afterEach(() => {
  feed.stop();
  vi.useRealTimers();
});

describe('ScreenFeed', () => {
  it('applies size and data, then goes live on ready', () => {
    const ws = FakeSocket.last();
    expect(ws.url).toBe('ws://h/api/tabs/t1/screen');
    ws.open();
    ws.emit({ t: 'size', cols: 120, rows: 30 });
    ws.emit({ t: 'data', d: 'hello' });
    ws.emit({ t: 'ready' });
    expect(term.log).toEqual(['size 120x30', 'data hello']);
    expect(written).toHaveBeenCalled();
    expect(statuses).toEqual(['connecting', 'live']);
  });

  it('never sends anything on the socket (read-only, no resize)', () => {
    const ws = FakeSocket.last();
    ws.open();
    ws.emit({ t: 'size', cols: 80, rows: 24 });
    ws.emit({ t: 'data', d: 'x' });
    ws.emit({ t: 'ready' });
    ws.emit({ t: 'size', cols: 100, rows: 40 });
    expect(ws.sent).toEqual([]);
  });

  it('ignores malformed messages and sizes', () => {
    const ws = FakeSocket.last();
    ws.onmessage?.({ data: 'not json' });
    ws.emit({ t: 'size', cols: 0, rows: 24 });
    ws.emit({ t: 'size', cols: 'a', rows: 24 });
    ws.emit({ t: 'data', d: 5 });
    expect(term.log).toEqual([]);
  });

  it('on ended after ready: tells the caller, reconnects once and replaces the screen', () => {
    const first = FakeSocket.last();
    first.emit({ t: 'size', cols: 80, rows: 24 });
    first.emit({ t: 'data', d: 'live' });
    first.emit({ t: 'ready' });
    first.emit({ t: 'ended' });
    expect(ended).toHaveBeenCalledTimes(1);
    expect(first.closedByClient).toBe(true);
    expect(FakeSocket.all).toHaveLength(2);

    const second = FakeSocket.last();
    second.emit({ t: 'size', cols: 80, rows: 24 });
    second.emit({ t: 'data', d: 'last screen' });
    second.emit({ t: 'ready' });
    // The past screen is sent again on every connect: reset before writing it.
    expect(term.log).toEqual(['size 80x24', 'data live', 'reset', 'size 80x24', 'data last screen']);
    expect(statuses.at(-1)).toBe('live');
  });

  it('does not loop when the reconnect ends at once (tab gone)', () => {
    const first = FakeSocket.last();
    first.emit({ t: 'data', d: 'kept' });
    first.emit({ t: 'ready' });
    first.emit({ t: 'ended' });
    const second = FakeSocket.last();
    second.emit({ t: 'ended' });
    second.drop();
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses.at(-1)).toBe('ended');
    // The screen we had stays: nothing reset it.
    expect(term.log).toEqual(['data kept']);
  });

  it('a first connection that ends without ready does not reconnect', () => {
    FakeSocket.last().emit({ t: 'ended' });
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('ended');
  });

  it('reconnects 3 s after a drop and resets before the replay', () => {
    const first = FakeSocket.last();
    first.emit({ t: 'data', d: 'a' });
    first.emit({ t: 'ready' });
    first.drop();
    expect(statuses.at(-1)).toBe('dropped');
    vi.advanceTimersByTime(2_999);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.last().emit({ t: 'size', cols: 80, rows: 24 });
    expect(term.log).toEqual(['data a', 'reset', 'size 80x24']);
  });

  it('stays "dropped" through failed retries until a reconnect is ready', () => {
    const first = FakeSocket.last();
    first.emit({ t: 'ready' });
    first.drop();
    // the server is still down: every retry fails (waits 3, 6, 12 s)
    for (const wait of [3_000, 6_000, 12_000]) {
      vi.advanceTimersByTime(wait);
      FakeSocket.last().drop();
    }
    expect(statuses).toEqual(['connecting', 'live', 'dropped', 'dropped', 'dropped', 'dropped']);
    vi.advanceTimersByTime(24_000);
    FakeSocket.last().emit({ t: 'ready' });
    expect(statuses.at(-1)).toBe('live');
    // a later reconnect after an "ended" says connecting again
    FakeSocket.last().emit({ t: 'ended' });
    expect(statuses.at(-1)).toBe('connecting');
  });

  /** Drops the current socket and returns how many ms the next connect took (0 = not within 70 s). */
  const waitAfterDrop = (): number => {
    const n = FakeSocket.all.length;
    FakeSocket.last().drop();
    for (let ms = 1_000; ms <= 70_000; ms += 1_000) {
      vi.advanceTimersByTime(1_000);
      if (FakeSocket.all.length > n) return ms;
    }
    return 0;
  };

  it('waits 3 s, then 6, 12, 24, 48 and at most 60 s between failed retries', () => {
    const waits = [1, 2, 3, 4, 5, 6, 7].map(() => waitAfterDrop());
    expect(waits).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000]);
  });

  it('starts again at 3 s once a connection delivers the whole screen', () => {
    waitAfterDrop();
    waitAfterDrop();
    waitAfterDrop(); // the next wait would be 24 s
    FakeSocket.last().emit({ t: 'size', cols: 80, rows: 24 });
    FakeSocket.last().emit({ t: 'ready' });
    expect(waitAfterDrop()).toBe(3_000);
    expect(waitAfterDrop()).toBe(6_000);
  });

  it('a socket that opens but never delivers the screen does not shorten the wait', () => {
    waitAfterDrop();
    waitAfterDrop();
    FakeSocket.last().open();
    FakeSocket.last().emit({ t: 'size', cols: 80, rows: 24 }); // dropped mid-replay
    expect(waitAfterDrop()).toBe(12_000);
  });

  it('poke reconnects at once; the waits go on from there, not from 3 s', () => {
    waitAfterDrop();
    waitAfterDrop(); // the next wait would be 12 s
    FakeSocket.last().drop();
    feed.poke();
    expect(waitAfterDrop()).toBe(24_000);
  });

  it('poke reconnects at once while waiting after a drop', () => {
    FakeSocket.last().drop();
    feed.poke();
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stop closes the socket and cancels the retry', () => {
    const ws = FakeSocket.last();
    ws.drop();
    feed.stop();
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('stop closes an open socket and later events are ignored', () => {
    const ws = FakeSocket.last();
    feed.stop();
    expect(ws.closedByClient).toBe(true);
    ws.emit({ t: 'data', d: 'late' });
    ws.drop();
    vi.advanceTimersByTime(10_000);
    expect(term.log).toEqual([]);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe('splitForWrite', () => {
  it('keeps short data whole', () => {
    expect(splitForWrite('abc', 10)).toEqual(['abc']);
  });

  it('splits long data without cutting a surrogate pair', () => {
    const s = 'ab😀cd'; // 😀 is two UTF-16 units at index 2..3
    const parts = splitForWrite(s, 3);
    expect(parts.join('')).toBe(s);
    for (const p of parts) expect(/[\ud800-\udbff]$/.test(p)).toBe(false);
  });
});
