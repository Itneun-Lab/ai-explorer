import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LockData {
  pid: number;
  startedAt: number;
  heartbeatAt: number;
  version: string;
}

/**
 * - clean: no lock, the previous daemon shut down cleanly.
 * - alive: its PID runs and its heartbeat is current — another daemon owns it.
 * - stale: its PID runs but the heartbeat is far off. Either the PID now names
 *   another process (Windows reuses PIDs, e.g. after a crash and reboot), or
 *   the owner is alive but just woke from sleep or saw the clock move. See
 *   settle().
 * - dirty: the previous daemon died without releasing the lock.
 */
export type InspectResult =
  | { state: 'clean' }
  | { state: 'alive'; data: LockData }
  | { state: 'stale'; data: LockData }
  | { state: 'dirty'; data: LockData | null };

export type IsAlive = (pid: number) => boolean;
export type Now = () => number;
export type Sleep = (ms: number) => Promise<void>;

/** A running daemon rewrites heartbeatAt every 5 s. A heartbeat further than
 *  this from now (either way: the clock can move back) needs a second look. */
export const LOCK_STALE_MS = 60_000;

export const LockFile = {
  /** Classify whether the previous daemon shut down cleanly. */
  inspect(
    path: string,
    isAlive: IsAlive = defaultIsAlive,
    now: Now = Date.now,
    selfPid: number = process.pid,
  ): InspectResult {
    if (!existsSync(path)) return { state: 'clean' };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return { state: 'dirty', data: null };
    }
    const data = asLockData(raw);
    if (!data) return { state: 'dirty', data: null };
    // Our own PID: the lock's owner is gone and the PID came round to us.
    if (data.pid === selfPid || !isAlive(data.pid)) return { state: 'dirty', data };
    if (Math.abs(now() - data.heartbeatAt) > LOCK_STALE_MS) return { state: 'stale', data };
    return { state: 'alive', data };
  },

  /**
   * inspect(), with a second look at a stale lock: a live daemon writes a
   * fresh heartbeat within one interval of waking, a reused PID never does.
   * Waits `waitMs` (a bit over one heartbeat interval) and inspects again; a
   * lock still stale then is dirty. Never returns 'stale'.
   */
  async settle(
    path: string,
    waitMs: number,
    sleep: Sleep = defaultSleep,
    isAlive: IsAlive = defaultIsAlive,
    now: Now = Date.now,
  ): Promise<InspectResult> {
    const first = LockFile.inspect(path, isAlive, now);
    if (first.state !== 'stale') return first;
    await sleep(waitMs);
    const again = LockFile.inspect(path, isAlive, now);
    return again.state === 'stale' ? { state: 'dirty', data: again.data } : again;
  },

  acquire(
    path: string,
    init: { pid: number; version: string },
    now: Now = Date.now,
  ): LockData {
    const ts = now();
    const data: LockData = {
      pid: init.pid,
      startedAt: ts,
      heartbeatAt: ts,
      version: init.version,
    };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data));
    return data;
  },

  heartbeat(path: string, now: Now = Date.now): void {
    if (!existsSync(path)) return;
    const current = JSON.parse(readFileSync(path, 'utf8')) as LockData;
    current.heartbeatAt = now();
    writeFileSync(path, JSON.stringify(current));
  },

  release(path: string): void {
    rmSync(path, { force: true });
  },
};

/** The lock as written by acquire(), or null when it isn't one. A value
 *  that isn't a finite number must never reach the session store. */
function asLockData(raw: unknown): LockData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const { pid, heartbeatAt, startedAt, version } = r;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof heartbeatAt !== 'number' || !Number.isFinite(heartbeatAt)) return null;
  return {
    pid,
    heartbeatAt,
    startedAt: typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : heartbeatAt,
    version: typeof version === 'string' ? version : '',
  };
}

const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we lack permission — still "alive"
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
