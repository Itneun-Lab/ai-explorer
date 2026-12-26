import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabRestorer, type TabRestoreHost } from './tabRestore.js';
import type { SessionRow } from '../types/session.js';

const row = (over: Partial<SessionRow>): SessionRow => ({
  id: 'old', tool: 'claude', cwd: 'C:\\work', command: null, profile: null, paneId: 'pane-left',
  tabLabel: 'tab', cliSessionId: null, status: 'orphaned', exitCode: null, createdAt: 1, lastSeenAt: 5,
  closedAt: null, pinnedAt: 7, groupId: null, groupSlot: null, standbyAt: null, tabOrder: 2, tabNote: 'note', model: null, effort: null,
  ...over,
});

type Store = TabRestoreHost['store'];

/** A host whose database calls can be made to throw, one by one. */
function setup(
  status: SessionRow['status'], broken: Partial<Record<keyof Store, boolean>> = {}, others: SessionRow[] = [],
) {
  const old = row({ status });
  const calls: string[] = [];
  const guard = <A extends unknown[]>(name: keyof Store, fn: (...a: A) => unknown) => (...a: A): unknown => {
    calls.push(name);
    if (broken[name]) throw new Error(`db: ${name}`);
    return fn(...a);
  };
  const store = {
    listSessions: guard('listSessions', (st: string) => [old, ...others].filter((r) => r.status === st)),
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

describe('TabRestorer: the tab\'s model and effort', () => {
  const withModel = (status: SessionRow['status']) => {
    const s = setup(status);
    const old = s.host.store.getSession('old') as SessionRow;
    old.model = 'opus';
    old.effort = 'high';
    return s;
  };
  const created = (host: TabRestoreHost) => (host.create as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];

  it('restore, restart and reopen pass the old row\'s values to the new request', () => {
    const a = withModel('orphaned');
    a.restorer.acceptRestore('old', dim);
    expect(created(a.host)).toMatchObject({ model: 'opus', effort: 'high' });
    const b = withModel('running');
    b.restorer.restart('old', dim);
    expect(created(b.host)).toMatchObject({ model: 'opus', effort: 'high' });
    const c = withModel('exited');
    c.restorer.reopenExited('old', dim, 'client');
    expect(created(c.host)).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it('a restart override replaces both values for the new request, null included, and the old row is untouched', () => {
    const a = withModel('running');
    a.restorer.restart('old', dim, 'client', { model: 'sonnet', effort: null });
    expect(created(a.host)).toMatchObject({ model: 'sonnet', effort: null });
    const old = a.host.store.getSession('old') as SessionRow;
    expect(old).toMatchObject({ model: 'opus', effort: 'high' });
    const b = withModel('running');
    b.restorer.restart('old', dim, 'client', { model: null, effort: null });
    expect(created(b.host)).toMatchObject({ model: null, effort: null });
  });

  it('a restart asked again for a tab already replaced: no new tab; the new tab is the answer only if it runs the override', () => {
    // The stand-in new row runs on the CLI default (null, null).
    const t = withModel('running');
    expect(t.restorer.restart('old', dim, 'client', { model: null, effort: null })).toBe('new');
    expect(t.restorer.restart('old', dim, 'client', { model: null, effort: null })).toBe('new');
    expect(t.restorer.restart('old', dim)).toBe('new');
    expect(t.restorer.restart('old', dim, 'client', { model: 'sonnet', effort: null })).toBeNull();
    expect(t.restorer.restart('old', dim, 'client', { model: null, effort: 'low' })).toBeNull();
    expect(t.host.create).toHaveBeenCalledTimes(1);
    expect(t.restorer.liveReplacement('old')).toBe('new');
  });

  it('the three paths still differ where they did: slot, conversation, yolo', () => {
    const a = withModel('orphaned');
    a.restorer.acceptRestore('old', { ...dim, yoloMode: true });
    expect(created(a.host)).toMatchObject({ groupId: null, groupSlot: null, yoloMode: true, conversationId: null, resume: true });
    const c = withModel('exited');
    c.restorer.reopenExited('old', dim, 'client');
    const req = created(c.host);
    expect(req).toMatchObject({ conversationId: 'c1', resume: true });
    expect(req).not.toHaveProperty('groupId');
    expect(req).not.toHaveProperty('yoloMode');
  });
});

describe('TabRestorer: a tab with no conversation yet beside another tab of its folder', () => {
  const U = '11111111-2222-4333-8444-555555555555';
  const request = (host: TabRestoreHost) => (host.create as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
  const start = (how: 'restart' | 'acceptRestore', old: Partial<SessionRow>, others: SessionRow[], broken = {}) => {
    const s = setup(how === 'restart' ? 'running' : 'orphaned', broken, others);
    Object.assign(s.host.store.getSession('old') as SessionRow, old);
    expect(s.restorer[how]('old', dim)).toBe('new');
    return request(s.host);
  };
  const other = (over: Partial<SessionRow> = {}): SessionRow =>
    row({ id: 'twin', tool: 'codex', cwd: 'c:/WORK/', status: 'running', cliSessionId: U, ...over });

  it.each(['restart', 'acceptRestore'] as const)('%s: codex and agy start a new conversation, not the other tab’s', (how) => {
    for (const tool of ['codex', 'agy'] as const) {
      for (const status of ['running', 'orphaned'] as const) {
        expect(start(how, { tool }, [other({ tool, status })])).toMatchObject({ tool, resume: false });
      }
    }
  });

  it('continues the newest one as before when no other tab is known to own it', () => {
    expect(start('restart', { tool: 'codex' }, [])).toMatchObject({ resume: true });
    expect(start('restart', { tool: 'codex' }, [other({ cwd: 'C:\\other' })])).toMatchObject({ resume: true });
    expect(start('restart', { tool: 'codex' }, [other({ tool: 'agy' })])).toMatchObject({ resume: true });
    expect(start('restart', { tool: 'codex' }, [other({ cliSessionId: null })])).toMatchObject({ resume: true });
    expect(start('restart', { tool: 'codex' }, [other({ status: 'exited' })])).toMatchObject({ resume: true });
  });

  it('a tab that knows its own conversation, and a claude tab, are as before', () => {
    const V = '99999999-8888-4777-8666-555555555555';
    expect(start('restart', { tool: 'codex', cliSessionId: V }, [other()])).toMatchObject({ resume: true, conversationId: V });
    expect(start('restart', { tool: 'claude' }, [other({ tool: 'claude' })])).toMatchObject({ resume: true });
  });

  it('still restarts when the other tabs cannot be read', () => {
    expect(start('restart', { tool: 'codex' }, [other()], { listSessions: true })).toMatchObject({ resume: true });
  });
});
