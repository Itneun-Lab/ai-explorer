import { join } from 'node:path';
import type { MetadataStore } from '../store/MetadataStore.js';
import { EventLog, readLogTail } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { lastScreenSteps, type ScreenStep } from './lastScreen.js';

/** What TabLogFiles needs of the SessionManager. */
export interface TabLogFilesHost {
  store: Pick<MetadataStore, 'getSession' | 'getLogRoot'>;
  /** Root directory for NEW sessions' event logs. A function is read per
   *  tab, so a data folder changed in settings applies to the next tab. An
   *  existing session keeps the folder recorded with it (log_root). */
  eventRoot: string | (() => string);
  /** The open log of a running tab, if it has one. */
  liveLog(id: string): EventLog | null | undefined;
}

/** Where a tab's event log is and how to read it (also after the tab ended).
 *  Reading never creates a folder. */
export class TabLogFiles {
  constructor(private readonly host: TabLogFilesHost) {}

  /** The folder new tabs write their logs in. */
  currentRoot(): string {
    const r = this.host.eventRoot;
    return typeof r === 'function' ? r() : r;
  }

  /** Where `id`'s log was written: the recorded folder, else (rows from
   *  before log_root, normally backfilled at startup) the current one. */
  private rootOf(id: string): string {
    return this.host.store.getLogRoot(id) ?? this.currentRoot();
  }

  /** A closed tab's last screen (see lastScreen.ts); null for an unknown id.
   *  Reads only the end of the log and never creates its folder. */
  lastScreen(id: string): ScreenStep[] | null {
    if (!this.host.store.getSession(id)) return null;
    return lastScreenSteps(join(this.rootOf(id), id));
  }

  /** The folder holding `id`'s event log (`events.ndjson`, then `events-N.ndjson`
   *  as it rotates), where it was written; null for an unknown id. Only works
   *  the path out: nothing is opened or created. */
  logDirOf(id: string): string | null {
    if (!this.host.store.getSession(id)) return null;
    return join(this.rootOf(id), id);
  }

  /** The last events of `id`'s log, reading at most `maxBytes` from its end
   *  (see readLogTail); null for an unknown id. Never creates the folder. */
  readTail(id: string, maxBytes: number): { events: SessionEvent[]; complete: boolean } | null {
    if (!this.host.store.getSession(id)) return null;
    return readLogTail(join(this.rootOf(id), id), maxBytes);
  }

  /** Read persisted events for a session from the given seq onward. */
  *readEvents(id: string, fromSeq: number): IterableIterator<SessionEvent> {
    const log = this.host.liveLog(id);
    if (log) { yield* log.readFrom(fromSeq); return; }
    const reader = EventLog.open(this.rootOf(id), id);
    try { yield* reader.readFrom(fromSeq); } finally { reader.close(); }
  }
}
