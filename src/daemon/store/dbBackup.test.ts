import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from './MetadataStore.js';
import { backupIfDue, backupNow, listBackups, openWithRecovery } from './dbBackup.js';
import { dbRecoveryMessage } from '../../electron/main/dbRecoveryMessage.js';

const T0 = new Date(2026, 11, 16, 21, 0, 0).getTime();
const HOUR = 3_600_000;
let root: string;
let db: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aie-dbbackup-'));
  db = join(root, 'session.db');
  dir = join(root, 'backups', 'db');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const addTab = (s: MetadataStore, id: string): void => s.createSession({ id, tool: 'claude', cwd: 'C:\\x' } as never, T0);
const tabs = (s: MetadataStore): string[] => s.listSessions('running').map((r) => r.id).sort();
/** Garbage over the b-tree pages, the header left as it was. */
function scribble(path: string): void {
  const b = readFileSync(path);
  b.fill(0x5a, 100);
  writeFileSync(path, b);
}

describe('session.db backups', () => {
  it('a backup holds what is still in the WAL, and reads back', () => {
    const s = MetadataStore.open(db);
    addTab(s, 'a');
    const file = backupNow(s, dir, T0);
    s.close();
    const b = MetadataStore.open(file);
    expect(tabs(b)).toEqual(['a']);
    b.close();
    expect(readdirSync(dir).filter((n) => n.includes('tmp'))).toEqual([]);
  });

  it('keeps the newest 7 and touches no other file', () => {
    const s = MetadataStore.open(db);
    for (let i = 0; i < 9; i++) backupNow(s, dir, T0 + i * 24 * HOUR);
    writeFileSync(join(dir, 'session-내 사본.db'), 'x');
    backupNow(s, dir, T0 + 9 * 24 * HOUR);
    s.close();
    expect(listBackups(dir)).toHaveLength(7);
    expect(listBackups(dir)[0]).toContain('session-20261225-');
    expect(existsSync(join(dir, 'session-내 사본.db'))).toBe(true);
  });

  it('is due once a day; a failure is logged, not thrown', () => {
    const s = MetadataStore.open(db);
    backupIfDue(s, dir, T0);
    const first = listBackups(dir)[0]!;
    utimesSync(first, T0 / 1000, T0 / 1000);
    backupIfDue(s, dir, T0 + 5 * HOUR);
    expect(listBackups(dir)).toHaveLength(1);
    backupIfDue(s, dir, T0 + 21 * HOUR);
    expect(listBackups(dir)).toHaveLength(2);
    const file = join(root, 'a-file');
    writeFileSync(file, '');
    expect(() => backupIfDue(s, join(file, 'x'), T0)).not.toThrow();
    expect(console.error).toHaveBeenCalled();
    s.close();
  });
});

describe('openWithRecovery', () => {
  it('a sound DB opens as it is', () => {
    const s = MetadataStore.open(db); addTab(s, 'a'); s.close();
    const r = openWithRecovery(db, dir, T0);
    expect(r.recovery).toBeNull();
    expect(tabs(r.store)).toEqual(['a']);
    r.store.close();
  });

  it.each([
    ['scribbled over', scribble],
    ['not a DB', (p: string) => writeFileSync(p, Buffer.alloc(8192))],
    ['emptied', (p: string) => writeFileSync(p, '')],
  ])('%s: the newest backup is used and the broken file kept', (_name, breakIt) => {
    const s = MetadataStore.open(db);
    addTab(s, 'old'); backupNow(s, dir, T0);
    addTab(s, 'new'); backupNow(s, dir, T0 + HOUR);
    s.close();
    breakIt(db);
    const r = openWithRecovery(db, dir, T0 + 2 * HOUR);
    expect(tabs(r.store)).toEqual(['new', 'old']);
    expect(r.recovery?.backupAt).toEqual(expect.any(Number));
    expect(existsSync(r.recovery!.brokenPath)).toBe(true);
    addTab(r.store, 'after');
    r.store.close();
    expect(openAndList(db)).toEqual(['after', 'new', 'old']);
  });

  it('a broken backup is passed over for the one before', () => {
    const s = MetadataStore.open(db);
    addTab(s, 'old'); backupNow(s, dir, T0);
    addTab(s, 'new'); scribble(backupNow(s, dir, T0 + HOUR));
    s.close();
    scribble(db);
    const r = openWithRecovery(db, dir, T0 + 2 * HOUR);
    expect(tabs(r.store)).toEqual(['old']);
    r.store.close();
  });

  it('broken with no backup: starts empty and says so', () => {
    writeFileSync(db, Buffer.alloc(8192));
    const r = openWithRecovery(db, dir, T0);
    expect(tabs(r.store)).toEqual([]);
    expect(r.recovery).toMatchObject({ backupAt: null });
    r.store.close();
    expect(dbRecoveryMessage(r.recovery!).message).toContain('빈 목록');
    expect(dbRecoveryMessage({ ...r.recovery!, backupAt: T0 }).message).toContain('백업으로');
  });

  it('a DB that is only locked is left alone and the error thrown', () => {
    const s = MetadataStore.open(db); addTab(s, 'a'); backupNow(s, dir, T0); s.close();
    const holder = new Database(db);
    holder.pragma('journal_mode = DELETE');
    holder.exec('BEGIN EXCLUSIVE');
    try {
      expect(() => openWithRecovery(db, dir, T0 + HOUR)).toThrow(/locked/);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    expect(openAndList(db)).toEqual(['a']);
    expect(readdirSync(root).some((n) => n.includes('broken'))).toBe(false);
  }, 60_000);

  it('a DB from an older version is backed up before its tables change', () => {
    const old = new Database(db);
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT, profile TEXT,
      pane_id TEXT, tab_label TEXT, cli_session_id TEXT, status TEXT NOT NULL, exit_code INTEGER,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, closed_at INTEGER);
      INSERT INTO sessions (id, tool, cwd, status, created_at, last_seen_at) VALUES ('a', 'claude', '.', 'running', 1, 1);`);
    old.close();
    openWithRecovery(db, dir, T0).store.close();
    const copy = new Database(listBackups(dir)[0]!, { readonly: true });
    const cols = (copy.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name);
    copy.close();
    expect(cols).not.toContain('tab_order');
    expect(openAndList(db)).toEqual(['a']);
    // Once only: the next start finds the DB up to date.
    openWithRecovery(db, dir, T0 + HOUR).store.close();
    expect(listBackups(dir)).toHaveLength(1);
  });

  it("a newer version's number is not lowered", () => {
    const s = MetadataStore.open(db); s.handle.pragma('user_version = 99'); s.close();
    const r = openWithRecovery(db, dir, T0);
    expect(r.store.handle.pragma('user_version', { simple: true })).toBe(99);
    r.store.close();
    expect(listBackups(dir)).toEqual([]);
  });
});

function openAndList(path: string): string[] {
  const s = MetadataStore.open(path);
  try { return tabs(s); } finally { s.close(); }
}
