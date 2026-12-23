import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MetadataStore } from './MetadataStore.js';

/**
 * Backups of session.db (tabs, groups, schedules) and starting from one when
 * the DB is broken. A broken DB used to stop every start with nothing to go
 * back to.
 */

const KEEP = 7;
const FRESH_MS = 20 * 60 * 60 * 1000;
/** Only the exact names made here are ever listed or removed. */
const NAME = /^session-\d{8}-\d{6}\.db$/;

function stamp(at: number): string {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Newest first (the names sort by time). */
export function listBackups(dir: string): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => NAME.test(n)).sort().reverse().map((n) => join(dir, n));
}

/** Write one backup now and drop all but the newest few. Throws when it
 *  can't be written or doesn't read back; the older ones are then kept. */
export function backupNow(store: MetadataStore, dir: string, now: number): string {
  mkdirSync(dir, { recursive: true });
  const to = join(dir, `session-${stamp(now)}.db`);
  if (existsSync(to)) return to;
  const tmp = `${to}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  try {
    store.copyTo(tmp);
    MetadataStore.verify(tmp);
    renameSync(tmp, to);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* the first error matters */ }
    throw err;
  }
  for (const old of listBackups(dir).slice(KEEP)) {
    try { rmSync(old, { force: true }); } catch { /* next time */ }
  }
  return to;
}

/** Back up unless the newest one is under a day old. Never throws. */
export function backupIfDue(store: MetadataStore, dir: string, now: number): void {
  const newest = listBackups(dir)[0];
  try {
    // A clock that went back leaves one "in the future": that counts as old.
    if (newest) {
      const age = now - statSync(newest).mtimeMs;
      if (age >= 0 && age < FRESH_MS) return;
    }
    backupNow(store, dir, now);
  } catch (err) {
    console.error(`[ai-explorer] session.db backup failed: ${(err as Error).message}`);
  }
}

export interface DbRecovery {
  /** Where the broken DB was put. */
  brokenPath: string;
  /** When the backup in use was made; null = none was usable, started empty. */
  backupAt: number | null;
}

function isBroken(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB');
}

/** A power cut can leave the file empty, which SQLite takes for a new DB. */
function emptied(dbPath: string, backupDir: string): boolean {
  try { return statSync(dbPath).size === 0 && listBackups(backupDir).length > 0; }
  catch { return false; }
}

/**
 * Open session.db; when it is broken, put it aside and start from the newest
 * backup that opens (or empty). Any other failure (locked, no access, drive
 * gone) is thrown as before: the file may be fine.
 */
export function openWithRecovery(dbPath: string, backupDir: string, now: number): { store: MetadataStore; recovery: DbRecovery | null } {
  const beforeUpgrade = (s: MetadataStore): void => {
    try { backupNow(s, backupDir, now); }
    catch (err) { console.error(`[ai-explorer] session.db backup before the upgrade failed: ${(err as Error).message}`); }
  };
  if (!emptied(dbPath, backupDir)) {
    try { return { store: MetadataStore.open(dbPath, { beforeUpgrade }), recovery: null }; }
    catch (err) {
      if (!isBroken(err)) throw err;
      console.error(`[ai-explorer] session.db is broken: ${(err as Error).message}`);
    }
  }
  const brokenPath = `${dbPath}.broken-${stamp(now)}`;
  // The WAL first: left next to another DB file it would be applied to it.
  for (const suffix of ['-wal', '-shm', '']) {
    if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, brokenPath + suffix);
  }
  for (const backup of listBackups(backupDir)) {
    try {
      copyFileSync(backup, dbPath);
      const store = MetadataStore.open(dbPath);
      const backupAt = statSync(backup).mtimeMs;
      console.error(`[ai-explorer] session.db restored from ${backup}; the broken one is ${brokenPath}`);
      return { store, recovery: { brokenPath, backupAt } };
    } catch (err) {
      console.error(`[ai-explorer] backup ${backup} is not usable: ${(err as Error).message}`);
      for (const suffix of ['-wal', '-shm', '']) rmSync(dbPath + suffix, { force: true });
    }
  }
  console.error(`[ai-explorer] no usable session.db backup, starting empty; the broken one is ${brokenPath}`);
  return { store: MetadataStore.open(dbPath), recovery: { brokenPath, backupAt: null } };
}
