import type { ScreenMsg } from '../../shared/remote.js';
import type { SessionEvent, SessionRow } from '../types/session.js';
import type { ScreenStep } from '../session/lastScreen.js';
import { outputOf, replayTail } from '../session/replayTail.js';
export type { ScreenMsg } from '../../shared/remote.js';

/**
 * The remote web's live view of one tab (GET /api/tabs/:id/screen). View
 * only: it sends the tab's size and output, never what the PC user typed
 * (`input` events), and it neither writes to nor resizes the tab.
 *
 * Not the desktop gateway (ws/gateway.ts createClientConnection): that one
 * forwards input events, takes writes and resizes, and plays schedule notices.
 */

/** The SessionManager parts the view needs (faked in tests). */
export interface ScreenWatcherDeps {
  /** sm.get */
  getSession(id: string): Pick<SessionRow, 'status'> | null;
  subscribe(id: string, listener: (e: SessionEvent) => void): () => void;
  /** sm.readTail: the last events of the log, at most `maxBytes` read from its
   *  end; `complete` = the window reached the start. null = no such tab. */
  readTail(id: string, maxBytes: number): { events: SessionEvent[]; complete: boolean } | null;
  lastScreen(id: string): ScreenStep[] | null;
  onMutation(cb: () => void): () => void;
}

/** Sends ScreenMsg objects until the returned function is called; calls
 *  `end` after sending `ended`. null = no such tab (or one that ended for good). */
export type WatchScreen = (id: string, send: (m: ScreenMsg) => void, end: () => void) => (() => void) | null;

/** Past output replayed for a running tab (see replayTail). */
export const SCREEN_SOFT_CHARS = 512 * 1024;
export const SCREEN_HARD_CHARS = 2 * 1024 * 1024;
/** Bytes read from the end of the log, at first and at most. The phone opens
 *  a tab far more often than the desktop does (every reconnect), and the read
 *  is synchronous on the daemon's thread: never the whole log. */
export const SCREEN_READ_BYTES = 4 * 1024 * 1024;
export const SCREEN_MAX_READ_BYTES = 16 * 1024 * 1024;
/** Consecutive past output is joined into messages of at most this size. */
const REPLAY_BATCH_CHARS = 256 * 1024;

const isSize = (ev: SessionEvent): boolean => ev.kind === 'spawn' || ev.kind === 'resize';

/** The past to replay (see replayTail) from the end of the log. A TUI shown at
 *  the wrong width comes out garbled, so the window widens until the size the
 *  kept output was written at is in it (as lastScreen.ts does). */
function pastEvents(deps: ScreenWatcherDeps, id: string, readBytes: number, maxBytes: number): SessionEvent[] {
  for (let bytes = Math.min(readBytes, maxBytes); ; bytes = Math.min(bytes * 2, maxBytes)) {
    const got = deps.readTail(id, bytes);
    if (!got) return [];
    const events = replayTail(got.events, SCREEN_SOFT_CHARS, SCREEN_HARD_CHARS);
    const firstOut = events.findIndex((e) => outputOf(e) !== null);
    const firstSize = events.findIndex(isSize);
    const sized = firstOut === -1 || (firstSize !== -1 && firstSize < firstOut);
    if (sized || got.complete || bytes >= maxBytes) return events;
  }
}

function sizeMsg(cols: unknown, rows: unknown): ScreenMsg | null {
  return Number.isInteger(cols) && Number.isInteger(rows) && (cols as number) > 0 && (rows as number) > 0
    ? { t: 'size', cols: cols as number, rows: rows as number }
    : null;
}

/** What one event shows on the phone: output and size only. */
function messageOf(ev: SessionEvent): ScreenMsg | null {
  if (ev.kind === 'output') {
    const d = outputOf(ev);
    return d ? { t: 'data', d } : null;
  }
  if (ev.kind === 'spawn' || ev.kind === 'resize') return sizeMsg(ev.payload['cols'], ev.payload['rows']);
  return null; // input (what the PC user typed) never leaves; exit is handled by the caller
}

export function makeScreenWatcher(
  deps: ScreenWatcherDeps,
  tail: { readBytes: number; maxBytes: number } = { readBytes: SCREEN_READ_BYTES, maxBytes: SCREEN_MAX_READ_BYTES },
): WatchScreen {
  return (id, send, end) => {
    const row = deps.getSession(id);
    if (!row || (row.status !== 'running' && row.status !== 'orphaned')) return null;
    const status = row.status;

    const offs: (() => void)[] = [];
    let stopped = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      for (const off of offs.splice(0)) {
        try { off(); } catch { /* already gone */ }
      }
    };
    const emit = (m: ScreenMsg): void => { if (!stopped) send(m); };
    const finish = (): void => {
      if (stopped) return;
      send({ t: 'ended' });
      stop();
      end();
    };

    // A running tab that stops running (standby, closed, replaced) and a
    // standby/closed tab that changes (reopened under a new id) both end the
    // view: the phone fetches the list again and opens what is there now.
    offs.push(deps.onMutation(() => {
      if (stopped) return;
      let now: Pick<SessionRow, 'status'> | null;
      try { now = deps.getSession(id); } catch { return; /* cannot tell; keep the view */ }
      if (!now || now.status !== status) finish();
    }));

    if (status === 'orphaned') {
      let steps: ScreenStep[] = [];
      try { steps = deps.lastScreen(id) ?? []; } catch (err) {
        console.error(`[remote] could not read a closed tab's last screen: ${(err as Error).message}`);
      }
      for (const s of steps) {
        const m = 'cols' in s ? sizeMsg(s.cols, s.rows) : s.data ? { t: 'data' as const, d: s.data } : null;
        if (m) emit(m);
      }
      emit({ t: 'ready' });
      return stop;
    }

    // Running: subscribe first and hold live events, replay the end of the
    // log, then pass on the held events the replay did not cover. The log is
    // written synchronously, so its file already holds every event emitted.
    let held: SessionEvent[] | null = [];
    const live = (ev: SessionEvent): void => {
      if (stopped) return;
      if (held) { held.push(ev); return; }
      if (ev.kind === 'exit') { finish(); return; }
      const m = messageOf(ev);
      if (m) send(m);
    };
    offs.push(deps.subscribe(id, live));

    let lastSeq = 0;
    let batch = '';
    const flush = (): void => {
      if (batch) emit({ t: 'data', d: batch });
      batch = '';
    };
    try {
      for (const ev of pastEvents(deps, id, tail.readBytes, tail.maxBytes)) {
        if (ev.seq > lastSeq) lastSeq = ev.seq;
        const m = messageOf(ev);
        if (!m) continue;
        if (m.t === 'data') {
          if (batch && batch.length + m.d.length > REPLAY_BATCH_CHARS) flush();
          batch += m.d;
        } else {
          flush();
          emit(m);
        }
      }
    } catch (err) {
      // The tab keeps running, so it still gets its live output.
      console.error(`[remote] could not replay a tab's log; showing live output only: ${(err as Error).message}`);
    }
    flush();

    const pending = held;
    held = null;
    for (const ev of pending) if (ev.seq > lastSeq) live(ev);
    emit({ t: 'ready' });
    return stop;
  };
}
