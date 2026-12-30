import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExitHandling, type ExitHandlingHost } from './exitHandling.js';
import type { SessionRow } from '../types/session.js';

function setup(row: Partial<SessionRow> | null = { id: 's1', tool: 'claude', status: 'running' }) {
  const calls: string[] = [];
  const closeSession = vi.fn((id: string, code: number | null, at: number) => { calls.push(`close ${id} ${code} ${at}`); });
  const standbyOne = vi.fn();
  const getSession = vi.fn(() => row as SessionRow | null);
  const host: ExitHandlingHost = {
    store: { getSession, closeSession, standbyOne },
    now: () => 1000,
    sessionOfPty: (p) => (p === 'pty1' ? 's1' : undefined),
    releaseTab: (sid, ptyId, code) => { calls.push(`release ${sid} ${ptyId} ${code}`); },
    emitMutation: () => { calls.push('mutation'); },
  };
  return { exits: new ExitHandling(host), closeSession, standbyOne, getSession, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('ExitHandling.onPtyExit', () => {
  it('releases the tab, records the exit and announces it, in that order', () => {
    const t = setup();
    t.exits.onPtyExit('pty1', 3);
    expect(t.calls).toEqual(['release s1 pty1 3', 'close s1 3 1000', 'mutation']);
  });

  it('ignores a PTY that was already removed (kill)', () => {
    const t = setup();
    t.exits.onPtyExit('gone', 0);
    expect(t.calls).toEqual([]);
    expect(t.closeSession).not.toHaveBeenCalled();
  });
});

describe('ExitHandling retries', () => {
  it('tries a database that refused the exit again every 5 s, then announces it', () => {
    const t = setup();
    t.closeSession.mockImplementationOnce(() => { throw new Error('busy'); });
    t.exits.recordExit('s1', 2, 500);
    expect(t.closeSession).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(t.closeSession).toHaveBeenCalledTimes(2);
    expect(t.closeSession).toHaveBeenLastCalledWith('s1', 2, 500);
    expect(t.calls).toEqual(['close s1 2 500', 'mutation']);
    vi.advanceTimersByTime(60_000);
    expect(t.closeSession).toHaveBeenCalledTimes(2);
  });

  it('gives up after 5 tries', () => {
    const t = setup();
    t.closeSession.mockImplementation(() => { throw new Error('busy'); });
    t.exits.recordExit('s1', 0, 500);
    vi.advanceTimersByTime(60_000);
    expect(t.closeSession).toHaveBeenCalledTimes(1 + 5);
    expect(t.calls).toEqual([]);
  });

  it('clear() stops the retries', () => {
    const t = setup();
    t.closeSession.mockImplementation(() => { throw new Error('busy'); });
    t.exits.recordExit('s1', 0, 500);
    t.exits.clear();
    vi.advanceTimersByTime(60_000);
    expect(t.closeSession).toHaveBeenCalledTimes(1);
  });
});

describe('ExitHandling.settleStaleRow', () => {
  it('records the exit of a row still running with no PTY, with the pending code and time', () => {
    const t = setup();
    t.closeSession.mockImplementationOnce(() => { throw new Error('busy'); });
    t.exits.recordExit('s1', 7, 500);
    t.exits.settleStaleRow('s1', 'exited');
    expect(t.closeSession).toHaveBeenLastCalledWith('s1', 7, 500);
    expect(t.calls).toEqual(['close s1 7 500', 'mutation']);
  });

  it('marks the row restorable for a suspend', () => {
    const t = setup();
    t.exits.settleStaleRow('s1', 'orphaned');
    expect(t.standbyOne).toHaveBeenCalledWith('s1', 1000);
    expect(t.calls).toEqual(['mutation']);
  });

  it('does nothing for a row that is not running', () => {
    const t = setup({ id: 's1', tool: 'claude', status: 'exited' });
    t.exits.settleStaleRow('s1', 'exited');
    expect(t.closeSession).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
  });
});
