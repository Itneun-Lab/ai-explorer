import { describe, it, expect, vi } from 'vitest';
import type { SessionEvent, SessionStatus } from '../types/session.js';
import type { ScreenStep } from '../session/lastScreen.js';
import { makeScreenWatcher, type ScreenMsg, type ScreenWatcherDeps } from './screenStream.js';

const ev = (seq: number, kind: SessionEvent['kind'], payload: Record<string, unknown>): SessionEvent => ({ seq, ts: seq, kind, payload });
const out = (seq: number, data: string): SessionEvent => ev(seq, 'output', { data });
const input = (seq: number, data: string): SessionEvent => ev(seq, 'input', { data });
const size = (seq: number, cols: number, rows: number, kind: 'spawn' | 'resize' = 'resize'): SessionEvent => ev(seq, kind, { cols, rows });

/** A SessionManager stand-in: rows by id, a log, live listeners, mutations. */
function fakeSm(init: { rows: Record<string, SessionStatus>; log?: SessionEvent[]; screen?: ScreenStep[] | null }) {
  const rows = new Map(Object.entries(init.rows));
  const log = init.log ?? [];
  const listeners = new Map<string, Set<(e: SessionEvent) => void>>();
  const mutations = new Set<() => void>();
  let duringRead: ((emit: (id: string, e: SessionEvent) => void) => void) | null = null;
  let readThrows = false;
  /** maxBytes of each readTail call, in order. */
  const reads: number[] = [];
  const emit = (id: string, e: SessionEvent): void => { for (const l of [...(listeners.get(id) ?? [])]) l(e); };
  const deps: ScreenWatcherDeps = {
    getSession: (id) => {
      const status = rows.get(id);
      return status ? { status } : null;
    },
    subscribe: (id, l) => {
      let set = listeners.get(id);
      if (!set) { set = new Set(); listeners.set(id, set); }
      set.add(l);
      return () => { listeners.get(id)?.delete(l); };
    },
    // Like readLogTail: whole lines from the end, one line = its JSON + '\n'.
    readTail: (_id, maxBytes) => {
      reads.push(maxBytes);
      if (readThrows) throw new Error('log gone');
      const events: SessionEvent[] = [];
      let used = 0;
      for (let i = log.length - 1; i >= 0; i--) {
        const n = JSON.stringify(log[i]).length + 1;
        if (used + n > maxBytes) break;
        used += n;
        events.unshift(log[i]!);
      }
      duringRead?.(emit);
      return { events, complete: events.length === log.length };
    },
    lastScreen: (id) => (rows.has(id) ? (init.screen ?? []) : null),
    onMutation: (cb) => { mutations.add(cb); return () => { mutations.delete(cb); }; },
  };
  return {
    deps,
    emit,
    setStatus(id: string, s: SessionStatus | null): void {
      if (s === null) rows.delete(id); else rows.set(id, s);
      for (const cb of [...mutations]) cb();
    },
    mutate(): void { for (const cb of [...mutations]) cb(); },
    listenerCount: (id: string) => listeners.get(id)?.size ?? 0,
    mutationCount: () => mutations.size,
    onRead(fn: (emit: (id: string, e: SessionEvent) => void) => void): void { duringRead = fn; },
    failRead(): void { readThrows = true; },
    reads,
  };
}

function watch(sm: ReturnType<typeof fakeSm>, id: string, tail?: { readBytes: number; maxBytes: number }) {
  const msgs: ScreenMsg[] = [];
  const end = vi.fn();
  const stop = makeScreenWatcher(sm.deps, tail)(id, (m) => msgs.push(m), end);
  return { msgs, end, stop };
}

describe('screen watcher: reads only the end of the log', () => {
  const lineOf = (e: SessionEvent): number => JSON.stringify(e).length + 1;

  it('by default asks for a bounded window, never the whole log', () => {
    const sm = fakeSm({ rows: { t1: 'running' }, log: [size(1, 80, 24, 'spawn'), out(2, 'a')] });
    watch(sm, 't1');
    expect(sm.reads).toEqual([4 * 1024 * 1024]);
  });

  it('widens the window until the size the output was written at is in it', () => {
    const log = [size(1, 90, 20, 'spawn'), ...Array.from({ length: 8 }, (_, i) => out(i + 2, 'x'.repeat(50)))];
    const sm = fakeSm({ rows: { t1: 'running' }, log });
    const outs = log.slice(1).reduce((n, e) => n + lineOf(e), 0);
    // The first window holds only part of the output; the whole log needs 4x.
    const w = watch(sm, 't1', { readBytes: Math.ceil(outs / 2), maxBytes: outs * 8 });
    expect(sm.reads).toEqual([Math.ceil(outs / 2), Math.ceil(outs / 2) * 2, Math.ceil(outs / 2) * 4]);
    expect(w.msgs[0]).toEqual({ t: 'size', cols: 90, rows: 20 });
    expect(w.msgs.at(-1)).toEqual({ t: 'ready' });
  });

  it('stops at the cap and still shows the output it has', () => {
    const log = [size(1, 90, 20, 'spawn'), ...Array.from({ length: 8 }, (_, i) => out(i + 2, 'y'.repeat(50)))];
    const sm = fakeSm({ rows: { t1: 'running' }, log });
    const one = lineOf(log[1]!);
    const w = watch(sm, 't1', { readBytes: one, maxBytes: one * 3 });
    expect(sm.reads).toEqual([one, one * 2, one * 3]);
    expect(w.msgs.some((m) => m.t === 'size')).toBe(false);
    expect(w.msgs).toContainEqual({ t: 'data', d: 'y'.repeat(150) });
    expect(w.msgs.at(-1)).toEqual({ t: 'ready' });
  });
});

describe('screen watcher: running tab', () => {
  it('replays size and output, then ready, and never sends what the PC user typed', () => {
    const sm = fakeSm({
      rows: { t1: 'running' },
      log: [size(1, 80, 24, 'spawn'), out(2, 'hello '), input(3, 'secret-typed'), out(4, 'world')],
    });
    const w = watch(sm, 't1');
    expect(w.stop).toBeTypeOf('function');
    expect(w.msgs).toEqual([
      { t: 'size', cols: 80, rows: 24 },
      { t: 'data', d: 'hello world' },
      { t: 'ready' },
    ]);
    sm.emit('t1', input(5, 'more-secret'));
    sm.emit('t1', out(6, '!'));
    expect(w.msgs.at(-1)).toEqual({ t: 'data', d: '!' });
    expect(JSON.stringify(w.msgs)).not.toContain('secret');
    expect(w.end).not.toHaveBeenCalled();
  });

  it('an event that arrives after subscribing but before the replay ends is sent once, in order', () => {
    const sm = fakeSm({
      rows: { t1: 'running' },
      log: [size(1, 100, 30, 'spawn'), out(2, 'a'), out(3, 'b')],
    });
    // While the log is being read: seq 3 (also in the log) and seq 4 (not yet).
    sm.onRead((emit) => { emit('t1', out(3, 'b')); emit('t1', input(4, 'typed')); emit('t1', out(5, 'c')); });
    const w = watch(sm, 't1');
    expect(w.msgs).toEqual([
      { t: 'size', cols: 100, rows: 30 },
      { t: 'data', d: 'ab' },
      { t: 'data', d: 'c' },
      { t: 'ready' },
    ]);
  });

  it('live output goes out as data and a resize as size', () => {
    const sm = fakeSm({ rows: { t1: 'running' }, log: [size(1, 80, 24, 'spawn')] });
    const w = watch(sm, 't1');
    sm.emit('t1', out(2, 'x'));
    sm.emit('t1', size(3, 120, 40));
    sm.emit('t1', out(4, ''));
    sm.emit('t1', ev(5, 'resize', { cols: 0, rows: 40 }));
    sm.emit('t1', ev(6, 'resize', { cols: '80', rows: 24 }));
    expect(w.msgs.slice(2)).toEqual([
      { t: 'data', d: 'x' },
      { t: 'size', cols: 120, rows: 40 },
    ]);
  });

  it('exit sends ended once, closes, and unsubscribes everything', () => {
    const sm = fakeSm({ rows: { t1: 'running' }, log: [size(1, 80, 24, 'spawn')] });
    const w = watch(sm, 't1');
    expect(sm.listenerCount('t1')).toBe(1);
    expect(sm.mutationCount()).toBe(1);
    sm.emit('t1', ev(2, 'exit', { code: 0 }));
    // kill() also announces a mutation right after the exit event
    sm.setStatus('t1', 'exited');
    sm.emit('t1', out(3, 'late'));
    expect(w.msgs.filter((m) => m.t === 'ended')).toHaveLength(1);
    expect(w.msgs.at(-1)).toEqual({ t: 'ended' });
    expect(w.end).toHaveBeenCalledTimes(1);
    expect(sm.listenerCount('t1')).toBe(0);
    expect(sm.mutationCount()).toBe(0);
    w.stop!();
  });

  it('a running tab that goes to standby (or whose row goes away) ends the view', () => {
    const sm = fakeSm({ rows: { t1: 'running', t2: 'running' }, log: [] });
    const a = watch(sm, 't1');
    const b = watch(sm, 't2');
    sm.mutate(); // some other change: nothing happens
    expect(a.msgs).toEqual([{ t: 'ready' }]);
    sm.setStatus('t1', 'orphaned');
    expect(a.msgs.at(-1)).toEqual({ t: 'ended' });
    expect(a.end).toHaveBeenCalledTimes(1);
    expect(b.msgs).toEqual([{ t: 'ready' }]);
    sm.setStatus('t2', null);
    expect(b.msgs.at(-1)).toEqual({ t: 'ended' });
    expect(sm.listenerCount('t1') + sm.listenerCount('t2') + sm.mutationCount()).toBe(0);
  });

  it('an exit already waiting in the race window ends the view without ready', () => {
    const sm = fakeSm({ rows: { t1: 'running' }, log: [size(1, 80, 24, 'spawn'), out(2, 'a')] });
    sm.onRead((emit) => { emit('t1', ev(3, 'exit', { code: 1 })); });
    const w = watch(sm, 't1');
    expect(w.msgs).toEqual([{ t: 'size', cols: 80, rows: 24 }, { t: 'data', d: 'a' }, { t: 'ended' }]);
    expect(w.end).toHaveBeenCalledTimes(1);
    expect(sm.listenerCount('t1')).toBe(0);
  });

  it('a log that cannot be read still gives live output', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const sm = fakeSm({ rows: { t1: 'running' }, log: [out(1, 'old')] });
      sm.failRead();
      const w = watch(sm, 't1');
      expect(w.msgs).toEqual([{ t: 'ready' }]);
      sm.emit('t1', out(2, 'new'));
      expect(w.msgs.at(-1)).toEqual({ t: 'data', d: 'new' });
    } finally { errSpy.mockRestore(); }
  });

  it('stop unsubscribes, may be called twice, and nothing is sent afterwards', () => {
    const sm = fakeSm({ rows: { t1: 'running' }, log: [] });
    const w = watch(sm, 't1');
    w.stop!();
    w.stop!();
    expect(sm.listenerCount('t1')).toBe(0);
    expect(sm.mutationCount()).toBe(0);
    sm.emit('t1', out(1, 'x'));
    sm.setStatus('t1', 'orphaned');
    expect(w.msgs).toEqual([{ t: 'ready' }]);
    expect(w.end).not.toHaveBeenCalled();
  });
});

describe('screen watcher: standby and closed tabs', () => {
  it('sends the last screen, then ready, and stays open without subscribing to output', () => {
    const sm = fakeSm({ rows: { t1: 'orphaned' }, screen: [{ cols: 90, rows: 20 }, { data: 'last words' }, { data: '' }] });
    const w = watch(sm, 't1');
    expect(w.msgs).toEqual([
      { t: 'size', cols: 90, rows: 20 },
      { t: 'data', d: 'last words' },
      { t: 'ready' },
    ]);
    expect(sm.listenerCount('t1')).toBe(0);
    sm.mutate(); // nothing about this tab changed
    expect(w.msgs).toHaveLength(3);
    expect(w.end).not.toHaveBeenCalled();
  });

  it('ends when the tab is reopened (its row changes or goes away)', () => {
    const sm = fakeSm({ rows: { t1: 'orphaned', t2: 'orphaned' }, screen: [] });
    const a = watch(sm, 't1');
    const b = watch(sm, 't2');
    sm.setStatus('t1', 'exited');
    expect(a.msgs).toEqual([{ t: 'ready' }, { t: 'ended' }]);
    expect(a.end).toHaveBeenCalledTimes(1);
    sm.setStatus('t2', null);
    expect(b.msgs).toEqual([{ t: 'ready' }, { t: 'ended' }]);
    expect(sm.mutationCount()).toBe(0);
  });
});

describe('screen watcher: no such tab', () => {
  it('returns null for an unknown id and for a row that has ended for good', () => {
    const sm = fakeSm({ rows: { gone: 'exited' } });
    const w = watch(sm, 'nope');
    expect(w.stop).toBeNull();
    expect(w.msgs).toEqual([]);
    expect(watch(sm, 'gone').stop).toBeNull();
    expect(sm.mutationCount()).toBe(0);
  });
});
