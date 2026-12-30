import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MetadataStore } from './MetadataStore.js';
import type { NewSession } from '../types/session.js';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-store-'));
  dbPath = join(dir, 'session.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('MetadataStore.open', () => {
  it('creates the database file on first open', () => {
    const store = MetadataStore.open(dbPath);
    expect(existsSync(dbPath)).toBe(true);
    store.close();
  });

  it('is idempotent on repeated opens', () => {
    MetadataStore.open(dbPath).close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('adds pinned_at to a sessions table created before pinning existed', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT,
      status TEXT NOT NULL, exit_code INTEGER, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, closed_at INTEGER)`);
    old.exec(`INSERT INTO sessions VALUES ('s1','claude','D:/p',NULL,NULL,NULL,NULL,NULL,'running',NULL,1,1,NULL)`);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(store.getSession('s1')?.pinnedAt).toBeNull();
    expect(store.updatePinnedAt('s1', 42)).toBe(true);
    expect(store.getSession('s1')?.pinnedAt).toBe(42);
    store.close();
    // Re-open must not try to add the column twice.
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('exposes a working session table after open', () => {
    const store = MetadataStore.open(dbPath);
    expect(store.listSessions('running')).toEqual([]);
    store.close();
  });
});

const baseSession = (overrides: Partial<NewSession> = {}): NewSession => ({
  id: 'sess-001',
  tool: 'claude',
  cwd: 'D:/work/proj',
  command: 'claude',
  profile: null,
  paneId: 'pane-top-left',
  tabLabel: 'main',
  ...overrides,
});

describe('MetadataStore sessions CRUD', () => {
  it('creates and reads back a session', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    const row = store.getSession('sess-001');
    expect(row).not.toBeNull();
    expect(row?.tool).toBe('claude');
    expect(row?.cwd).toBe('D:/work/proj');
    expect(row?.status).toBe('running');
    expect(row?.createdAt).toBe(1000);
    expect(row?.lastSeenAt).toBe(1000);
    store.close();
  });

  it('returns null for an unknown session id', () => {
    const store = MetadataStore.open(dbPath);
    expect(store.getSession('missing')).toBeNull();
    store.close();
  });

  it('updates last_seen_at independently', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    store.updateLastSeen('sess-001', 5000);
    expect(store.getSession('sess-001')?.lastSeenAt).toBe(5000);
    store.close();
  });

  it('mark-orphaned flips status and sets closed_at to the carried heartbeat', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ id: 'a' }), 1000);
    store.createSession(baseSession({ id: 'b' }), 1000);
    store.markRunningAsOrphaned(7777);
    const a = store.getSession('a');
    const b = store.getSession('b');
    expect(a?.status).toBe('orphaned');
    expect(a?.closedAt).toBe(7777);
    expect(b?.status).toBe('orphaned');
    store.close();
  });

  it('closeSession sets status and exit code', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    store.closeSession('sess-001', 0, 9000);
    const row = store.getSession('sess-001');
    expect(row?.status).toBe('exited');
    expect(row?.exitCode).toBe(0);
    expect(row?.closedAt).toBe(9000);
    store.close();
  });

  it('setCliSessionId persists the resume handle', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    store.setCliSessionId('sess-001', 'uuid-xyz');
    expect(store.getSession('sess-001')?.cliSessionId).toBe('uuid-xyz');
    store.close();
  });
});

describe('MetadataStore panes', () => {
  it('upsert + getPane round-trip', () => {
    const store = MetadataStore.open(dbPath);
    store.upsertPane({ paneId: 'pane-top-left', tool: 'claude', activeSessionId: 'sess-001' });
    expect(store.getPane('pane-top-left')).toEqual({
      paneId: 'pane-top-left',
      tool: 'claude',
      activeSessionId: 'sess-001',
    });
    store.upsertPane({ paneId: 'pane-top-left', tool: 'codex', activeSessionId: null });
    expect(store.getPane('pane-top-left')?.tool).toBe('codex');
    // A pane left on its prompt: nothing to reopen at the next start.
    expect(store.getPane('pane-top-left')?.activeSessionId).toBeNull();
    store.close();
  });

  it('getPane returns null for unknown pane', () => {
    const store = MetadataStore.open(dbPath);
    expect(store.getPane('nope')).toBeNull();
    store.close();
  });

  it('listPanes returns all', () => {
    const store = MetadataStore.open(dbPath);
    store.upsertPane({ paneId: 'a', tool: 'claude', activeSessionId: null });
    store.upsertPane({ paneId: 'b', tool: 'codex', activeSessionId: null });
    expect(store.listPanes().map((p) => p.paneId).sort()).toEqual(['a', 'b']);
    store.close();
  });
});

describe('MetadataStore history', () => {
  it('addHistory upserts on (tool, path)', () => {
    const store = MetadataStore.open(dbPath);
    store.addHistory({ tool: 'claude', name: 'proj1', path: 'D:/p1', usedAt: 100 });
    store.addHistory({ tool: 'claude', name: 'proj1-renamed', path: 'D:/p1', usedAt: 200 });
    const list = store.listHistory('claude');
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('proj1-renamed');
    expect(list[0]?.usedAt).toBe(200);
    store.close();
  });

  it('listHistory orders by usedAt desc, scoped to tool', () => {
    const store = MetadataStore.open(dbPath);
    store.addHistory({ tool: 'claude', name: 'a', path: 'D:/a', usedAt: 100 });
    store.addHistory({ tool: 'claude', name: 'b', path: 'D:/b', usedAt: 300 });
    store.addHistory({ tool: 'codex',  name: 'c', path: 'D:/c', usedAt: 200 });
    const claudeList = store.listHistory('claude');
    expect(claudeList.map((r) => r.path)).toEqual(['D:/b', 'D:/a']);
    const codexList = store.listHistory('codex');
    expect(codexList).toHaveLength(1);
    store.close();
  });
});

describe('MetadataStore.orphanOne', () => {
  it('transitions a running session to orphaned and records closed_at', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    const changed = store.orphanOne('sess-001', 5000);
    expect(changed).toBe(true);
    const row = store.getSession('sess-001');
    expect(row?.status).toBe('orphaned');
    expect(row?.closedAt).toBe(5000);
    store.close();
  });

  it('is a no-op for a non-running session', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 1000);
    store.closeSession('sess-001', 0, 2000); // now exited
    expect(store.orphanOne('sess-001', 5000)).toBe(false);
    expect(store.getSession('sess-001')?.status).toBe('exited');
    store.close();
  });

  it('only orphans the targeted running session', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ id: 'a', cwd: 'D:/a' }), 1000);
    store.createSession(baseSession({ id: 'b', cwd: 'D:/b' }), 1000);
    store.orphanOne('a', 5000);
    expect(store.getSession('a')?.status).toBe('orphaned');
    expect(store.getSession('b')?.status).toBe('running');
    store.close();
  });
});

describe('MetadataStore tab groups (세로탭 그룹)', () => {
  const base: NewSession = { id: 'a', tool: 'claude', cwd: 'D:/p', paneId: 'pane-top-left' };

  it('adds group_id / group_slot to a sessions table from before groups existed', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT,
      status TEXT NOT NULL, exit_code INTEGER, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, closed_at INTEGER, pinned_at INTEGER, log_root TEXT)`);
    old.exec(`INSERT INTO sessions VALUES ('s1','claude','D:/p',NULL,NULL,'pane-left',NULL,NULL,'running',NULL,1,1,NULL,NULL,NULL)`);
    old.close();
    const store = MetadataStore.open(dbPath);
    const row = store.getSession('s1');
    expect(row?.groupId).toBeNull();
    expect(row?.groupSlot).toBeNull();
    expect(row?.paneId).toBe('pane-left');
    store.close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('adds color to a tab_groups table from before colours, keeping the groups as they were', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE tab_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, layout TEXT NOT NULL,
      sort_order INTEGER NOT NULL, collapsed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
    old.exec(`INSERT INTO tab_groups VALUES ('g1','작업','four',1,1,5)`);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(store.listGroups()).toEqual([{ id: 'g1', name: '작업', layout: 'four', sortOrder: 1, collapsed: true, color: null, closedAt: null }]);
    expect(store.updateGroup('g1', { color: 'blue' })).toBe(true);
    expect(store.listGroups()[0]!.color).toBe('blue');
    store.close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('adds closed_at to a tab_groups table from before closing groups, keeping the groups open', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE tab_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, layout TEXT NOT NULL,
      sort_order INTEGER NOT NULL, collapsed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, color TEXT)`);
    old.exec(`INSERT INTO tab_groups VALUES ('g1','작업','four',1,0,5,'blue')`);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(store.listGroups()).toEqual([
      { id: 'g1', name: '작업', layout: 'four', sortOrder: 1, collapsed: false, color: 'blue', closedAt: null }]);
    expect(store.updateGroup('g1', { closedAt: 123 })).toBe(true);
    expect(store.listGroups()[0]!.closedAt).toBe(123);
    store.close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('records when a group was closed and clears it again; other patches leave it alone', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g1', name: 'A', layout: 'two', sortOrder: 1 }, 5);
    expect(store.listGroups()[0]!.closedAt).toBeNull();
    expect(store.updateGroup('g1', { closedAt: 1700000000000 })).toBe(true);
    expect(store.listGroups()[0]!.closedAt).toBe(1700000000000);
    store.updateGroup('g1', { name: 'A2', sortOrder: 4 });
    expect(store.listGroups()[0]).toMatchObject({ name: 'A2', sortOrder: 4, closedAt: 1700000000000 });
    expect(store.updateGroup('g1', { closedAt: null })).toBe(true);
    expect(store.listGroups()[0]!.closedAt).toBeNull();
    store.close();
  });

  it('creating a session into a closed group opens the group again; other groups stay closed', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g1', name: 'A', layout: 'four', sortOrder: 1 }, 5);
    store.createGroup({ id: 'g2', name: 'B', layout: 'four', sortOrder: 2 }, 5);
    store.updateGroup('g1', { closedAt: 100 });
    store.updateGroup('g2', { closedAt: 200 });
    store.createSession({ ...base, id: 'loose' }, 1);
    expect(store.listGroups().map((g) => g.closedAt)).toEqual([100, 200]);
    store.createSession({ ...base, id: 'in-g1', groupId: 'g1', groupSlot: 0 }, 1);
    expect(store.listGroups().map((g) => g.closedAt)).toEqual([null, 200]);
    store.close();
  });

  it('a failed session insert does not open the group', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g1', name: 'A', layout: 'four', sortOrder: 1 }, 5);
    store.updateGroup('g1', { closedAt: 100 });
    store.createSession({ ...base, groupId: 'g1', groupSlot: 0 }, 1);
    store.updateGroup('g1', { closedAt: 100 });
    expect(() => store.createSession({ ...base, groupId: 'g1', groupSlot: 1 }, 2)).toThrow(); // duplicate id
    expect(store.listGroups()[0]!.closedAt).toBe(100);
    store.close();
  });

  it('sets, keeps and clears a group colour; an unknown stored colour reads as none', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g1', name: 'A', layout: 'two', sortOrder: 1, color: 'green' }, 5);
    store.createGroup({ id: 'g2', name: 'B', layout: 'two', sortOrder: 2 }, 5);
    expect(store.listGroups().map((g) => g.color)).toEqual(['green', null]);
    store.updateGroup('g1', { name: 'A2' });
    expect(store.listGroups()[0]!.color).toBe('green');
    store.updateGroup('g1', { color: null });
    expect(store.listGroups()[0]!.color).toBeNull();
    store.close();
    const raw = new Database(dbPath);
    raw.exec(`UPDATE tab_groups SET color = 'teal' WHERE id = 'g2'`);
    raw.close();
    const again = MetadataStore.open(dbPath);
    expect(again.listGroups()[1]!.color).toBeNull();
    again.close();
  });

  it('stores the group a session is created into, leaving pane_id as given', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession({ ...base, groupId: 'g1', groupSlot: 2 }, 1);
    const row = store.listSessions('running')[0]!;
    expect([row.groupId, row.groupSlot, row.paneId]).toEqual(['g1', 2, 'pane-top-left']);
    store.close();
  });

  it('creates, lists, updates and deletes groups', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g2', name: 'B', layout: 'two', sortOrder: 2 }, 5);
    store.createGroup({ id: 'g1', name: 'A', layout: 'four', sortOrder: 1 }, 5);
    expect(store.listGroups()).toEqual([
      { id: 'g1', name: 'A', layout: 'four', sortOrder: 1, collapsed: false, color: null, closedAt: null },
      { id: 'g2', name: 'B', layout: 'two', sortOrder: 2, collapsed: false, color: null, closedAt: null },
    ]);
    expect(store.updateGroup('g1', { name: 'A2', layout: 'two', collapsed: true, sortOrder: 7 })).toBe(true);
    expect(store.listGroups().find((g) => g.id === 'g1')).toEqual(
      { id: 'g1', name: 'A2', layout: 'two', sortOrder: 7, collapsed: true, color: null, closedAt: null });
    expect(store.updateGroup('nope', { name: 'x' })).toBe(false);
    expect(store.maxGroupSortOrder()).toBe(7);
    store.close();
  });

  it('deleting a group releases its tabs but keeps the sessions', () => {
    const store = MetadataStore.open(dbPath);
    store.createGroup({ id: 'g1', name: 'A', layout: 'four', sortOrder: 1 }, 5);
    store.createSession({ ...base, groupId: 'g1', groupSlot: 0 }, 1);
    expect(store.deleteGroup('g1')).toBe(true);
    expect(store.listGroups()).toEqual([]);
    const row = store.getSession('a')!;
    expect([row.status, row.groupId, row.groupSlot]).toEqual(['running', null, null]);
    store.close();
  });

  it('moves a session between groups and back to ungrouped', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(base, 1);
    expect(store.setSessionGroup('a', 'g1', 3)).toBe(true);
    expect(store.getSession('a')?.groupSlot).toBe(3);
    expect(store.setSessionGroup('a', null, null)).toBe(true);
    expect(store.getSession('a')?.groupId).toBeNull();
    expect(store.setSessionGroup('missing', 'g1', 0)).toBe(false);
    store.close();
  });

  it('keeps small UI state values', () => {
    const store = MetadataStore.open(dbPath);
    expect(store.getUiState('groupScreen')).toBeNull();
    store.setUiState('groupScreen', 'g:g1');
    store.setUiState('groupScreen', 't:x');
    expect(store.getUiState('groupScreen')).toBe('t:x');
    store.setUiState('groupScreen', null);
    expect(store.getUiState('groupScreen')).toBeNull();
    store.close();
  });
});

describe('MetadataStore 탭 순서', () => {
  const oldShape = (): Database.Database => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT,
      status TEXT NOT NULL, exit_code INTEGER, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, closed_at INTEGER)`);
    return old;
  };
  const order = (store: MetadataStore, ids: string[]): string[] =>
    [...ids].sort((a, b) => store.getSession(a)!.tabOrder! - store.getSession(b)!.tabOrder!);

  it('numbers an older table\'s tabs in the order 3.5.54 showed them at start (most recently seen first)', () => {
    const old = oldShape();
    const row = (id: string, status: string, seen: number): void => {
      old.exec(`INSERT INTO sessions VALUES ('${id}','claude','D:/p',NULL,NULL,NULL,NULL,NULL,'${status}',NULL,1,${seen},NULL)`);
    };
    // 'running' rows here are left from a crash: the start marks them
    // orphaned before it lists, so status doesn't count.
    row('r-old', 'running', 10);
    row('o-mid', 'orphaned', 20);
    row('r-new', 'running', 15);
    row('o-new', 'orphaned', 30);
    row('gone', 'exited', 99);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(order(store, ['r-old', 'o-mid', 'r-new', 'o-new'])).toEqual(['o-new', 'o-mid', 'r-new', 'r-old']);
    // A closed-for-good row isn't listed as a tab and isn't numbered.
    expect(store.getSession('gone')?.tabOrder).toBeNull();
    store.close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('keeps the order when tabs are used, closed or suspended later', () => {
    const store = MetadataStore.open(dbPath);
    for (const id of ['a', 'b', 'c']) store.createSession(baseSession({ id }), 10);
    store.updateLastSeen('a', 999);
    store.orphanOne('b', 500);
    store.standbyOne('c', 600);
    store.markRunningAsOrphaned(700);
    expect(order(store, ['c', 'b', 'a'])).toEqual(['a', 'b', 'c']);
    store.close();
    const again = MetadataStore.open(dbPath);
    expect(order(again, ['c', 'b', 'a'])).toEqual(['a', 'b', 'c']);
    again.close();
  });

  it('puts a new tab after every other one, even one created earlier with a later number', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ id: 'a' }), 50);
    store.createSession(baseSession({ id: 'b' }), 10);
    expect(order(store, ['b', 'a'])).toEqual(['a', 'b']);
    store.close();
  });

  it('numbers a tab an older build added (no number) after the rest on the next open', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ id: 'a' }), 10);
    store.close();
    const raw = new Database(dbPath);
    raw.exec(`INSERT INTO sessions (id, tool, cwd, status, created_at, last_seen_at)
              VALUES ('legacy','claude','D:/p','running',5,5)`);
    raw.close();
    const again = MetadataStore.open(dbPath);
    expect(again.getSession('legacy')?.tabOrder).toBeGreaterThan(again.getSession('a')!.tabOrder!);
    again.close();
  });

  it('a row created with a place (a reopened tab) takes it; null means last', () => {
    const store = MetadataStore.open(dbPath);
    for (const id of ['a', 'b', 'c']) store.createSession(baseSession({ id }), 10);
    const b = store.getSession('b')!.tabOrder;
    store.createSession(baseSession({ id: 'b2', tabOrder: b }), 20);
    expect(store.getSession('b2')?.tabOrder).toBe(b);
    expect(order(store, ['c', 'b2', 'a'])).toEqual(['a', 'b2', 'c']);
    store.createSession(baseSession({ id: 'd', tabOrder: null }), 30);
    expect(order(store, ['d', 'c', 'a'])).toEqual(['a', 'c', 'd']);
    store.close();
  });

  it('tabs imported from the old app are numbered in import order, before any later tab', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ id: 'a' }), 10);
    store.transaction(() => {
      for (const id of ['m1', 'm2', 'm3']) {
        store.insertOrphanIfMissing({
          id, tool: 'claude', cwd: `D:/${id}`, command: 'claude', paneId: null, tabLabel: id, createdAt: 5, lastSeenAt: 5,
        });
      }
    });
    store.createSession(baseSession({ id: 'n' }), 20);
    expect(order(store, ['n', 'm3', 'm2', 'm1', 'a'])).toEqual(['a', 'm1', 'm2', 'm3', 'n']);
    store.close();
  });
});

describe('MetadataStore 세션 닫기 표시와 대화 ID', () => {
  it('adds standby_at to an older sessions table; old rows read as not standby', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT,
      status TEXT NOT NULL, exit_code INTEGER, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, closed_at INTEGER)`);
    old.exec(`INSERT INTO sessions VALUES ('s1','claude','D:/p',NULL,NULL,NULL,NULL,NULL,'orphaned',NULL,1,1,2)`);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(store.getSession('s1')).toMatchObject({ status: 'orphaned', standbyAt: null, cliSessionId: null });
    store.close();
    expect(() => MetadataStore.open(dbPath).close()).not.toThrow();
  });

  it('stores the conversation id given at create, and can change or clear it', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ cliSessionId: 'u-1' }), 10);
    expect(store.getSession('sess-001')?.cliSessionId).toBe('u-1');
    store.setCliSessionId('sess-001', 'u-2');
    expect(store.getSession('sess-001')?.cliSessionId).toBe('u-2');
    store.setCliSessionId('sess-001', null);
    expect(store.getSession('sess-001')?.cliSessionId).toBeNull();
    store.createSession(baseSession({ id: 'sess-002' }), 10);
    expect(store.getSession('sess-002')?.cliSessionId).toBeNull();
    store.close();
  });

  it('standbyOne moves only a running row to orphaned with standby_at; closing does not stamp it', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession(), 10);
    expect(store.standbyOne('sess-001', 500)).toBe(true);
    expect(store.getSession('sess-001')).toMatchObject({ status: 'orphaned', closedAt: 500, standbyAt: 500 });
    expect(store.standbyOne('sess-001', 600)).toBe(false);
    store.createSession(baseSession({ id: 'sess-002' }), 10);
    store.orphanOne('sess-002', 700);
    expect(store.getSession('sess-002')).toMatchObject({ status: 'orphaned', standbyAt: null });
    store.createSession(baseSession({ id: 'sess-003' }), 10);
    store.markRunningAsOrphaned(800);
    expect(store.getSession('sess-003')?.standbyAt).toBeNull();
    expect(store.listSessions('orphaned').map((s) => [s.id, s.standbyAt])).toEqual(
      expect.arrayContaining([['sess-001', 500], ['sess-002', null], ['sess-003', null]]));
    store.close();
  });
});

describe('MetadataStore 탭별 모델·effort', () => {
  it('adds model and effort to an older sessions table; old rows read as the CLI default', () => {
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT,
      status TEXT NOT NULL, exit_code INTEGER, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, closed_at INTEGER)`);
    old.exec(`INSERT INTO sessions VALUES ('s1','claude','D:/p',NULL,NULL,NULL,NULL,NULL,'running',NULL,1,1,NULL)`);
    old.close();
    const store = MetadataStore.open(dbPath);
    expect(store.getSession('s1')).toMatchObject({ model: null, effort: null });
    expect(store.listSessions('running')[0]).toMatchObject({ model: null, effort: null });
    expect(store.updateTabModel('s1', 'opus', 'high')).toBe(true);
    expect(store.getSession('s1')).toMatchObject({ model: 'opus', effort: 'high' });
    store.close();
    // Re-open must not try to add the columns twice, and keeps the values.
    const again = MetadataStore.open(dbPath);
    expect(again.getSession('s1')).toMatchObject({ model: 'opus', effort: 'high' });
    again.close();
  });

  it('stores what create is given in both reads; absent means null', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ model: 'gpt-6.3-astra', effort: 'xhigh' }), 10);
    store.createSession(baseSession({ id: 'sess-002' }), 10);
    expect(store.getSession('sess-001')).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
    expect(store.listSessions('running').find((s) => s.id === 'sess-001')).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
    expect(store.getSession('sess-002')).toMatchObject({ model: null, effort: null });
    store.close();
  });

  it('updateTabModel changes only that row, can clear both, and says false for an unknown id', () => {
    const store = MetadataStore.open(dbPath);
    store.createSession(baseSession({ model: 'opus', effort: 'low' }), 10);
    store.createSession(baseSession({ id: 'sess-002', model: 'sonnet' }), 10);
    expect(store.updateTabModel('sess-001', null, null)).toBe(true);
    expect(store.getSession('sess-001')).toMatchObject({ model: null, effort: null });
    expect(store.getSession('sess-002')).toMatchObject({ model: 'sonnet', effort: null });
    expect(store.updateTabModel('nope', 'opus', null)).toBe(false);
    store.close();
  });
});

describe('SCHEMA_VERSION', () => {
  // The start-up backup before an upgrade runs only when this number goes up.
  // Changed a table? Raise SCHEMA_VERSION, then update both values here.
  it('goes up with every change to the tables', () => {
    const store = MetadataStore.open(dbPath);
    const db = store.handle;
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[]).map((t) => t.name);
    const shape = Object.fromEntries(tables.map((t) =>
      [t, (db.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name).sort().join(' ')]));
    const version = db.pragma('user_version', { simple: true });
    store.close();
    expect({ version, shape }).toEqual({ version: 2, shape: {
      history: 'name path tool used_at',
      panes: 'active_session_id pane_id tool',
      schedule_runs: 'delivered_at id manual outcome reason schedule_id schedule_name session_id slot_at started_at target_label work_end_at work_state',
      schedules: 'created_at days enabled id kind last_slot_at name once_at prompt session_id target_label time_hm',
      sessions: 'cli_session_id closed_at command created_at cwd effort exit_code group_id group_slot id last_seen_at log_root model pane_id pinned_at profile standby_at status tab_label tab_note tab_order tool',
      tab_groups: 'closed_at collapsed color created_at id layout name sort_order',
      ui_state: 'key value',
    } });
  });
});
