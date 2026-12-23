import type { ClientWsMsg, ServerWsMsg } from './types';
import { openDaemonStream, type StreamHandle } from './transport';

export type EventHandler = (msg: ServerWsMsg) => void;
type Unsubscribe = () => void;

/** The client end of the terminal stream (IPC, transport.ts). The stream
 *  lives as long as the page, so there is nothing to reconnect. */
export class WsClient {
  private stream: StreamHandle | null = null;
  private open = false;
  private outbox: ClientWsMsg[] = [];
  private subs = new Map<string, Set<EventHandler>>();
  private errorHandlers = new Set<EventHandler>();
  /** Handlers for server messages without a `sid` field (e.g. sessions-changed
   *  cross-client sync sentinel). Distinct from per-sid subs because there's
   *  no session to key on. */
  private globalHandlers = new Set<EventHandler>();

  connect(): void {
    if (this.stream) return;
    this.stream = openDaemonStream({
      onOpen: () => { this.open = true; this.flush(); },
      onMessage: (raw) => this.dispatch(raw),
    });
  }

  disconnect(): void {
    this.stream?.close();
    this.stream = null;
    this.open = false;
  }

  send(msg: ClientWsMsg): void {
    if (this.stream && this.open) {
      this.stream.send(JSON.stringify(msg));
    } else {
      this.outbox.push(msg);
    }
  }

  subscribe(sid: string, handler: EventHandler): Unsubscribe {
    let set = this.subs.get(sid);
    if (!set) { set = new Set(); this.subs.set(sid, set); }
    set.add(handler);
    return () => this.subs.get(sid)?.delete(handler);
  }

  onError(handler: EventHandler): Unsubscribe {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  /** Subscribe to server messages that have no `sid` (e.g. sessions-changed). */
  onGlobal(handler: EventHandler): Unsubscribe {
    this.globalHandlers.add(handler);
    return () => this.globalHandlers.delete(handler);
  }

  private flush(): void {
    while (this.outbox.length > 0) {
      const m = this.outbox.shift()!;
      this.stream?.send(JSON.stringify(m));
    }
  }

  private dispatch(raw: string): void {
    let msg: ServerWsMsg;
    try { msg = JSON.parse(raw) as ServerWsMsg; }
    catch { return; }
    if (msg.t === 'error') {
      this.deliver(this.errorHandlers, msg);
      return;
    }
    // sid-less messages (sessions-changed) go to global handlers. The
    // per-sid `subs` Map can't key them since they describe a daemon-wide
    // state change, not a single session.
    if (!('sid' in msg) || msg.sid === undefined) {
      this.deliver(this.globalHandlers, msg);
      return;
    }
    const subs = this.subs.get(msg.sid);
    if (subs) this.deliver(subs, msg);
  }

  /** Each handler on its own: one that throws must not keep the message from
   *  the rest (a broken tab from the others). */
  private deliver(handlers: Iterable<EventHandler>, msg: ServerWsMsg): void {
    for (const h of handlers) {
      try { h(msg); }
      catch (err) { console.error(`[stream] a handler failed on '${msg.t}'`, err); }
    }
  }
}
