import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabRestorer, type TabRestoreHost } from './tabRestore.js';
import type { SessionRow } from '../types/session.js';

const row = (over: Partial<SessionRow>): SessionRow => ({
  id: 'old', tool: 'claude', cwd: 'C:\\work', command: null, profile: null, paneId: 'pane-left',
  tabLabel: 'tab', cliSessionId: null, status: 'orphaned', exitCode: null, createdAt: 1, lastSeenAt: 5,
  closedAt: null, pinnedAt: 7, groupId: null, groupSlot: null, standbyAt: null, tabOrder: 2, tabNote: 'note',
  ...over,
});

type Store = TabRestoreHost['store'];

/** A host whose database calls can be made to throw, one by one. */
function setup(status: SessionRow['status'], broken: Partial<Record<keyof Store, boolean>> = {}) {
  const old = row({ status });
  const calls: string[] = [];
  const guard = <A extends unknown[]>(name: keyof Store, fn: (...a: A) => unknown) => (...a: A): unknown => {
    calls.push(name);
    if (broken[name]) throw new Error(`db: ${name}`);
    return fn(...a);
  };
  const store = {
    getSession: guard('getSession', (id: string) => (id === 'old' ? old : id === 'new' ? row({ id: 'new', status: 'running' }) : undefined)),
    replacePaneActive: guard('replacePaneActive', () => undefined),
    updateLastSeen: guard('updateLastSeen', () => true),
    discardOrphan: guard('discardOrphan', () => true),
    updatePinnedAt: guard('updatePinnedAt', () => true),
    updateTabNote: guard('updateTabNote', () => true),
  } as unknown as Store;
  const host: TabRestoreHost = {
    store,
    now: () => 100,
    conversations: undefined,
    extraFlags: () => '',
    create: vi.fn(() => 'new'),
    suspend: vi.fn(),
    conversationOf: () => 'c1',
    holdMutations: (fn) => fn(() => undefined),
    emitMutation: vi.fn(),
  };
  return { restorer: new TabRestorer(host), host, calls };
}

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { errors.mockRestore(); });

const dim = { cols: 80, rows: 24 };
const STEPS: (keyof Store)[] = ['updateLastSeen', 'updatePinnedAt', 'updateTabNote', 'discardOrphan'];

describe('TabRestorer: what happens after the new tab is up', () => {
  it.each(STEPS)('acceptRestore still returns the new id when %s throws, and does the other steps', (broken) => {
    const { restorer, calls } = setup('orphaned', { [broken]: true });
    expect(restorer.acceptRestore('old', dim)).toBe('new');
    for (const step of STEPS) expect(calls, step).toContain(step);
    expect(errors).toHaveBeenCalled();
    expect(String(errors.mock.calls[0]?.join(' '))).toContain(broken);
  });

  it.each(['updatePinnedAt', 'updateTabNote', 'discardOrphan'] as const)(
    'restart still returns the new id when %s throws, and does the other steps', (broken) => {
      const { restorer, host, calls } = setup('running', { [broken]: true });
      expect(restorer.restart('old', dim)).toBe('new');
      for (const step of ['updatePinnedAt', 'updateTabNote', 'discardOrphan']) expect(calls, step).toContain(step);
      expect(host.emitMutation).toHaveBeenCalled();
      expect(errors).toHaveBeenCalled();
    });

  it('restart announces the new tab even when the pin and the old row both fail', () => {
    const { restorer, host } = setup('running', { updatePinnedAt: true, discardOrphan: true });
    expect(restorer.restart('old', dim)).toBe('new');
    expect(host.emitMutation).toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('reopenExited still returns the new id when the pin or note fails', () => {
    for (const broken of ['updatePinnedAt', 'updateTabNote'] as const) {
      const { restorer, calls } = setup('exited', { [broken]: true });
      expect(restorer.reopenExited('old', dim, 'client')).toBe('new');
      expect(calls).toContain('updatePinnedAt');
      expect(calls).toContain('updateTabNote');
    }
  });

  it('remembers the new tab, so asking again does not open the conversation twice', () => {
    const { restorer, host } = setup('orphaned', { discardOrphan: true });
    expect(restorer.acceptRestore('old', dim)).toBe('new');
    // The old row is still "orphaned" in the database: a second ask must not create again.
    expect(restorer.acceptRestore('old', dim)).toBe('new');
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('a failure of create itself is still a failure (nothing was opened)', () => {
    const { restorer, host } = setup('orphaned');
    (host.create as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('spawn failed'); });
    expect(() => restorer.acceptRestore('old', dim)).toThrow('spawn failed');
  });
});
