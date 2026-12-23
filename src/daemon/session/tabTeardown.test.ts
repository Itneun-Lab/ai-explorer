import { describe, expect, it, vi } from 'vitest';
import type { EventLog } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { LiveTab, TabRegistry } from './liveTab.js';
import { TabEvents } from './tabEvents.js';
import { TabTeardown } from './tabTeardown.js';

function setup() {
  const calls: string[] = [];
  const registry = new TabRegistry();
  const events = new TabEvents();
  const heard: SessionEvent[] = [];
  const logOf = (): EventLog => ({
    tryWrite: (input: { ts: number; kind: SessionEvent['kind']; payload: Record<string, unknown> }) => {
      calls.push(`write:${input.kind}`);
      return { event: { seq: 1, ts: input.ts, kind: input.kind, payload: input.payload }, error: null };
    },
    close: () => { calls.push('log.close'); },
  }) as unknown as EventLog;

  const seenWhen: Record<string, { live: boolean; held: boolean }> = {};
  const probe = (name: string, sid: string): void => {
    calls.push(name);
    seenWhen[name] = { live: registry.live(sid) !== undefined, held: registry.held(sid) !== undefined };
  };
  const work = { forget: (sid: string) => probe('work.forget', sid), clear: () => { calls.push('work.clear'); } };
  const activity = { forget: (sid: string) => probe('activity.forget', sid), clear: () => { calls.push('activity.clear'); } };
  const agyTasks = { forget: (sid: string) => probe('agyTasks.forget', sid) };
  const signalHub = { forget: (sid: string) => probe('hub.forget', sid) };
  vi.spyOn(events, 'dropListeners').mockImplementation((sid) => probe('listeners.drop', sid));
  vi.spyOn(events, 'forgetHealth').mockImplementation((sid) => probe('health.forget', sid));
  vi.spyOn(events, 'clear').mockImplementation(() => { calls.push('events.clear'); });
  events.subscribe('t1', (e) => { heard.push(e); calls.push(`heard:${e.kind}`); });
  const teardown = new TabTeardown({ registry, events, work, activity, agyTasks, signalHub });

  let n = 0;
  const tab = (over: { nonce?: string; wait?: boolean; register?: boolean } = {}): LiveTab => {
    const t = new LiveTab(`t${++n}`, 'claude', logOf());
    t.ptyId = `pty-${n}`;
    if (over.nonce) t.nonce = over.nonce;
    if (over.wait) t.waits = new Set();
    if (over.register !== false) registry.add(t);
    return t;
  };
  return { calls, registry, teardown, tab, heard, seenWhen, mockNothing: () => undefined };
}

describe('TabTeardown.end', () => {
  it('exit: the last event first, then the log closes, the tab stops being live before the work state goes, and everything else follows', () => {
    const s = setup();
    const t = s.tab();
    s.teardown.end(t, { kind: 'exit', code: 3, ts: 5 });
    expect(s.calls).toEqual([
      'write:exit', 'heard:exit', 'log.close', 'health.forget', 'listeners.drop',
      'activity.forget', 'work.forget', 'agyTasks.forget', 'hub.forget',
    ]);
    expect(s.heard[0]).toMatchObject({ kind: 'exit', ts: 5, payload: { code: 3 } });
    // Not live from `health.forget` on... but still held by everyone who
    // reads its own state, until the end.
    expect(s.seenWhen['work.forget']).toEqual({ live: false, held: true });
    expect(s.seenWhen['hub.forget']).toEqual({ live: false, held: true });
    expect(s.registry.size).toBe(0);
    expect(t.log).toBeNull();
    expect(t.live).toBe(false);
  });

  it('exit: a tab with no log writes nothing and does not stop', () => {
    const s = setup();
    const t = s.tab();
    t.log = null;
    s.teardown.end(t, { kind: 'exit', code: 0, ts: 1 });
    expect(s.calls).not.toContain('write:exit');
    expect(s.registry.size).toBe(0);
  });

  it('exit: cancels what waits on the tab', async () => {
    const s = setup();
    const t = s.tab();
    const waiting = new Promise<boolean>((resolve) => { t.waits = new Set([() => resolve(false)]); });
    s.teardown.end(t, { kind: 'exit', code: 0, ts: 1 });
    await expect(waiting).resolves.toBe(false);
    expect(t.waits).toBeNull();
  });

  it('start-failed: no exit event, never registered, the log closed quietly after the rest', () => {
    const s = setup();
    const t = s.tab({ register: false });
    s.teardown.end(t, { kind: 'start-failed' });
    expect(s.calls).toEqual([
      'health.forget', 'listeners.drop', 'activity.forget', 'work.forget', 'agyTasks.forget', 'hub.forget', 'log.close',
    ]);
    expect(s.heard).toEqual([]);
    expect(s.registry.size).toBe(0);
  });

  it('start-failed: a log that will not close does not hide the failure', () => {
    const s = setup();
    const t = s.tab({ register: false });
    t.log = { close: () => { throw new Error('EBUSY'); } } as unknown as EventLog;
    expect(() => s.teardown.end(t, { kind: 'start-failed' })).not.toThrow();
  });

  it('quit: nothing written, no work-state "gone", no log warning cleared per tab; the signal mark only of a tab with a nonce or a delivery wait', () => {
    const s = setup();
    const plain = s.tab();
    s.teardown.end(plain, { kind: 'quit' });
    expect(s.calls).toEqual(['log.close', 'listeners.drop', 'agyTasks.forget']);
    const withNonce = s.tab({ nonce: 'n' });
    s.calls.length = 0;
    s.teardown.end(withNonce, { kind: 'quit' });
    expect(s.calls).toEqual(['log.close', 'listeners.drop', 'agyTasks.forget', 'hub.forget']);
    const withWait = s.tab({ wait: true });
    s.calls.length = 0;
    s.teardown.end(withWait, { kind: 'quit' });
    expect(s.calls).toEqual(['log.close', 'listeners.drop', 'agyTasks.forget', 'hub.forget']);
  });

  it('quit: a log that will not close does not stop the rest', () => {
    const s = setup();
    const t = s.tab();
    t.log = { close: () => { throw new Error('EBUSY'); } } as unknown as EventLog;
    expect(() => s.teardown.end(t, { kind: 'quit' })).not.toThrow();
    expect(s.registry.size).toBe(0);
  });
});

describe('TabTeardown.endAll', () => {
  it('ends every live tab, then clears the shared trackers silently and the registry', () => {
    const s = setup();
    const a = s.tab();
    const b = s.tab();
    s.teardown.endAll();
    expect(s.calls.filter((c) => c === 'log.close')).toHaveLength(2);
    expect(s.calls.slice(-3)).toEqual(['activity.clear', 'work.clear', 'events.clear']);
    expect(s.calls).not.toContain('work.forget');
    expect(s.calls).not.toContain('write:exit');
    expect(s.registry.size).toBe(0);
    expect([a.live, b.live]).toEqual([false, false]);
  });

  it('is harmless with no tabs', () => {
    const s = setup();
    expect(() => s.teardown.endAll()).not.toThrow();
  });
});
