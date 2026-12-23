/**
 * Per-session "unseen output" flags driving the activity dot on hidden tabs.
 *
 * TerminalInstance marks a session when live output lands while its terminal
 * slot is hidden (display:none — i.e. it isn't its pane's active tab);
 * TabBar clears the flag when the tab becomes active. Boolean writes are
 * guarded so a high-throughput stream (batched output every ~8ms) doesn't
 * trigger a reactive update per chunk — only the false→true edge writes.
 */
class ActivityStore {
  private flags = $state<Record<string, boolean>>({});

  mark(sid: string): void {
    if (!this.flags[sid]) this.flags[sid] = true;
  }

  clear(sid: string): void {
    if (this.flags[sid]) this.flags[sid] = false;
  }

  has(sid: string): boolean {
    return this.flags[sid] === true;
  }

  /** Drop a session's entry entirely (tab closed/removed). */
  forget(sid: string): void {
    if (sid in this.flags) delete this.flags[sid];
  }
}

export const activityStore = new ActivityStore();
