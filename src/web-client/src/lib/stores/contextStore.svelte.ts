import type { ContextInfo, ContextItem } from '../api/types';

/**
 * Context size of claude/codex tabs as the daemon reports it
 * (session/contextMonitor.ts). Shown at the right end of the tab bar for the
 * active tab.
 */
export class ContextStore {
  private items = $state<Record<string, ContextInfo>>({});

  /** Apply one `context` message. A full list replaces what was there. */
  apply(msg: { full?: boolean; items: ContextItem[] }): void {
    if (msg.full) {
      const next: Record<string, ContextInfo> = {};
      for (const it of msg.items) if (it.used !== null) next[it.id] = info(it, it.used);
      this.items = next;
      return;
    }
    for (const it of msg.items) {
      if (it.used === null) delete this.items[it.id];
      else this.items[it.id] = info(it, it.used);
    }
  }

  get(id: string): ContextInfo | null {
    return this.items[id] ?? null;
  }
}

function info(it: ContextItem, used: number): ContextInfo {
  return { used, window: it.window, at: it.at };
}

export const contextStore = new ContextStore();
