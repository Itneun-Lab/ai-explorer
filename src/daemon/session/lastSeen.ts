import type { MetadataStore } from '../store/MetadataStore.js';
import type { LiveTab } from './liveTab.js';

/** Minimum gap between persisted last_seen_at updates per session. */
export const LAST_SEEN_WRITE_MS = 2000;

/**
 * last_seen_at only drives coarse decisions (idle-suspend after minutes,
 * which tab counts as most recent), so it is persisted at most every
 * LAST_SEEN_WRITE_MS instead of on every ~8ms output batch — each write is a
 * SQLite commit on the main process.
 */
export class LastSeenWriter {
  constructor(private readonly store: Pick<MetadataStore, 'updateLastSeen'>) {}

  /** The tab printed something at `now`. */
  touch(tab: Pick<LiveTab, 'id' | 'lastSeenWrittenAt' | 'lastSeenFailed'>, now: number): void {
    if (now - tab.lastSeenWrittenAt < LAST_SEEN_WRITE_MS) return;
    // Marked as written either way: a database that can't be written
    // (busy, disk full) is not retried on every output batch, and the
    // output itself — already logged and sent — must not be lost to it.
    tab.lastSeenWrittenAt = now;
    try {
      this.store.updateLastSeen(tab.id, now);
    } catch (err) {
      if (!tab.lastSeenFailed) {
        tab.lastSeenFailed = true;
        console.error(`[SessionManager] sid=${tab.id} last-seen update failed (tab keeps running): ${(err as Error).message}`);
      }
    }
  }
}
