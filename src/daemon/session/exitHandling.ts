import type { MetadataStore } from '../store/MetadataStore.js';
import type { Clock, SessionRow } from '../types/session.js';

/** An exit the database couldn't record is tried again this often, this
 *  many times; after that the next start turns the row into a restorable
 *  tab (bootstrap → orphaned). */
const EXIT_RETRY_MS = 5000;
const EXIT_RETRIES = 5;

/** What ExitHandling needs of the SessionManager. */
export interface ExitHandlingHost {
  store: Pick<MetadataStore, 'getSession' | 'closeSession' | 'standbyOne'>;
  now: Clock;
  /** The session a live PTY belongs to; undefined once it was removed (kill()
   *  removes the mapping before the PTY's exit can fire). */
  sessionOfPty(ptyId: string): string | undefined;
  /** Writes the tab's exit event and drops all of its in-memory state. */
  releaseTab(sid: string, ptyId: string, exitCode: number): void;
  emitMutation(): void;
}

/** A tab's end: the PTY exiting by itself, recording it in the database, and
 *  retrying when the database can't take it. */
export class ExitHandling {
  /** Ended tabs whose exit the database couldn't record yet: their rows
   *  still say running with no PTY behind them. */
  private readonly unrecordedExits = new Map<string, { code: number; at: number; triesLeft: number }>();
  private exitRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: ExitHandlingHost) {}

  onPtyExit(ptyId: string, exitCode: number): void {
    const sid = this.host.sessionOfPty(ptyId);
    if (!sid) return;
    // Natural PTY exits only — kill() removes the byPtyId mapping before
    // this hook can fire. On Windows the PTY is cmd.exe wrapping the CLI,
    // so the CLI exiting (back to a cmd prompt) does NOT trigger this; we
    // only see it when cmd.exe itself dies (window close, taskkill, etc).
    let tool = '?';
    try { tool = this.host.store.getSession(sid)?.tool ?? '?'; } catch { /* only for the log line */ }
    console.log(`[SessionManager] PTY exit sid=${sid} tool=${tool} exitCode=${exitCode}`);
    this.host.releaseTab(sid, ptyId, exitCode);
    // The in-memory side is cleaned up above whatever the database says.
    this.recordExit(sid, exitCode, this.host.now());
    this.host.emitMutation();
  }

  /** Mark the row exited. A database that can't take it now (busy, full)
   *  leaves the row 'running' with no PTY: tried again a few times, and
   *  closing that tab records it too (settleStaleRow). Never throws. */
  recordExit(sid: string, code: number, at: number): void {
    try {
      this.host.store.closeSession(sid, code, at);
      this.unrecordedExits.delete(sid);
    } catch (err) {
      if (!this.unrecordedExits.has(sid)) {
        console.error(`[SessionManager] sid=${sid} could not record the exit (will retry): ${(err as Error).message}`);
      }
      // Each failure gets its own tries: one long outage must not use up
      // the retries of a tab that fails later.
      this.unrecordedExits.set(sid, { code, at, triesLeft: EXIT_RETRIES });
      this.scheduleExitRetry();
    }
  }

  private scheduleExitRetry(): void {
    if (this.exitRetryTimer) return;
    if (![...this.unrecordedExits.values()].some((e) => e.triesLeft > 0)) return;
    this.exitRetryTimer = setTimeout(() => {
      this.exitRetryTimer = null;
      let done = 0;
      for (const [sid, e] of [...this.unrecordedExits]) {
        if (e.triesLeft <= 0) continue; // left to closing the tab, or the next start
        e.triesLeft--;
        try { this.host.store.closeSession(sid, e.code, e.at); this.unrecordedExits.delete(sid); done++; } catch { /* next round */ }
      }
      if (done > 0) this.host.emitMutation();
      this.scheduleExitRetry();
    }, EXIT_RETRY_MS);
    this.exitRetryTimer.unref?.();
  }

  /** Closing (or suspending) a tab whose PTY is already gone but whose row
   *  still says running — its exit couldn't be recorded. Without this the
   *  tab could not be closed at all: there is no PTY to end. */
  settleStaleRow(id: string, to: 'exited' | 'orphaned'): void {
    let row: SessionRow | null;
    try { row = this.host.store.getSession(id); } catch { return; }
    if (row?.status !== 'running') return;
    const pending = this.unrecordedExits.get(id);
    const at = pending?.at ?? this.host.now();
    if (to === 'exited') {
      this.recordExit(id, pending?.code ?? 0, at);
    } else {
      try {
        this.host.store.standbyOne(id, at);
        this.unrecordedExits.delete(id);
      } catch (err) {
        console.error(`[SessionManager] sid=${id} could not be marked restorable: ${(err as Error).message}`);
        return;
      }
    }
    this.host.emitMutation();
  }

  /** App quit: the caller marks the rows orphaned; nothing is left to record. */
  clear(): void {
    this.unrecordedExits.clear();
    if (this.exitRetryTimer) { clearTimeout(this.exitRetryTimer); this.exitRetryTimer = null; }
  }
}
