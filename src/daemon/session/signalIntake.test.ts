import { describe, expect, it, vi } from 'vitest';
import type { CliState } from './liveTab.js';
import type { CliSignal } from './signalHub.js';
import { SignalIntake, type SignalIntakeHost, type SignalTab } from './signalIntake.js';

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';

function setup(over: Partial<SignalIntakeHost> = {}, tool = 'claude') {
  const tab: SignalTab = { id: 't1', tool, signalConv: undefined, agyContext: null, pasteMode: undefined };
  let row: { cliSessionId: string | null } | null = { cliSessionId: null };
  let hubListener: ((s: CliSignal) => void) | null = null;
  let state: CliState | null = 'up';
  const store = {
    getSession: vi.fn(() => row) as unknown as SignalIntakeHost['store']['getSession'],
    setCliSessionId: vi.fn((_id: string, c: string | null) => { row = { cliSessionId: c }; }),
  };
  const work = {
    isTracked: vi.fn(() => true), track: vi.fn(), signal: vi.fn(),
    isSignalled: vi.fn(() => true), clearSignalled: vi.fn(),
  };
  const hub = { onSignal: (cb: (s: CliSignal) => void) => { hubListener = cb; return () => undefined; }, forget: vi.fn() };
  const emitMutation = vi.fn();
  const host: SignalIntakeHost = {
    store, now: () => 777, work, signalHub: hub, signalEnv: undefined,
    live: (id) => (id === 't1' ? tab : undefined),
    held: (id) => (id === 't1' ? tab : undefined),
    cliState: () => state,
    emitMutation,
    ...over,
  };
  const intake = new SignalIntake(host);
  const send = (sig: Partial<CliSignal> & { cli: CliSignal['cli'] }): void =>
    hubListener!({ tab: 't1', ev: 'x', t: 1, data: null, ...sig });
  return { intake, store, work, hub, emitMutation, tab, send, setState: (s: CliState | null) => { state = s; } };
}

describe('SignalIntake', () => {
  it('a signal of a tab that is not live is dropped', () => {
    const s = setup();
    s.send({ cli: 'claude', tab: 'other', ev: 'Stop' });
    expect(s.work.signal).not.toHaveBeenCalled();
  });

  it('claude SessionStart: the id goes to the row once, and the work state hears the signal after', () => {
    const s = setup();
    const heard: string[] = [];
    s.intake.onReceived((sig) => heard.push(sig.ev));
    s.send({ cli: 'claude', ev: 'SessionStart', data: { session_id: U.toUpperCase() } });
    s.send({ cli: 'claude', ev: 'SessionStart', data: { session_id: U } });
    expect(s.store.setCliSessionId).toHaveBeenCalledTimes(1);
    expect(s.store.setCliSessionId).toHaveBeenCalledWith('t1', U);
    expect(s.emitMutation).toHaveBeenCalledTimes(1);
    expect(s.work.signal).toHaveBeenCalledTimes(2);
    expect(heard).toEqual(['SessionStart', 'SessionStart']);
    s.send({ cli: 'claude', ev: 'SessionStart', data: { session_id: V } });
    expect(s.store.setCliSessionId).toHaveBeenLastCalledWith('t1', V);
  });

  it('agy: tracked from its first signal; an empty conversation id never clears one; the context size is kept', () => {
    const track = vi.fn();
    const s = setup({ work: { isTracked: () => false, track, signal: vi.fn(), isSignalled: () => true, clearSignalled: vi.fn() } }, 'agy');
    s.send({ cli: 'agy', ev: 'title', data: { conversation_id: U, context_window: { context_window_size: 2000, used_percentage: 25 } } });
    s.send({ cli: 'agy', ev: 'title', data: { conversation_id: '' } });
    expect(track).toHaveBeenCalledWith('t1', 'agy');
    expect(s.store.setCliSessionId).toHaveBeenCalledTimes(1);
    expect(s.intake.agyContext('t1')).toEqual({ used: 500, window: 2000, at: 777 });
    // A size of 0 is start-up: it changes nothing.
    s.send({ cli: 'agy', ev: 'title', data: { context_window: { context_window_size: 0, used_percentage: 50 } } });
    expect(s.intake.agyContext('t1')).toEqual({ used: 500, window: 2000, at: 777 });
    expect(s.intake.agyContext('missing')).toBeNull();
  });

  it('a throwing listener does not stop the others', () => {
    const s = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = vi.fn();
    s.intake.onReceived(() => { throw new Error('boom'); });
    s.intake.onReceived(after);
    s.send({ cli: 'claude', ev: 'Stop' });
    expect(after).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('a conversation id that cannot be saved is reported and does not stop the signal', () => {
    const s = setup();
    s.store.setCliSessionId.mockImplementation(() => { throw new Error('database is locked'); });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s.send({ cli: 'claude', ev: 'SessionStart', data: { session_id: U } });
    expect(s.work.signal).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  describe('noteCliGone', () => {
    it('does nothing for a tab that never signalled, or whose CLI is not gone', () => {
      const s = setup();
      s.work.isSignalled.mockReturnValue(false);
      s.setState('gone');
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).not.toHaveBeenCalled();
      s.work.isSignalled.mockReturnValue(true);
      s.setState('up');
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).not.toHaveBeenCalled();
    });

    it('a signalling tab whose CLI is gone is judged by its screen again, and forgets its conversation', () => {
      const s = setup();
      s.tab.signalConv = U;
      s.setState('gone');
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).toHaveBeenCalledWith('t1');
      expect(s.hub.forget).toHaveBeenCalledWith('t1');
      expect(s.tab.signalConv).toBeUndefined();
    });

    it('agy needs an explicit paste-mode off to count as gone', () => {
      const s = setup({}, 'agy');
      s.setState('gone');
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).not.toHaveBeenCalled();
      s.tab.pasteMode = true;
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).not.toHaveBeenCalled();
      s.tab.pasteMode = false;
      s.intake.noteCliGone(s.tab);
      expect(s.work.clearSignalled).toHaveBeenCalledTimes(1);
    });
  });

  describe('envFor', () => {
    it('is what the setup returns, null when off, and null when the setup throws', () => {
      const env = { AIE_SIGNAL_PIPE: 'p' };
      expect(setup({ signalEnv: () => env }).intake.envFor('claude')).toBe(env);
      expect(setup({ signalEnv: () => null }).intake.envFor('shell')).toBeNull();
      expect(setup().intake.envFor('claude')).toBeNull();
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(setup({ signalEnv: () => { throw new Error('disk full'); } }).intake.envFor('claude')).toBeNull();
      err.mockRestore();
    });
  });
});
