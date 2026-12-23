import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WriteQueue, safeChunkLength, type WriteQueueHost } from './WriteQueue';

// The queue's end-to-end behavior (through TerminalInstance, with ws messages
// in and term.write out) is pinned in TerminalInstance.test.ts; these cover the
// queue on its own seams.

describe('safeChunkLength', () => {
  it('returns the whole string when it fits', () => {
    expect(safeChunkLength('abc', 10)).toBe(3);
  });

  it('cuts at the limit', () => {
    expect(safeChunkLength('abcdef', 4)).toBe(4);
  });

  it('backs off one when the cut would split a surrogate pair', () => {
    const s = 'ab😀cd'; // 😀 is the pair at indices 2 and 3
    expect(safeChunkLength(s, 3)).toBe(2);
    expect(safeChunkLength(s, 4)).toBe(4);
  });

  it('gives 0 rather than splitting a pair at limit 1', () => {
    expect(safeChunkLength('😀', 1)).toBe(0);
    expect(safeChunkLength('abc', 0)).toBe(0);
  });
});

describe('WriteQueue', () => {
  let writes: { data: string; done?: () => void }[];
  let hidden: boolean;
  let held: string;
  let replayDone: ReturnType<typeof vi.fn>;
  let before: ReturnType<typeof vi.fn>;
  let rafs: (() => void)[];
  let host: WriteQueueHost;

  const frame = (): void => { const run = rafs; rafs = []; for (const f of run) f(); };
  const settle = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const ackAll = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      const w = writes.find((x) => x.done);
      if (!w) return;
      const d = w.done!; delete w.done; d(); await settle();
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    writes = []; hidden = false; held = ''; rafs = [];
    replayDone = vi.fn(); before = vi.fn();
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { rafs.push(cb); return rafs.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { /* the tests flush frames themselves */ });
    host = {
      write: (data, done) => { writes.push({ data, ...(done ? { done } : {}) }); },
      beforeWrite: before as () => void,
      refresh: () => {},
      scrollToBottom: () => {},
      takeHeldTail: () => { const t = held; held = ''; return t; },
      isHidden: () => hidden,
      onReplayDone: replayDone as () => void,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts in replay with history pending', () => {
    const q = new WriteQueue(host, 'x');
    expect(q.inReplay).toBe(true);
    expect(q.historyPending).toBe(true);
  });

  it('ignores empty data', async () => {
    const q = new WriteQueue(host, 'x');
    q.endReplay(); await ackAll();
    q.enqueue('');
    frame(); vi.advanceTimersByTime(1000);
    expect(writes).toEqual([]);
  });

  it('endReplay appends the guard\'s held tail and does nothing the second time', async () => {
    const q = new WriteQueue(host, 'x');
    q.enqueue('a'); q.enqueue('b');
    held = '\x1b[?25h';
    q.endReplay(); q.endReplay();
    await settle();
    expect(writes.map((w) => w.data)).toEqual(['ab\x1b[?25h']);
    expect(q.inReplay).toBe(false);
    expect(q.historyPending).toBe(true); // until the parser acknowledged it
    await ackAll();
    expect(q.historyPending).toBe(false);
    expect(replayDone).toHaveBeenCalledTimes(1);
  });

  it('the watchdog ends the replay by itself', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const q = new WriteQueue(host, 'abc12345');
    q.startReplayWatchdog();
    q.enqueue('late');
    vi.advanceTimersByTime(10_000);
    await settle();
    expect(writes.map((w) => w.data)).toEqual(['late']);
    expect(warn.mock.calls[0]?.[0]).toContain('abc12345');
    warn.mockRestore();
  });

  it('a started watchdog is cancelled by endReplay', async () => {
    const q = new WriteQueue(host, 'x');
    q.startReplayWatchdog();
    q.endReplay(); await ackAll();
    q.enqueue('live');
    vi.advanceTimersByTime(60_000);
    expect(writes.map((w) => w.data)).toEqual(['live']); // only the fallback write, no second flush
  });

  it('calls beforeWrite for every chunk handed over', async () => {
    const q = new WriteQueue(host, 'x');
    q.endReplay(); await ackAll();
    before.mockClear();
    q.enqueue('x'.repeat(70_000));
    frame();
    expect(before).toHaveBeenCalledTimes(1);
    await ackAll();
    frame();
    expect(before).toHaveBeenCalledTimes(2);
  });

  it('dispose drops what is pending and stops a running history drain', async () => {
    const q = new WriteQueue(host, 'x');
    q.enqueue('y'.repeat(70_000));
    q.endReplay();
    await settle();
    expect(writes).toHaveLength(1);
    q.dispose();
    await ackAll();
    expect(writes).toHaveLength(1);
    expect(replayDone).not.toHaveBeenCalled();
  });

  it('hidden: live output is written at once, but not while history is still being parsed', async () => {
    const q = new WriteQueue(host, 'x');
    q.enqueue('h');
    q.endReplay(); await settle();
    hidden = true;
    q.enqueue('live');
    expect(writes.map((w) => w.data)).toEqual(['h']);
    q.drainAllForHidden();
    expect(writes.map((w) => w.data)).toEqual(['h']);
    await ackAll();
    expect(writes.map((w) => w.data)).toEqual(['h', 'live']);
  });

  describe('a terminal that stopped taking writes', () => {
    let stalled: ReturnType<typeof vi.fn>;
    let q: WriteQueue;
    const live = async (): Promise<void> => { q.endReplay(); await ackAll(); await settle(); };
    beforeEach(() => {
      stalled = vi.fn();
      q = new WriteQueue({ ...host, onStalled: stalled as () => void }, 't');
    });
    afterEach(() => q.dispose());

    it('is reported once, after a confirming second look', async () => {
      await live();
      q.enqueue('a'); frame();
      expect(writes.at(-1)!.data).toBe('a');
      vi.advanceTimersByTime(19_000);
      expect(stalled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_100);
      expect(stalled).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(600_000);
      expect(stalled).toHaveBeenCalledTimes(1);
    });

    it('also while the history goes in', async () => {
      q.enqueue('history'); q.endReplay(); await settle();
      vi.advanceTimersByTime(21_000);
      expect(stalled).toHaveBeenCalledTimes(1);
      expect(replayDone).not.toHaveBeenCalled();
    });

    it('not while writes keep finishing, however slowly, nor when idle', async () => {
      await live();
      for (let i = 0; i < 5; i++) {
        q.enqueue('a'); frame();
        vi.advanceTimersByTime(18_000);
        await ackAll();
      }
      vi.advanceTimersByTime(600_000);
      expect(stalled).not.toHaveBeenCalled();
    });

    it('not while the window is hidden; once it is shown again', async () => {
      await live();
      hidden = true;
      q.enqueue('a');
      vi.advanceTimersByTime(600_000);
      expect(stalled).not.toHaveBeenCalled();
      hidden = false;
      vi.advanceTimersByTime(36_000);
      expect(stalled).toHaveBeenCalledTimes(1);
    });

    it('not after dispose', async () => {
      await live();
      q.enqueue('a'); frame();
      q.dispose();
      vi.advanceTimersByTime(60_000);
      expect(stalled).not.toHaveBeenCalled();
    });
  });
});
