import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MetadataStore } from '../store/MetadataStore.js';
import { EventLog } from '../store/EventLog.js';
import type { RestoreOffer } from '../types/session.js';

export interface RestoreOfferWithPreview extends RestoreOffer {
  /** Last ~16 KB of concatenated output, suitable for replay into xterm. */
  screenPreview: string;
}

export interface RestorePlannerDeps {
  store: MetadataStore;
  /** Fallback for rows with no recorded log folder (see MetadataStore.getLogRoot). */
  eventRoot: string | (() => string);
  /** Max bytes of preview to attach per offer. Default 16 KB. */
  previewBytes?: number;
}

const DEFAULT_PREVIEW = 16 * 1024;

export class RestorePlanner {
  constructor(private readonly deps: RestorePlannerDeps) {}

  compute(): RestoreOfferWithPreview[] {
    const limit = this.deps.previewBytes ?? DEFAULT_PREVIEW;
    return this.deps.store.listSessions('orphaned').map((row) => ({
      id: row.id,
      tool: row.tool,
      cwd: row.cwd,
      tabLabel: row.tabLabel,
      lastSeenAt: row.lastSeenAt,
      paneId: row.paneId,
      screenPreview: this.previewFor(row.id, limit),
    }));
  }

  private previewFor(sessionId: string, limit: number): string {
    const fallback = this.deps.eventRoot;
    const root = this.deps.store.getLogRoot(sessionId)
      ?? (typeof fallback === 'function' ? fallback() : fallback);
    if (!existsSync(join(root, sessionId))) return '';
    // One unreadable log (failing drive, locked folder) must not take the
    // other offers with it: the preview is only a picture of the last screen.
    try {
      const reader = EventLog.open(root, sessionId);
      try { return reader.tailOutput(limit); } finally { reader.close(); }
    } catch (err) {
      console.error(`[ai-explorer] restore preview skipped for ${sessionId}: ${(err as Error).message}`);
      return '';
    }
  }
}
