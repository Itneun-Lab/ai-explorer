import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionRow } from '../types/session.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneDeps {
  /** Root(s) holding one `<sessionId>/events*.ndjson` folder per session —
   *  the current data folder plus every folder sessions were recorded in. */
  eventRoot: string | string[];
  /** Keep logs this many days after the session ended. <= 0 keeps everything. */
  days: number;
  now: number;
  getSession: (id: string) => Pick<SessionRow, 'status' | 'closedAt' | 'lastSeenAt'> | null;
}

export interface PruneResult { removed: number; failed: number }

/**
 * Delete event logs of sessions that ended more than `days` ago. Logs were
 * never cleaned up before, so a data folder grows by every session ever run
 * (8+ GB observed). Running and orphaned (restorable) sessions are never
 * touched — their log backs the live terminal / the restore preview. A folder
 * with no DB row (pre-DB history, deleted rows) goes by its mtime instead.
 *
 * Async and sequential on purpose: the first run may remove gigabytes, and
 * this runs inside the Electron main process.
 */
export async function pruneSessionLogs(deps: PruneDeps): Promise<PruneResult> {
  const result: PruneResult = { removed: 0, failed: 0 };
  if (!(deps.days > 0)) return result;
  const cutoff = deps.now - deps.days * DAY_MS;

  const roots = [...new Set(Array.isArray(deps.eventRoot) ? deps.eventRoot : [deps.eventRoot])];
  for (const root of roots) await pruneRoot(root, deps, cutoff, result);
  return result;
}

async function pruneRoot(root: string, deps: PruneDeps, cutoff: number, result: PruneResult): Promise<void> {
  let names: string[];
  try { names = await readdir(root); }
  catch { return; } // no sessions folder (yet), or that drive is gone

  for (const name of names) {
    if (!name.startsWith('sess-')) continue;
    const dir = join(root, name);
    let endedAt: number;
    const row = deps.getSession(name);
    if (row) {
      if (row.status !== 'exited') continue;
      endedAt = row.closedAt ?? row.lastSeenAt;
    } else {
      try {
        const st = await stat(dir);
        if (!st.isDirectory()) continue;
        endedAt = st.mtimeMs;
      } catch { continue; }
    }
    if (endedAt >= cutoff) continue;
    try {
      await rm(dir, { recursive: true, force: true });
      result.removed++;
    } catch {
      result.failed++; // locked (AV scan, indexer) — next run retries
    }
  }
}
