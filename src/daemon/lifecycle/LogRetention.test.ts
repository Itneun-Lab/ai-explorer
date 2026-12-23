import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneSessionLogs } from './LogRetention.js';
import type { SessionRow } from '../types/session.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-retention-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function mkLog(id: string): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.ndjson'), '{}\n');
  return dir;
}

type Meta = Pick<SessionRow, 'status' | 'closedAt' | 'lastSeenAt'>;

describe('pruneSessionLogs', () => {
  it('removes only logs of sessions that ended before the cutoff', async () => {
    const rows: Record<string, Meta> = {
      'sess-old-exited': { status: 'exited', closedAt: NOW - 40 * DAY, lastSeenAt: 0 },
      'sess-new-exited': { status: 'exited', closedAt: NOW - 5 * DAY, lastSeenAt: 0 },
      'sess-old-running': { status: 'running', closedAt: null, lastSeenAt: NOW - 90 * DAY },
      'sess-old-orphan': { status: 'orphaned', closedAt: NOW - 90 * DAY, lastSeenAt: 0 },
      'sess-exited-noclose': { status: 'exited', closedAt: null, lastSeenAt: NOW - 60 * DAY },
    };
    for (const id of Object.keys(rows)) mkLog(id);

    const r = await pruneSessionLogs({ eventRoot: root, days: 30, now: NOW, getSession: (id) => rows[id] ?? null });

    expect(r).toEqual({ removed: 2, failed: 0 });
    expect(existsSync(join(root, 'sess-old-exited'))).toBe(false);
    expect(existsSync(join(root, 'sess-exited-noclose'))).toBe(false);
    expect(existsSync(join(root, 'sess-new-exited'))).toBe(true);
    expect(existsSync(join(root, 'sess-old-running'))).toBe(true);
    expect(existsSync(join(root, 'sess-old-orphan'))).toBe(true);
  });

  it('falls back to folder mtime when the DB has no row', async () => {
    const old = mkLog('sess-unknown-old');
    const oldTime = new Date(NOW - 45 * DAY);
    utimesSync(old, oldTime, oldTime);
    const fresh = mkLog('sess-unknown-new');
    const freshTime = new Date(NOW - 1 * DAY);
    utimesSync(fresh, freshTime, freshTime);

    const r = await pruneSessionLogs({ eventRoot: root, days: 30, now: NOW, getSession: () => null });

    expect(r.removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('keeps everything when retention is 0 and ignores non-session entries', async () => {
    mkLog('sess-ancient');
    mkdirSync(join(root, 'not-a-session'));
    const getSession = (): Meta => ({ status: 'exited', closedAt: 0, lastSeenAt: 0 });

    expect(await pruneSessionLogs({ eventRoot: root, days: 0, now: NOW, getSession })).toEqual({ removed: 0, failed: 0 });
    expect(existsSync(join(root, 'sess-ancient'))).toBe(true);

    await pruneSessionLogs({ eventRoot: root, days: 30, now: NOW, getSession });
    expect(existsSync(join(root, 'not-a-session'))).toBe(true);
  });

  it('is a no-op when the sessions folder does not exist yet', async () => {
    const r = await pruneSessionLogs({ eventRoot: join(root, 'missing'), days: 30, now: NOW, getSession: () => null });
    expect(r).toEqual({ removed: 0, failed: 0 });
  });
});
