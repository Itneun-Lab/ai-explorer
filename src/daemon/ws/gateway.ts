import type { ClientWsMsg, ServerWsMsg } from '../../shared/api.js';
import type { SessionManager } from '../session/SessionManager.js';
import type { SessionEvent } from '../types/session.js';
import { replayTail } from '../session/replayTail.js';
import { replayOutput } from '../session/staleQueries.js';
import type { DataPathStatus } from '../lifecycle/DataPathMonitor.js';
import type { Notice, ScheduleService } from '../schedule/ScheduleService.js';
import type { BackgroundMonitor } from '../session/BackgroundMonitor.js';
import type { IdleSuspendMonitor } from '../session/IdleSuspendMonitor.js';
import type { ContextMonitor } from '../session/contextMonitor.js';

/** Data-folder reachability feed (lifecycle/DataPathMonitor). */
export interface StorageStatusSource {
  status(): DataPathStatus;
  onChange(fn: (s: DataPathStatus) => void): () => void;
  /** Probe now (after the data folder setting changed). */
  check?(): Promise<void>;
}

export interface GatewayDeps {
  sm: SessionManager;
  storage?: StorageStatusSource;
  /** Tab schedules (schedule/ScheduleService.ts). Tests can omit. */
  schedules?: Pick<ScheduleService, 'clientConnected' | 'onEvent'>;
  /** Tabs running something in the background (session/BackgroundMonitor.ts). */
  background?: Pick<BackgroundMonitor, 'snapshot' | 'onChange'>;
  /** Context size of claude/codex tabs (session/contextMonitor.ts). Tests can omit. */
  context?: Pick<ContextMonitor, 'snapshot' | 'onChange'>;
  /** 세션 닫는 방식 확인 후: the tabs offered for closing
   *  (session/IdleSuspendMonitor.ts). Tests can omit. */
  standbyOffers?: Pick<IdleSuspendMonitor, 'offers' | 'onOffers'>;
}

/**
 * Terminal stream gateway — transport-agnostic.
 *
 * The app's single client (the Electron renderer) talks to this over Electron
 * IPC (see electron/main/daemonBridge.ts), as raw JSON strings.
 */

/** How a connection pushes a server message (already JSON-encoded). */
export interface ClientTransport {
  send(raw: string): void;
}

export interface ClientConnection {
  /** Feed one raw client message (JSON string). */
  handleMessage(raw: string): void;
  /** Tear down every subscription. Idempotent. */
  dispose(): void;
}

export function createClientConnection(
  deps: GatewayDeps,
  transport: ClientTransport,
): ClientConnection {
  /** Active per-session subscriptions; we unsubscribe on detach / dispose. */
  const subs = new Map<string, () => void>();
  let disposed = false;

  const send = (payload: ServerWsMsg): void => {
    if (disposed) return;
    try { transport.send(JSON.stringify(payload)); } catch { /* receiver gone */ }
  };

  const attach = (sid: string, fromSeq: number): void => {
    // Already attached? Detach first.
    const prev = subs.get(sid);
    if (prev) prev();

    // Subscribe-first to close the backfill/live race. Without this, any
    // PTY event emitted between the end of the readEvents loop and the
    // subscribe() call below would be dropped (it's already past the log
    // we read, and we had no listener to catch it). The holding buffer
    // captures those race-window events; we drain them after the log
    // backfill, skipping anything we already covered, then flip the
    // listener to direct-send mode for genuinely live output.
    let liveBuffer: SessionEvent[] | null = [];
    const listener = (ev: SessionEvent): void => {
      if (liveBuffer) liveBuffer.push(ev);
      else send({ t: 'event', sid, ...ev });
    };
    const off = deps.sm.subscribe(sid, listener);
    subs.set(sid, off);

    // Backfill. Long-running sessions produce thousands of small output
    // events (every PTY read becomes its own event). Sending one message per
    // event costs a JSON.stringify + transport trip each — the slowest part
    // of attach for big sessions. Coalesce consecutive output events into
    // ~256KB batches so the client sees fewer, larger writes. Non-output
    // events (spawn, resize, input, exit) flush the buffer first so their
    // ordering relative to output is preserved.
    const COALESCE_BYTES = 256 * 1024;
    let buf: { data: string; lastSeq: number; ts: number } | null = null;
    let lastBackfillSeq = 0;
    const flushBuf = (): void => {
      if (!buf) return;
      send({
        t: 'event', sid,
        seq: buf.lastSeq, ts: buf.ts, kind: 'output',
        payload: { data: buf.data },
      });
      buf = null;
    };
    // A fresh attach (tab mount, renderer reload) replays only the end of
    // the log — see replayTail.ts. A resume (fromSeq > 1, after a dropped
    // connection) still sends everything it missed.
    try {
      const history = fromSeq <= 1
        ? replayTail(deps.sm.readEvents(sid, fromSeq))
        : deps.sm.readEvents(sid, fromSeq);
      // Questions the CLI asked long ago are left out, or xterm would answer
      // them now (staleQueries.ts).
      const now = Date.now();
      for (const ev of history) {
        if (ev.seq > lastBackfillSeq) lastBackfillSeq = ev.seq;
        if (ev.kind === 'output') {
          const d = typeof ev.payload['data'] === 'string'
            ? replayOutput(ev.payload['data'] as string, ev.ts, now)
            : '';
          if (buf && buf.data.length + d.length <= COALESCE_BYTES) {
            buf.data += d;
            buf.lastSeq = ev.seq;
            buf.ts = ev.ts;
          } else {
            flushBuf();
            buf = { data: d, lastSeq: ev.seq, ts: ev.ts };
          }
        } else {
          flushBuf();
          send({ t: 'event', sid, ...ev });
        }
      }
    } catch (err) {
      // The log can't be read (data drive gone, file locked). The tab keeps
      // running, so it still gets its live output: stopping here would leave
      // the holding buffer below undrained and the tab frozen.
      console.error(`[ai-explorer] could not replay a tab's log; showing live output only: ${(err as Error).message}`);
    }
    flushBuf();

    // Drain anything that landed in the holding buffer during backfill,
    // skipping events that were also in the persisted log we just read.
    // Then close the buffer — future emits flow straight to the client.
    const buffered = liveBuffer;
    liveBuffer = null;
    for (const ev of buffered) {
      if (ev.seq > lastBackfillSeq) send({ t: 'event', sid, ...ev });
    }

    // Replay boundary. Lets the client batch all backfill output and flush
    // it in one synchronous burst, then snap to the bottom.
    send({ t: 'replay-end', sid });
  };

  const detach = (sid: string): void => {
    const off = subs.get(sid);
    if (off) { off(); subs.delete(sid); }
  };

  // Session-set changes (create, kill, rename, movePane, restore, exit,
  // idle-suspend) — many originate in the daemon itself, so the client is
  // told to re-fetch listSessions(). Payload-less: refreshes coalesce.
  const offMutation = deps.sm.onMutation(() => send({ t: 'sessions-changed' }));

  // Data-folder state: the current value on connect (so a reconnecting client
  // also clears a stale banner), then every change.
  const sendStorage = (s: DataPathStatus): void => send({ t: 'storage', ...s });
  if (deps.storage) sendStorage(deps.storage.status());
  const offStorage = deps.storage?.onChange(sendStorage) ?? (() => {});

  // Work state of claude/codex tabs (작업 중 / 완료 / 확인 필요): every tab on
  // connect (full: replaces what a reconnecting client had), then each change.
  // `id`, not `sid`: the client routes sid-carrying messages to one terminal.
  send({ t: 'work-state', full: true, items: deps.sm.workStates() });
  const offWork = deps.sm.onWorkState((id, info) => {
    send({ t: 'work-state', items: [info ? { id, ...info } : { id, gone: true }] });
  });

  // "출력 없이 백그라운드에서 실행 중" (session/BackgroundMonitor.ts): every
  // tab with the mark on connect (full), then each change.
  if (deps.background) send({ t: 'background', full: true, items: deps.background.snapshot() });
  const offBackground = deps.background?.onChange((id, item) => {
    send({ t: 'background', items: [item ?? { id, gone: true }] });
  }) ?? (() => {});

  // Context size of claude/codex tabs: every tab with a value on connect
  // (full), then each change (used: null = no value any more).
  if (deps.context) send({ t: 'context', full: true, items: deps.context.snapshot() });
  const offContext = deps.context?.onChange((item) => send({ t: 'context', items: [item] })) ?? (() => {});

  // 세션 닫는 방식 확인 후: the tabs offered for closing, the whole list on
  // connect and on every change (a short list; no sid: not one terminal's).
  if (deps.standbyOffers) send({ t: 'standby-offers', items: deps.standbyOffers.offers() });
  const offOffers = deps.standbyOffers?.onOffers((items) => send({ t: 'standby-offers', items })) ?? (() => {});

  // Tab schedules: the notices kept while no client was connected, then
  // every change and notice. A tab a schedule reopened got a new id; the
  // client keeps it in the old one's place (session-replaced arrives before
  // the sessions-changed of the same reopen). Reopens the client asked for
  // itself are not sent: it already knows the new id from the response.
  const sendNotice = (n: Notice): void => send({
    t: 'schedule-notice', kind: n.kind, name: n.name, label: n.label, ...(n.reason !== undefined ? { reason: n.reason } : {}),
  });
  if (deps.schedules) for (const n of deps.schedules.clientConnected()) sendNotice(n);
  const offSchedules = deps.schedules?.onEvent((e) => {
    if (e.t === 'changed') send({ t: 'schedules-changed' });
    else sendNotice(e);
  }) ?? (() => {});
  const offReplaced = deps.sm.onReplaced((oldId, newId, origin) => {
    if (origin === 'schedule') send({ t: 'session-replaced', oldId, newId });
  });

  return {
    handleMessage(raw: string): void {
      if (disposed) return;
      let msg: ClientWsMsg;
      try { msg = JSON.parse(raw) as ClientWsMsg; }
      catch { send({ t: 'error', code: 'bad_message', message: 'invalid JSON' }); return; }

      switch (msg.t) {
        case 'attach': attach(msg.sid, msg.fromSeq ?? 1); return;
        case 'detach': detach(msg.sid); return;
        case 'write':  deps.sm.write(msg.sid, msg.data); return;
        case 'resize': deps.sm.resize(msg.sid, msg.cols, msg.rows); return;
        default:
          send({ t: 'error', code: 'unknown_message', message: 'unsupported message' });
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const off of subs.values()) off();
      subs.clear();
      offMutation();
      offStorage();
      offWork();
      offBackground();
      offContext();
      offOffers();
      offSchedules();
      offReplaced();
    },
  };
}

