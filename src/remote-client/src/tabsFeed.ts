import { Backoff } from './backoff';
import type { RemoteTab } from './types';

export interface TabsFeedOptions {
  url: string;
  onTabs(tabs: RemoteTab[]): void;
  /** true on open, false once when it drops (not again on each failed retry). */
  onConnected(connected: boolean): void;
  /**
   * Before each reconnect: is this device still paired? A WebSocket refused
   * with 401 looks like any other drop, so ask /api/me. false stops the feed.
   */
  checkAuth(): Promise<boolean>;
  makeSocket?: (url: string) => WebSocket;
  /** First wait before a retry (default 3 s); it doubles up to 60 s. */
  retryMs?: number;
}

/** `/api/events`: the whole tab list on connect and on every change. Never sends. */
export class TabsFeed {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Reported state: 'down' is reported once per outage, not on every failed retry. */
  private link: 'unknown' | 'up' | 'down' = 'unknown';
  private readonly makeSocket: (url: string) => WebSocket;
  private readonly backoff: Backoff;

  constructor(private readonly opts: TabsFeedOptions) {
    this.makeSocket = opts.makeSocket ?? ((url) => new WebSocket(url));
    this.backoff = new Backoff(opts.retryMs);
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  /** Retry now instead of waiting (page visible again, network back). The wait does not start over: only real data does that. */
  poke(): void {
    if (this.stopped || this.ws || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    void this.retry();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = this.makeSocket(this.opts.url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.link = 'up';
      this.opts.onConnected(true);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      let msg: unknown;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg && typeof msg === 'object' && (msg as { t?: unknown }).t === 'tabs') {
        const tabs = (msg as { tabs?: unknown }).tabs;
        if (Array.isArray(tabs)) {
          this.backoff.reset();
          this.opts.onTabs(tabs as RemoteTab[]);
        }
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      if (this.link !== 'down') {
        this.link = 'down';
        this.opts.onConnected(false);
      }
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.retry();
      }, this.backoff.next());
    };
    ws.onerror = () => { /* close follows */ };
  }

  private async retry(): Promise<void> {
    if (this.stopped) return;
    const paired = await this.opts.checkAuth();
    if (this.stopped) return;
    if (!paired) { this.stop(); return; }
    this.connect();
  }
}
