import type { BackgroundMark as BackgroundItem } from '../../shared/api.js';
import type { SessionRow } from '../types/session.js';
import type { SessionManager } from './SessionManager.js';
export type { BackgroundMark as BackgroundItem } from '../../shared/api.js';

/**
 * "출력 없이 백그라운드에서 실행 중" — an AI tab whose CLI is not working,
 * but something it started still runs: a dev server or a background shell
 * (claude `· 1 shell ·`, codex `1 background terminal running`), claude's
 * background agents, agy's long commands (`1 task(s)`). The tab bar shows a
 * still teal ring for it (WorkMark.svelte); the spinner is for working.
 *
 *  - claude, codex: not 'working', and a process the CLI started after its
 *    first work in this run (SessionManager.extraProcessList — the rule 유휴 탭 자동 종료
 *    uses) is seen on two scans in a row, so a tool command still exiting at
 *    the stop doesn't flash the mark. claude's "N background agents to
 *    finish" at the stop counts too: those run inside claude, with no
 *    process of their own, and hold until it works again or exits
 *    (SessionManager.cliState 'gone').
 *  - agy (no work state, no title): its footer says it has commands running,
 *    it has not been busy for AGY_QUIET_MS (OutputActivity: agy animates
 *    while it works; a lone repaint is not work), and the tab still has a
 *    process besides agy itself (when that can be told).
 *
 * Tabs whose CLI signals (SessionManager.isSignalled, signalHub.ts) get the
 * counts from it instead of the screen: claude's `Stop.background_tasks` (the
 * shells and agents reach `workInfo` as `background` and `agents`; the shell
 * count alone makes the mark only where the tab's processes can't be listed),
 * agy's `task_count` (agyTaskCount; its `working` state replaces the quiet
 * wait). A tab that doesn't signal is judged as described above.
 *
 * It also ends claude's unfinished stops (WorkInfo.unfinished): on two scans
 * in a row nothing it left does work any more — the shells ended, only
 * servers are left, or claude itself exited — and claude has not taken the
 * work up again. Two, as claude starts again a moment after a shell ends.
 *
 * Memory only. Scans only running claude/codex/agy tabs every
 * BACKGROUND_SCAN_MS; drops a tab at once when it starts working or its work
 * state ends, and when the set of tabs changes (ended, closed, reopened).
 */

export const BACKGROUND_SCAN_MS = 5_000;
/** agy draws a spinner while it works: this long without output, it rests. */
export const AGY_QUIET_MS = 10_000;
const MAX_NAMES = 6;

export interface BackgroundMonitorDeps {
  sm: Pick<SessionManager, 'workInfo' | 'extraProcessList' | 'agyTaskCount' | 'lastBusyAt'
    | 'shellUsers' | 'onMutation' | 'onWorkState' | 'cliState'>
    & Partial<Pick<SessionManager, 'isSignalled' | 'shellsLeft' | 'finishWork'>>;
  /** Tabs that are running now (production: the store's running rows). */
  running: () => Array<Pick<SessionRow, 'id' | 'tool'>>;
  now: () => number;
  intervalMs?: number;
}

export class BackgroundMonitor {
  private readonly items = new Map<string, BackgroundItem>();
  /** Per claude/codex tab, the pids the last scan saw. */
  private readonly seen = new Map<string, Set<number>>();
  /** Per claude/codex tab, the stop (WorkInfo.since) after which the CLI was
   *  seen gone back to cmd. Remembered, as it may be started again by hand. */
  private readonly goneAfter = new Map<string, number>();
  /** Per claude tab, the unfinished stop the last scan found over. */
  private readonly overAt = new Map<string, number>();
  private readonly listeners = new Set<(id: string, item: BackgroundItem | null) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private offMutation: (() => void) | null = null;
  private offWork: (() => void) | null = null;

  constructor(private readonly deps: BackgroundMonitorDeps) {}

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.scan(), this.deps.intervalMs ?? BACKGROUND_SCAN_MS);
    this.timer.unref?.();
    this.offMutation = this.deps.sm.onMutation(() => this.prune());
    // The spinner takes over the moment the CLI works again; the next scan
    // would be up to BACKGROUND_SCAN_MS late.
    this.offWork = this.deps.sm.onWorkState((id, info) => {
      if (info !== null && info.state !== 'working') return;
      this.seen.delete(id);
      this.goneAfter.delete(id);
      this.overAt.delete(id);
      this.put(id, null);
    });
  }

  stop(): void {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    this.offMutation?.();
    this.offMutation = null;
    this.offWork?.();
    this.offWork = null;
  }

  /** The tab has the mark now (IdleSuspendMonitor leaves it alone). */
  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Every tab with the mark, for a client that just connected. */
  snapshot(): BackgroundItem[] {
    return [...this.items.values()].map((i) => ({ ...i, names: [...i.names] }));
  }

  /** A tab got the mark, its details changed, or it lost it (null). */
  onChange(cb: (id: string, item: BackgroundItem | null) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** One scan. Exceptions are isolated: a bad tab or tick never stops it. */
  scan(): void {
    try {
      const now = this.deps.now();
      const live = new Set<string>();
      for (const r of this.deps.running()) {
        live.add(r.id);
        let item: BackgroundItem | null;
        try {
          // agy is not in the daemon's Tool type; its rows carry it anyway.
          if ((r.tool as string) === 'agy') item = this.agy(r.id, now);
          else if (r.tool === 'claude' || r.tool === 'codex') {
            this.settleUnfinished(r.id);
            item = this.cli(r.id, r.tool);
          }
          else continue;
        } catch (err) {
          console.error(`[BackgroundMonitor] sid=${r.id} skipped:`, err);
          continue;
        }
        this.put(r.id, item);
      }
      this.dropAllBut(live);
    } catch (err) {
      console.error('[BackgroundMonitor] scan failed:', err);
    }
  }

  /** The set of tabs changed: drop the ones no longer running now. */
  prune(): void {
    try {
      this.dropAllBut(new Set(this.deps.running().map((r) => r.id)));
    } catch (err) {
      console.error('[BackgroundMonitor] prune failed:', err);
    }
  }

  private settleUnfinished(id: string): void {
    const w = this.deps.sm.workInfo(id);
    if (!w?.unfinished) { this.overAt.delete(id); return; }
    const gone = this.deps.sm.cliState(id) === 'gone';
    // Agents run inside claude: only it, starting again, tells their end.
    if (!gone && (w.agents ?? 0) > 0) { this.overAt.delete(id); return; }
    const left = this.deps.sm.shellsLeft?.(id, w.background ?? 0) ?? null;
    if (!gone && left === 'running') { this.overAt.delete(id); return; }
    if (this.overAt.get(id) !== w.since) { this.overAt.set(id, w.since); return; }
    this.overAt.delete(id);
    this.deps.sm.finishWork?.(id, w.since, left !== 'ended');
  }

  private cli(id: string, tool: string): BackgroundItem | null {
    const w = this.deps.sm.workInfo(id);
    if (!w || w.state === 'working') { this.seen.delete(id); this.goneAfter.delete(id); return null; }
    // The CLI exited back to cmd (cmd's title and bracketed paste off; the
    // title alone may be a child's): what it reported at its stop ended with
    // it. Processes it left behind still count.
    if (this.deps.sm.cliState(id) === 'gone') this.goneAfter.set(id, w.since);
    const reported = this.goneAfter.get(id) !== w.since;
    const listed = this.deps.sm.extraProcessList(id);
    const list = listed ?? [];
    const before = this.seen.get(id);
    this.seen.set(id, new Set(list.map((p) => p.pid)));
    const stable = before ? list.filter((p) => before.has(p.pid)) : [];
    // done, or idle after a reply too short to count (workState keeps them).
    const agents = reported ? w.agents ?? 0 : 0;
    // claude's own list of shells at the stop stands in for the processes
    // where they can't be listed (the tab has no Job Object).
    const claudeShells = listed === null && reported && w.state === 'done' && tool === 'claude'
      && this.deps.sm.isSignalled?.(id) === true ? w.background ?? 0 : 0;
    if (stable.length === 0 && agents === 0 && claudeShells === 0) return null;
    // The shell count from the stop is only a detail of a process still seen:
    // the shells may have ended since, and agents alone don't make it true.
    const shells = claudeShells > 0 ? claudeShells
      : reported && stable.length > 0 && w.state === 'done' ? w.background ?? 0 : 0;
    return {
      id, names: unique(stable.map((p) => p.name)),
      ...(agents > 0 ? { agents } : {}), ...(shells > 0 ? { shells } : {}),
    };
  }

  private agy(id: string, now: number): BackgroundItem | null {
    const tasks = this.deps.sm.agyTaskCount(id);
    if (tasks <= 0) return null;
    if (this.deps.sm.isSignalled?.(id) === true) {
      // agy says itself whether it works: no waiting for its animation to stop.
      if (this.deps.sm.workInfo(id)?.state === 'working') return null;
    } else {
      const busy = this.deps.sm.lastBusyAt(id);
      if (busy !== null && now - busy < AGY_QUIET_MS) return null;
    }
    const users = this.deps.sm.shellUsers(id);
    const others = users === null ? null : users.filter((n) => n.toLowerCase() !== 'agy.exe');
    // The footer can be stale (a redraw missed); a tab with nothing running
    // besides agy has no task running, whatever it last said.
    if (others !== null && others.length === 0) return null;
    return { id, names: unique(others ?? []), tasks };
  }

  private dropAllBut(live: ReadonlySet<string>): void {
    for (const id of [...this.items.keys()]) if (!live.has(id)) this.put(id, null);
    for (const id of [...this.seen.keys()]) if (!live.has(id)) this.seen.delete(id);
    for (const id of [...this.goneAfter.keys()]) if (!live.has(id)) this.goneAfter.delete(id);
    for (const id of [...this.overAt.keys()]) if (!live.has(id)) this.overAt.delete(id);
  }

  private put(id: string, item: BackgroundItem | null): void {
    const prev = this.items.get(id) ?? null;
    if (item === null) {
      if (prev === null) return;
      this.items.delete(id);
    } else {
      if (prev !== null && same(prev, item)) return;
      this.items.set(id, item);
    }
    for (const cb of this.listeners) {
      try { cb(id, item ? { ...item, names: [...item.names] } : null); }
      catch (err) { console.error('[BackgroundMonitor] listener threw:', err); }
    }
  }
}

function unique(names: readonly string[]): string[] {
  return [...new Set(names)].sort((a, b) => a.localeCompare(b)).slice(0, MAX_NAMES);
}

function same(a: BackgroundItem, b: BackgroundItem): boolean {
  return a.agents === b.agents && a.shells === b.shells && a.tasks === b.tasks
    && a.names.length === b.names.length && a.names.every((n, i) => n === b.names[i]);
}
