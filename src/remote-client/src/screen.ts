import { Backoff } from './backoff';
import type { ScreenMsg } from './types';

/** The parts of an xterm Terminal the feed drives. */
export interface ScreenTerm {
  resize(cols: number, rows: number): void;
  write(data: string, cb?: () => void): void;
  reset(): void;
}

/**
 * connecting: socket opening, past screen on its way
 * live:       past screen shown, live output follows
 * dropped:    socket lost, reconnecting (after 3 s, then 6, 12 … at most 60 s)
 * ended:      the tab has nothing more to show (gone)
 */
export type ScreenStatus = 'connecting' | 'live' | 'dropped' | 'ended';

export interface ScreenFeedOptions {
  url: string;
  term: ScreenTerm;
  onStatus(status: ScreenStatus): void;
  /** The server said the tab ended, went to standby or was replaced. */
  onEnded(): void;
  /** Output was parsed into the terminal buffer (re-render the 글 view). */
  onWritten(): void;
  /** The terminal took the PC tab's size (fit the 원본 view again). */
  onResized?(): void;
  makeSocket?: (url: string) => WebSocket;
  /** First wait before a retry (default 3 s); it doubles up to 60 s. */
  retryMs?: number;
}

/** Same cap as the desktop client: xterm misbehaves on multi-MB single writes. */
const MAX_WRITE_CHARS = 64_000;
const MAX_DIMENSION = 2_000;

export function splitForWrite(data: string, max = MAX_WRITE_CHARS): string[] {
  if (data.length <= max) return [data];
  const parts: string[] = [];
  let i = 0;
  while (i < data.length) {
    let end = Math.min(i + max, data.length);
    if (end < data.length) {
      const c = data.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff && end - 1 > i) end -= 1;
    }
    parts.push(data.slice(i, end));
    i = end;
  }
  return parts;
}

function parse(raw: unknown): ScreenMsg | null {
  if (typeof raw !== 'string') return null;
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const msg = m as Record<string, unknown>;
  switch (msg.t) {
    case 'size': {
      const { cols, rows } = msg;
      const ok = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) <= MAX_DIMENSION;
      return ok(cols) && ok(rows) ? { t: 'size', cols, rows } : null;
    }
    case 'data':
      return typeof msg.d === 'string' ? { t: 'data', d: msg.d } : null;
    case 'ready':
      return { t: 'ready' };
    case 'ended':
      return { t: 'ended' };
    default:
      return null;
  }
}

/**
 * One tab's screen socket. Read-only: it never sends anything — no input, no
 * resize. The server sends the size and the past screen on every connect, so
 * a reconnect resets the terminal before drawing it again.
 */
export class ScreenFeed {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** The current socket delivered a whole screen (ready). */
  private gotReady = false;
  /** Reset the terminal before the next size/data (a reconnect's replay). */
  private resetPending = false;
  /** Lost the socket and not shown a whole screen since: retries keep saying
   *  "dropped" instead of flickering to "connecting" on every retry. */
  private down = false;
  private readonly makeSocket: (url: string) => WebSocket;
  private readonly backoff: Backoff;

  constructor(private readonly opts: ScreenFeedOptions) {
    this.makeSocket = opts.makeSocket ?? ((url) => new WebSocket(url));
    this.backoff = new Backoff(opts.retryMs);
  }

  start(): void {
    this.connect(false);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  /** Reconnect now if we are waiting after a drop (page visible again, network back). The wait does not start over: only real data does that. */
  poke(): void {
    if (this.stopped || this.ws || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.connect(true);
  }

  private connect(reset: boolean): void {
    if (this.stopped) return;
    this.gotReady = false;
    this.resetPending = reset;
    if (!this.down) this.opts.onStatus('connecting');
    const ws = this.makeSocket(this.opts.url);
    this.ws = ws;
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const msg = parse(ev.data);
      if (msg) this.handle(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      this.down = true;
      this.opts.onStatus('dropped');
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect(true);
      }, this.backoff.next());
    };
    ws.onerror = () => { /* close follows */ };
  }

  private handle(msg: ScreenMsg): void {
    const { term } = this.opts;
    if ((msg.t === 'size' || msg.t === 'data') && this.resetPending) {
      this.resetPending = false;
      term.reset();
    }
    switch (msg.t) {
      case 'size':
        term.resize(msg.cols, msg.rows);
        this.opts.onResized?.();
        return;
      case 'data': {
        const parts = splitForWrite(msg.d);
        parts.forEach((p, i) => {
          if (i === parts.length - 1) term.write(p, () => this.opts.onWritten());
          else term.write(p);
        });
        return;
      }
      case 'ready':
        this.gotReady = true;
        this.down = false;
        this.backoff.reset();
        this.opts.onStatus('live');
        return;
      case 'ended': {
        const again = this.gotReady;
        const ws = this.ws;
        this.ws = null;
        ws?.close();
        this.opts.onEnded();
        // Once: the server then sends the last screen of a standby/closed tab
        // (or the live screen of a reopened one). A connection that ends
        // without ever being ready means there is nothing to show.
        if (again) this.connect(true);
        else this.opts.onStatus('ended');
        return;
      }
    }
  }
}
