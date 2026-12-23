import { HttpClient, HttpError } from '../api/httpClient';
import type { TabInfo } from '../api/types';
import { hasCliConversation, trackedConversationId } from '../tabInfoText';

/** A tab's info older than this is asked for again when the mouse rests on it. */
export const TAB_INFO_TTL_MS = 10_000;
/** The mouse must rest on a tab this long before its info is asked for
 *  (sweeping across the tab bar asks for nothing). */
export const HOVER_DELAY_MS = 150;
/** Tabs whose info is kept (the oldest go first). */
const KEEP_MAX = 200;

/** What a tab's hover needs of its row. `cliSessionId` is the id the app
 *  tracks for the tab now: info that names another conversation (after a
 *  /clear) is stale however recent it is. Absent: not compared. */
export interface TabInfoTarget {
  id: string;
  tool: string;
  cliSessionId?: string | null | undefined;
}

/**
 * 탭 정보 (정보 보기 window and the tab tooltips): which tab the window shows,
 * and the latest info received per tab. The daemon reads the CLI's own files
 * for it only when asked, so a tooltip asks when the mouse rests on a tab
 * (hover, after HOVER_DELAY_MS, cancelled by leave) and a short cache keeps
 * moving over tabs from asking again.
 * The tab menus only open the window; TabInfoModal (mounted once in
 * MainScreen) shows it.
 */
export class TabInfoStore {
  /** The tab the 정보 보기 window shows; null = closed. */
  sid = $state<string | null>(null);
  private infos = $state<Record<string, TabInfo>>({});
  private readonly receivedAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<TabInfo>>();
  private hoverTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client = new HttpClient(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  open(sid: string): void { this.sid = sid; }
  close(): void { this.sid = null; }

  /** The latest info received for a tab (a tooltip reads it), or null. With
   *  `cliSessionId` (the id the tab's row has now): null when the held info
   *  is about another conversation. */
  peek(sid: string, cliSessionId?: string | null): TabInfo | null {
    const info = this.infos[sid];
    if (!info) return null;
    if (cliSessionId !== undefined && !this.isCurrent(info, cliSessionId)) return null;
    return info;
  }

  /** The mouse entered a tab: once it has rested for HOVER_DELAY_MS, fetch
   *  its info unless recent info for the same conversation is held. Tabs
   *  with no CLI conversation (terminals) are never asked about. A failure
   *  leaves the tooltip as it was. */
  hover(tab: TabInfoTarget): void {
    if (!hasCliConversation(tab.tool)) return;
    this.leave();
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      if (this.isFresh(tab)) return;
      this.load(tab.id).catch(() => { /* the tooltip keeps what it had */ });
    }, HOVER_DELAY_MS);
  }

  /** The mouse left the tab: a fetch still waiting for the delay is dropped. */
  leave(): void {
    if (this.hoverTimer !== null) { clearTimeout(this.hoverTimer); this.hoverTimer = null; }
  }

  /** Ask for the info now (a request already under way is joined). A tab
   *  that is gone (404) rejects and its held info is dropped; any other
   *  failure rejects and keeps what is held. */
  load(sid: string): Promise<TabInfo> {
    const pending = this.inflight.get(sid);
    if (pending) return pending;
    const p = this.client.getTabInfo(sid).then(
      (info) => { this.keep(sid, info); return info; },
      (err: unknown) => {
        if (err instanceof HttpError && err.status === 404) this.drop(sid);
        throw err;
      },
    ).finally(() => { this.inflight.delete(sid); });
    this.inflight.set(sid, p);
    return p;
  }

  private isCurrent(info: TabInfo, cliSessionId: string | null | undefined): boolean {
    return (info.conversation?.id ?? null) === trackedConversationId(cliSessionId);
  }

  private isFresh(tab: TabInfoTarget): boolean {
    const at = this.receivedAt.get(tab.id);
    const info = this.infos[tab.id];
    if (at === undefined || !info || this.now() - at >= TAB_INFO_TTL_MS) return false;
    return tab.cliSessionId === undefined || this.isCurrent(info, tab.cliSessionId);
  }

  private keep(sid: string, info: TabInfo): void {
    this.infos[sid] = info;
    this.receivedAt.delete(sid);
    this.receivedAt.set(sid, this.now());
    while (this.receivedAt.size > KEEP_MAX) {
      const oldest = this.receivedAt.keys().next().value as string;
      this.drop(oldest);
    }
  }

  private drop(sid: string): void {
    this.receivedAt.delete(sid);
    delete this.infos[sid];
  }
}

export const tabInfoStore = new TabInfoStore();
