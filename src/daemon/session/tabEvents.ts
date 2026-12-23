import type { EventLog, WriteInput } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { LogHealth } from './logHealth.js';

export type EventListener = (event: SessionEvent) => void;

/**
 * What happens to an event of a tab: written to its log, sent to whoever
 * listens, and the warning when the log cannot be written. Listeners are kept
 * by session id and not on the tab: a client may subscribe to an id that has
 * no live tab (it only reads the log), and a spawn event goes out before the
 * tab is registered. They end with the tab (`dropListeners`).
 */
export class TabEvents {
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly health: LogHealth;

  /** `onLogHealth` gets the error code of a failing tab, or null when every
   *  live tab saves again. */
  constructor(onLogHealth?: (reason: string | null) => void) {
    this.health = new LogHealth(onLogHealth);
  }

  subscribe(sessionId: string, listener: EventListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => { this.listeners.get(sessionId)?.delete(listener); };
  }

  emit(sessionId: string, event: SessionEvent): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const fn of set) {
      try { fn(event); } catch { /* swallow listener errors */ }
    }
  }

  /**
   * Write an event to the tab's log. A log that cannot be written (full disk,
   * a data drive that dropped out) must not stop the tab: the event still
   * goes to the screen, input still reaches the CLI and an exit still closes
   * the row. Only the copy on disk is missing, and the window says so (LogHealth).
   */
  record(sid: string, log: EventLog, input: WriteInput): SessionEvent {
    const r = log.tryWrite(input);
    this.health.result(sid, r.error);
    return r.event;
  }

  closeLog(log: EventLog | null | undefined): void {
    try { log?.close(); } catch (err) {
      console.error(`[SessionManager] log close failed: ${(err as Error).message}`);
    }
  }

  /** The tab ended: nobody listens to it any more. */
  dropListeners(sid: string): void {
    this.listeners.delete(sid);
  }

  /** The tab ended: its log warning goes (the window hears when it was the last). */
  forgetHealth(sid: string): void {
    this.health.forget(sid);
  }

  /** App quit: every tab ended at once. */
  clear(): void {
    this.listeners.clear();
    this.health.clear();
  }
}
