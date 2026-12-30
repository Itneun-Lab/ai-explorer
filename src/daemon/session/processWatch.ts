import type { LiveTab } from './liveTab.js';
import type { PtyManager } from './PtyManager.js';
import { readProcessNames } from './processJob.js';
import { readServerTrees } from './serverProcs.js';
import { MIN_RUN_MS, type WorkInfo } from './workState.js';

/** Processes a CLI keeps for itself, never counted as work it left running
 *  (measured 2026-12-07: codex holds codex-code-mode-host.exe from its first
 *  turn on; consoles come and go with the PTY). */
const CLI_HELPERS: ReadonlySet<string> = new Set([
  'conhost.exe', 'openconsole.exe', 'codex.exe', 'codex-code-mode-host.exe',
]);

/** Window programs are left out: ending a tab leaves them running
 *  (processJob.ts), so they don't hold a tab back from 유휴 탭 자동 종료 either. */
function realProcessNames(pids: readonly number[]): Map<number, string> | null {
  const read = readProcessNames(pids);
  return read ? new Map(read.filter((p) => !p.gui).map((p) => [p.pid, p.name])) : null;
}

/** The parts of a tab the process watch reads and writes. */
export type WatchedTab = Pick<LiveTab, 'ptyId' | 'live' | 'baseline' | 'worked'>;

/** What ProcessWatch needs of the SessionManager. */
export interface ProcessWatchHost {
  pty: Pick<PtyManager, 'processIds' | 'shellPid'>;
  /** pid → executable name of the running ones; null where unsupported.
   *  Tests inject one. */
  processNames: ((pids: readonly number[]) => Map<number, string> | null) | undefined;
  /** Of a tab's processes, how many trees are servers (serverProcs.ts); null =
   *  can't tell. Tests inject one. */
  serverTrees?: ((pids: readonly number[]) => number | null) | undefined;
  /** The tab if its PTY runs; held: also while it is ending. */
  live(id: string): WatchedTab | undefined;
  held(id: string): WatchedTab | undefined;
}

/**
 * What a tab has running besides its CLI (a dev server, a watcher): the
 * processes of its job when it first worked in this run are the baseline, and
 * what is there now beyond it (CLI helpers left out) is what 유휴 탭 자동 종료 and the
 * background mark look at. The baseline and the "worked" mark live on the tab;
 * the work state's changes steer them (onWork).
 */
export class ProcessWatch {
  constructor(private readonly host: ProcessWatchHost) {}

  /** A tab's work state changed (null: it ended). */
  onWork(sid: string, info: WorkInfo | null): void {
    const tab = this.host.held(sid);
    if (!tab) return;
    if (info === null) {
      tab.baseline = undefined;
      tab.worked = false;
    } else if (info.state === 'working') {
      if (tab.baseline === undefined) this.takeBaseline(tab);
    } else if (info.state === 'done' || info.state === 'input' || (info.runMs ?? 0) >= MIN_RUN_MS) {
      // Idle after a run that long is work stopped with Esc: what it started
      // (a dev server) runs on, so the baseline must stay.
      if (tab.baseline !== undefined) tab.worked = true;
    } else if (!tab.worked) {
      // A blink too short to be work (codex at start-up): its snapshot may
      // predate the CLI's own helpers. The first real run takes it again.
      tab.baseline = undefined;
    }
  }

  /** The tab's processes when it first started working in this run. */
  private takeBaseline(tab: WatchedTab): void {
    const p = tab.live ? this.host.pty.processIds(tab.ptyId) : null;
    const names = p?.tracked ? this.processNames(p.pids) : null;
    tab.baseline = names;
  }

  private processNames(pids: readonly number[]): Map<number, string> | null {
    try {
      return (this.host.processNames ?? realProcessNames)(pids);
    } catch {
      return null;
    }
  }

  /** The tab has worked (a run that counted, see workState.ts) since it started. */
  everWorked(id: string): boolean {
    return this.host.held(id)?.worked ?? false;
  }

  /**
   * Processes the tab has now that it didn't have when it first worked in
   * this run (a dev server, a watcher a CLI started), CLI helpers left out.
   * [] = none. Null = can't tell: it never worked, or its processes can't be
   * listed (no Job Object) or named. 유휴 탭 자동 종료 needs [].
   */
  extraProcesses(id: string): string[] | null {
    return this.extraProcessList(id)?.map((p) => p.name) ?? null;
  }

  /** extraProcesses with pids (the background mark wants a process seen on
   *  two scans, not a tool command still exiting). */
  extraProcessList(id: string): Array<{ pid: number; name: string }> | null {
    const tab = this.host.live(id);
    const base = tab?.baseline;
    if (!base || !tab) return null;
    const p = this.host.pty.processIds(tab.ptyId);
    if (!p?.tracked) return null;
    const names = this.processNames(p.pids);
    if (!names) return null;
    const extra: Array<{ pid: number; name: string }> = [];
    for (const pid of p.pids) {
      const name = names.get(pid);
      if (name === undefined) continue; // ended meanwhile
      if (base.get(pid) === name) continue;
      if (CLI_HELPERS.has(name.toLowerCase())) continue;
      extra.push({ pid, name: name || `pid ${pid}` });
    }
    return extra;
  }

  /**
   * What became of the `shells` background shells claude reported at a stop:
   * 'running' = at least one does work; 'servers' = as many process trees
   * listen on a port as there are shells, so nothing is left that ends by
   * itself; 'ended' = the tab has no process of its own left; null = can't
   * tell. Processes that aren't shells (an MCP server started late) can only
   * hide an end, not a server.
   */
  shellsLeft(id: string, shells: number): 'running' | 'servers' | 'ended' | null {
    const list = this.extraProcessList(id);
    if (list === null) return null;
    if (list.length === 0) return 'ended';
    let servers: number | null = null;
    try { servers = (this.host.serverTrees ?? readServerTrees)(list.map((p) => p.pid)); } catch { /* can't tell */ }
    return servers !== null && servers > 0 && servers >= shells ? 'servers' : 'running';
  }

  /**
   * A tab whose CLI exited back to cmd: what else runs in it — a build the
   * user started, a server the CLI left — that restarting the tab would end.
   * [] = only the shell (and console hosts, CLI helpers, window programs,
   * which a restart leaves alone). Null = can't tell (no Job Object, or the
   * names can't be read): treat as in use.
   */
  shellUsers(id: string): string[] | null {
    const tab = this.host.live(id);
    if (!tab) return null;
    const p = this.host.pty.processIds(tab.ptyId);
    if (!p?.tracked) return null;
    const names = this.processNames(p.pids);
    if (!names) return null;
    const shell = this.host.pty.shellPid(tab.ptyId);
    const users: string[] = [];
    for (const pid of p.pids) {
      if (pid === shell) continue;
      const name = names.get(pid);
      if (name === undefined) continue; // ended meanwhile, or a window program
      if (CLI_HELPERS.has(name.toLowerCase())) continue;
      users.push(name || `pid ${pid}`);
    }
    return users;
  }
}
