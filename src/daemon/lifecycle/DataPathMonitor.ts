import { stat } from 'node:fs/promises';

/**
 * Watches that the data folder (session.db, session logs) stays reachable.
 *
 * Motivation: the data drive (an NVMe on D:) once vanished mid-run. The app
 * kept going with every write failing and tabs piling up. Now the client gets
 * a banner and new tabs are refused until the folder comes back.
 */

export interface DataPathStatus {
  ok: boolean;
  path: string;
  /** Why the last probe failed (error code or 'timeout'). */
  reason?: string;
  /** Set while a tab's log cannot be written (the error code, e.g. ENOSPC)
   *  although the folder is there. */
  logError?: string;
}

export interface DataPathMonitorOptions {
  /** The folder to watch. A function is read on every probe, so a data
   *  folder changed in settings is followed without a restart. */
  path: string | (() => string);
  /** While false the monitor reports ok without probing — e.g. a fresh
   *  install whose default folder doesn't exist until the user confirms (or
   *  changes) it on the first-run screen. */
  enabled?: () => boolean;
  intervalMs?: number;
  /** A probe still pending after this long counts as a failure — a hung
   *  drive often stalls I/O instead of failing it. */
  timeoutMs?: number;
  /** Consecutive failures before reporting unreachable (avoids flicker). */
  failThreshold?: number;
  /** Injectable for tests. Resolves when the folder is usable. */
  probe?: (path: string) => Promise<void>;
}

async function defaultProbe(path: string): Promise<void> {
  const s = await stat(path);
  if (!s.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
}

export class DataPathMonitor {
  private readonly pathOf: () => string;
  private readonly enabled: () => boolean;
  /** Folder the current status and failure count refer to. */
  private path: string;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly failThreshold: number;
  private readonly probe: (path: string) => Promise<void>;
  private current: DataPathStatus;
  private failures = 0;
  private logError: string | null = null;
  /** A probe is in flight. Never start another: a hung stat holds a libuv
   *  thread-pool worker, and stacking them would starve all other fs I/O. */
  private pending = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(s: DataPathStatus) => void>();

  constructor(opts: DataPathMonitorOptions) {
    const p = opts.path;
    this.pathOf = typeof p === 'function' ? p : () => p;
    this.enabled = opts.enabled ?? (() => true);
    this.path = this.pathOf();
    this.intervalMs = opts.intervalMs ?? 10_000;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.failThreshold = opts.failThreshold ?? 2;
    this.probe = opts.probe ?? defaultProbe;
    this.current = { ok: true, path: this.path };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check(); }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): DataPathStatus {
    return { ...this.current, ...(this.logError !== null ? { logError: this.logError } : {}) };
  }

  /** From the tabs (session/logHealth.ts); null = every log saves again. */
  setLogError(reason: string | null): void {
    if (reason === this.logError) return;
    this.logError = reason;
    this.notify();
  }

  onChange(fn: (s: DataPathStatus) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** One probe round. Public for tests, and called right after settings
   *  change so a new folder clears (or raises) the banner at once. */
  async check(): Promise<void> {
    const path = this.pathOf();
    if (path !== this.path || !this.enabled()) {
      // A different folder (or none to watch yet): earlier failures were
      // about something else. Start clean and report ok until proven gone.
      const moved = path !== this.path;
      this.path = path;
      this.failures = 0;
      if (!this.current.ok) this.set({ ok: true, path });
      else this.current = { ok: true, path };
      // A probe of the old folder still in flight says nothing about this one.
      if (!this.enabled() || (moved && this.pending)) return;
    }
    if (this.pending) {
      // Previous probe never settled — that is itself a failure signal.
      this.fail('timeout');
      return;
    }
    this.pending = true;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<void>((resolve) => {
      timeout = setTimeout(() => { timedOut = true; resolve(); }, this.timeoutMs);
      timeout.unref?.();
    });
    const run = this.probe(this.path).then(
      () => { this.pending = false; return null; },
      (err: unknown) => {
        this.pending = false;
        return (err as { code?: string }).code ?? (err instanceof Error ? err.message : 'error');
      },
    );
    const outcome = await Promise.race([run, deadline.then(() => undefined)]);
    if (timeout) clearTimeout(timeout);
    if (timedOut && outcome === undefined) { this.fail('timeout'); return; }
    if (outcome === null) this.succeed();
    else this.fail(outcome ?? 'error');
  }

  private succeed(): void {
    this.failures = 0;
    if (!this.current.ok) this.set({ ok: true, path: this.path });
  }

  private fail(reason: string): void {
    this.failures++;
    if (this.failures >= this.failThreshold && (this.current.ok || this.current.reason !== reason)) {
      this.set({ ok: false, path: this.path, reason });
    }
  }

  private set(s: DataPathStatus): void {
    this.current = s;
    console.error(s.ok
      ? `[ai-explorer] data folder reachable again: ${s.path}`
      : `[ai-explorer] data folder unreachable (${s.reason}): ${s.path}`);
    this.notify();
  }

  private notify(): void {
    const s = this.status();
    for (const fn of this.listeners) {
      try { fn({ ...s }); } catch { /* listener errors never stop the monitor */ }
    }
  }
}
