/**
 * "The SessionRow set changed" (create/kill/rename/move/restore/exit). The WS
 * gateway subscribes to broadcast a "refresh" sentinel to every connected
 * client, so an action on one client (Electron/web) propagates to the others
 * without polling. Payload-less by design — listeners just re-fetch `list()`
 * since multiple mutations can coalesce into one refresh.
 */
export class MutationBus {
  private readonly listeners = new Set<() => void>();
  /** While > 0 (a tab being replaced), mutations are held and sent once at
   *  the end, after the replacement is announced (see tabRestore.ts). */
  private muted = 0;
  private held = false;

  /** Subscribe; returns an unsubscribe function. */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  emit(): void {
    if (this.muted > 0) { this.held = true; return; }
    for (const cb of this.listeners) {
      try { cb(); } catch (err) { console.error('[SessionManager] mutation listener threw:', err); }
    }
  }

  /** Runs `fn` with sessions-changed held back (a tab being replaced).
   *  `changed()` says one is due: it is sent once, after `fn` ends however it
   *  ends, or immediately when no hold is left. */
  hold<T>(fn: (changed: () => void) => T): T {
    this.muted++;
    try {
      return fn(() => { this.held = true; });
    } finally {
      this.muted--;
      if (this.muted === 0 && this.held) {
        this.held = false;
        this.emit();
      }
    }
  }
}
