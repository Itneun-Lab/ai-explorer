import type { BackgroundInfo, BackgroundItem } from '../api/types';

/**
 * AI tabs that run something in the background while their CLI rests, as
 * the daemon reports them (session/BackgroundMonitor.ts). Shown as a still
 * teal ring in the tab's work mark. Not tied to the work-state list: agy
 * tabs have no work state but can have the mark.
 */
export class BackgroundStore {
  private items = $state<Record<string, BackgroundInfo>>({});

  /** Apply one `background` message. A full list replaces what was there. */
  apply(msg: { full?: boolean; items: BackgroundItem[] }): void {
    if (msg.full) {
      const next: Record<string, BackgroundInfo> = {};
      for (const it of msg.items) if (!('gone' in it)) next[it.id] = strip(it);
      this.items = next;
      return;
    }
    for (const it of msg.items) {
      if ('gone' in it) delete this.items[it.id];
      else this.items[it.id] = strip(it);
    }
  }

  get(id: string): BackgroundInfo | null {
    return this.items[id] ?? null;
  }
}

function strip(it: { id: string } & BackgroundInfo): BackgroundInfo {
  const { id: _id, ...info } = it;
  return info;
}

export const backgroundStore = new BackgroundStore();
