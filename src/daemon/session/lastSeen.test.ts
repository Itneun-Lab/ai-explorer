import { describe, expect, it, vi } from 'vitest';
import { LAST_SEEN_WRITE_MS, LastSeenWriter } from './lastSeen.js';

const state = () => ({ id: 's1', lastSeenWrittenAt: 0, lastSeenFailed: false });

describe('LastSeenWriter', () => {
  it('writes at most once per interval', () => {
    const updateLastSeen = vi.fn();
    const w = new LastSeenWriter({ updateLastSeen });
    const t = state();
    w.touch(t, 1000); // first one, but inside the interval from time 0
    expect(updateLastSeen).not.toHaveBeenCalled();
    w.touch(t, LAST_SEEN_WRITE_MS);
    w.touch(t, LAST_SEEN_WRITE_MS + 100);
    w.touch(t, LAST_SEEN_WRITE_MS * 2);
    expect(updateLastSeen.mock.calls).toEqual([['s1', LAST_SEEN_WRITE_MS], ['s1', LAST_SEEN_WRITE_MS * 2]]);
  });

  it('a write that fails is not retried at once and is reported once', () => {
    const updateLastSeen = vi.fn(() => { throw new Error('database is locked'); });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const w = new LastSeenWriter({ updateLastSeen });
    const t = state();
    w.touch(t, 5000);
    w.touch(t, 5100);
    expect(updateLastSeen).toHaveBeenCalledTimes(1);
    w.touch(t, 9000);
    expect(updateLastSeen).toHaveBeenCalledTimes(2);
    expect(err).toHaveBeenCalledTimes(1);
    expect(t.lastSeenFailed).toBe(true);
    err.mockRestore();
  });
});
