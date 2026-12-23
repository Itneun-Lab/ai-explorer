import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MetadataStore } from '../store/MetadataStore.js';
import { RestorePlanner } from '../lifecycle/RestorePlanner.js';
import { pruneSessionLogs } from '../lifecycle/LogRetention.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager } from './SessionManager.js';

/**
 * The data folder can change while the app runs (first-run screen, settings).
 * New tabs must log under the new folder at once, and every session must keep
 * reading its log from the folder it was written to — also after a restart.
 */

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-logroot-')); });
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

function fakePty(): FakePty {
  return { pid: 4242, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
}

function makeSm(store: MetadataStore, eventRoot: string | (() => string)) {
  const ptys: FakePty[] = [];
  let n = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => { const p = fakePty(); ptys.push(p); return p; }, hooks),
    eventRoot,
    now: () => 1000,
    idGen: () => `sess-${++n}`,
  });
  const emit = (i: number, data: string): void => {
    const h = (ptys[i]!.onData as unknown as { mock: { calls: [(d: string) => void][] } }).mock.calls[0]?.[0]!;
    h(data);
    vi.advanceTimersByTime(20);
  };
  return { sm, emit };
}

const outputs = (sm: SessionManager, id: string): string[] =>
  [...sm.readEvents(id, 1)].filter((e) => e.kind === 'output').map((e) => (e.payload as { data: string }).data);

describe('per-session log folder', () => {
  it('sends new tabs to a changed data folder while older sessions keep theirs (also after restart)', () => {
    vi.useFakeTimers();
    const A = join(root, 'A', 'sessions');
    const B = join(root, 'B', 'sessions');
    let current = A;
    const store = MetadataStore.open(join(root, 'session.db'));
    const { sm, emit } = makeSm(store, () => current);

    const first = sm.create({ tool: 'claude', cwd: root, cols: 80, rows: 24 });
    emit(0, 'from A');
    current = B; // 설정에서 데이터 폴더 변경
    const second = sm.create({ tool: 'claude', cwd: root, cols: 80, rows: 24 });
    emit(1, 'from B');

    expect(existsSync(join(A, first))).toBe(true);
    expect(existsSync(join(B, second))).toBe(true);
    expect(existsSync(join(B, first))).toBe(false);
    expect(store.getLogRoot(first)).toBe(A);
    expect(store.getLogRoot(second)).toBe(B);

    // "Restart" after the app went down with both tabs open: a fresh manager
    // and planner that only know the new folder.
    store.markRunningAsOrphaned(2000);
    const restarted = makeSm(store, B).sm;
    expect(outputs(restarted, first)).toEqual(['from A']);
    expect(outputs(restarted, second)).toEqual(['from B']);

    const planner = new RestorePlanner({ store, eventRoot: B });
    const previews = Object.fromEntries(planner.compute().map((o) => [o.id, o.screenPreview]));
    expect(previews[first]).toContain('from A');
    expect(previews[second]).toContain('from B');
    store.close();
  });

  it('restore preview reads the recorded folder, not the current one', () => {
    vi.useFakeTimers();
    const A = join(root, 'A', 'sessions');
    const store = MetadataStore.open(join(root, 'session.db'));
    const { sm, emit } = makeSm(store, A);
    const id = sm.create({ tool: 'codex', cwd: root, cols: 80, rows: 24 });
    emit(0, 'screen in A');
    store.markRunningAsOrphaned(2000); // app died with the tab open

    const planner = new RestorePlanner({ store, eventRoot: join(root, 'B', 'sessions') });
    const offer = planner.compute().find((o) => o.id === id);
    expect(offer?.screenPreview).toContain('screen in A');
    store.close();
  });
});

describe('MetadataStore log_root', () => {
  it('adds the column to an old DB and backfills only rows without a folder', () => {
    const dbPath = join(root, 'old.db');
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT, profile TEXT,
      pane_id TEXT, tab_label TEXT, cli_session_id TEXT, status TEXT NOT NULL, exit_code INTEGER,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, closed_at INTEGER, pinned_at INTEGER)`);
    raw.prepare(`INSERT INTO sessions (id, tool, cwd, status, created_at, last_seen_at) VALUES ('old', 'claude', 'D:/x', 'exited', 1, 1)`).run();
    raw.close();

    const store = MetadataStore.open(dbPath);
    expect(store.getLogRoot('old')).toBeNull();
    store.createSession({ id: 'new', tool: 'claude', cwd: 'D:/y', logRoot: 'E:\\data\\sessions' }, 5);
    expect(store.backfillLogRoot('C:\\start\\sessions')).toBe(1);
    expect(store.getLogRoot('old')).toBe('C:\\start\\sessions');
    expect(store.getLogRoot('new')).toBe('E:\\data\\sessions');
    expect(store.backfillLogRoot('Z:\\other')).toBe(0);
    expect(store.logRoots().sort()).toEqual(['C:\\start\\sessions', 'E:\\data\\sessions']);
    store.close();
  });
});

describe('pruneSessionLogs over several folders', () => {
  it('prunes every recorded folder and skips one that is gone', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const NOW = 1_800_000_000_000;
    const mk = (r: string, id: string): string => {
      const d = join(r, id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'events.ndjson'), '{}\n'); return d;
    };
    const a = join(root, 'A'); const b = join(root, 'B');
    const oldA = mk(a, 'sess-old-a');
    const oldB = mk(b, 'sess-old-b');
    const freshB = mk(b, 'sess-fresh-b');
    const ended = (days: number) => ({ status: 'exited' as const, closedAt: NOW - days * DAY, lastSeenAt: 0 });
    const rows: Record<string, ReturnType<typeof ended>> = {
      'sess-old-a': ended(40), 'sess-old-b': ended(40), 'sess-fresh-b': ended(1),
    };
    const r = await pruneSessionLogs({
      eventRoot: [b, a, join(root, 'missing-drive'), b], days: 30, now: NOW,
      getSession: (id) => rows[id] ?? null,
    });
    expect(r).toEqual({ removed: 2, failed: 0 });
    expect(existsSync(oldA)).toBe(false);
    expect(existsSync(oldB)).toBe(false);
    expect(existsSync(freshB)).toBe(true);
  });
});
