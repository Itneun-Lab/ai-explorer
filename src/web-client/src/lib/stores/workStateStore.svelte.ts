import { untrack } from 'svelte';
import type { WorkInfo, WorkStateItem } from '../api/types';

/** One tab's state before and after a daemon message (next null: tab ended). */
export interface WorkChange {
  id: string;
  prev: WorkInfo | null;
  next: WorkInfo | null;
}

/** What a tab shows: the spinner while it works, ✓ / ! until a finished tab is seen. */
export type WorkMark = 'working' | 'done' | 'input' | null;

/**
 * claude/codex tabs' work state as the daemon reports it (작업 중 / 완료 /
 * 확인 필요), plus which finished tabs the user has not looked at yet.
 * The daemon decides the state (session/workState.ts); this only mirrors it.
 */
export class WorkStateStore {
  private states = $state<Record<string, WorkInfo>>({});
  /** Finished (done/input) while out of view — cleared once the tab is seen. */
  private unseen = $state<Record<string, boolean>>({});

  /** Apply one `work-state` message. A full list (on connect) is history,
   *  not news, so it reports no changes — nothing is notified for it. */
  apply(msg: { full?: boolean; items: WorkStateItem[] }): WorkChange[] {
    if (msg.full) {
      const next: Record<string, WorkInfo> = {};
      for (const it of msg.items) if (!('gone' in it)) next[it.id] = strip(it);
      this.states = next;
      for (const id of Object.keys(this.unseen)) {
        const s = next[id]?.state;
        if (s !== 'done' && s !== 'input') delete this.unseen[id];
      }
      return [];
    }
    const changes: WorkChange[] = [];
    for (const it of msg.items) {
      const prev = this.states[it.id] ?? null;
      if ('gone' in it) {
        if (prev) delete this.states[it.id];
        if (it.id in this.unseen) delete this.unseen[it.id];
        changes.push({ id: it.id, prev, next: null });
        continue;
      }
      const next = strip(it);
      this.states[it.id] = next;
      if (next.state === 'working' || next.state === 'idle') this.markSeen(it.id);
      changes.push({ id: it.id, prev, next });
    }
    return changes;
  }

  get(id: string): WorkInfo | null {
    return this.states[id] ?? null;
  }

  /** The daemon watches this tab (a claude or codex tab that is running). */
  tracked(id: string): boolean {
    return id in this.states;
  }

  /** Tabs that lose something if the app closes now: at work (also in the
   *  background), or waiting for the user's answer. */
  get busyCount(): number {
    return Object.values(this.states).filter((w) => w.state === 'working' || w.state === 'input' || !!w.background || !!w.unfinished).length;
  }

  mark(id: string): WorkMark {
    const w = this.states[id];
    if (!w) return null;
    if (w.state === 'working') return 'working';
    if ((w.state === 'done' || w.state === 'input') && this.unseen[id]) return w.state;
    return null;
  }

  isUnseen(id: string): boolean {
    return this.unseen[id] === true;
  }

  markUnseen(id: string): void {
    if (!this.unseen[id]) this.unseen[id] = true;
  }

  /** Untracked read: an $effect that clears what is on screen must not
   *  re-run (and clear again) when a mark is set on the tab it shows. */
  markSeen(id: string): void {
    untrack(() => { if (this.unseen[id]) delete this.unseen[id]; });
  }

  unseenIds(): string[] {
    return Object.keys(this.unseen);
  }
}

function strip(it: { id: string } & WorkInfo): WorkInfo {
  const { id: _id, ...info } = it;
  return info;
}

export const workStateStore = new WorkStateStore();
