import type { AgyTaskTracker } from './agyTasks.js';
import type { LiveTab, TabRegistry } from './liveTab.js';
import type { OutputActivity } from './outputActivity.js';
import type { SignalHub } from './signalHub.js';
import type { TabEvents } from './tabEvents.js';
import type { WorkStateTracker } from './workState.js';

/** How a tab ends. What each way does differently is in `end`. */
export type TabEnd =
  /** Its PTY is gone — kill, suspend, standby, or it exited by itself. The
   *  tab's last event goes to its listeners and its log, which is then closed. */
  | { kind: 'exit'; code: number; ts: number }
  /** Its start failed after the log was opened: the tab was never registered
   *  and nothing was written but the spawn event. */
  | { kind: 'start-failed' }
  /** The app quits: the rows are marked by the caller, so nothing is written
   *  or announced (see `endAll`). */
  | { kind: 'quit' };

/** What TabTeardown needs of the SessionManager. */
export interface TabTeardownHost {
  registry: TabRegistry;
  events: Pick<TabEvents, 'record' | 'emit' | 'closeLog' | 'dropListeners' | 'forgetHealth' | 'clear'>;
  work: Pick<WorkStateTracker, 'forget' | 'clear'>;
  activity: Pick<OutputActivity, 'forget' | 'clear'>;
  agyTasks: Pick<AgyTaskTracker, 'forget'>;
  signalHub: Pick<SignalHub, 'forget'> | undefined;
}

const QUIT: TabEnd = { kind: 'quit' };

function closeQuietly(log: { close(): void } | null): void {
  try { log?.close(); } catch { /* best effort */ }
}

/**
 * The one place that knows everything a tab leaves behind: its LiveTab, its
 * place in the registry, its listeners and log warning, and what the shared
 * trackers (work state, output activity, agy tasks, signal marks) hold under
 * its id. Writing the rows (closed, orphaned, standby) and announcing the
 * change stay with the callers: they differ by path and by when.
 */
export class TabTeardown {
  constructor(private readonly host: TabTeardownHost) {}

  /** Ends one tab. The order is part of what listeners see: the exit event
   *  first, the tab no longer live and the work state gone (its listeners
   *  hear it, and still read the tab's own readings), and only then the rest. */
  end(tab: LiveTab, how: TabEnd): void {
    const { registry, events, work, activity, agyTasks, signalHub } = this.host;
    const sid = tab.id;
    const log = tab.log;
    if (how.kind === 'exit') {
      if (log) events.emit(sid, events.record(sid, log, { ts: how.ts, kind: 'exit', payload: { code: how.code } }));
      events.closeLog(log);
    } else if (how.kind === 'quit') {
      closeQuietly(log);
    }
    tab.log = null;
    // Quit says it once for every tab (endAll); a failed start never saved.
    if (how.kind !== 'quit') events.forgetHealth(sid);
    registry.unmap(tab);
    events.dropListeners(sid);
    tab.interceptor?.remove(sid);
    tab.interceptor = null;
    // Quit clears these for every tab at once, and without telling the work
    // state's listeners: the store is about to close.
    if (how.kind !== 'quit') {
      activity.forget(sid);
      work.forget(sid);
    }
    agyTasks.forget(sid);
    // Kept from before: quit forgot the signal mark only of tabs that held a
    // nonce or had a delivery wait (signalHub.stop() follows it anyway).
    if (how.kind !== 'quit' || tab.nonce !== undefined || tab.hadWaits()) signalHub?.forget(sid);
    tab.cancelWaits();
    // After the rest, as it was: the failure that ended the start is what matters.
    if (how.kind === 'start-failed') closeQuietly(log);
    registry.drop(tab);
  }

  /** App quit: ends every tab and what it started, in silence. The tabs go
   *  first, so the PTYs' late data/exit callbacks (the caller ends the PTYs
   *  after this) find nothing and never write into a closed store. */
  endAll(): void {
    const { registry, activity, work, events } = this.host;
    for (const tab of registry.liveTabs()) this.end(tab, QUIT);
    registry.clear();
    activity.clear();
    work.clear();
    events.clear();
  }
}
