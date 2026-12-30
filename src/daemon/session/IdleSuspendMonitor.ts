import type { StandbyOffer, StandbyRefusal, StandbyAcceptResult } from '../../shared/api.js';
import type { MetadataStore } from '../store/MetadataStore.js';
import type { SessionManager } from './SessionManager.js';
import type { Clock, SessionRow } from '../types/session.js';
import type { WorkInfo } from './workState.js';
export type { StandbyOffer, StandbyRefusal, StandbyAcceptResult } from '../../shared/api.js';

export interface IdleSuspendConfig {
  enabled: boolean;
  /** Minutes of no output before a hidden tab is suspended. */
  minutes: number;
}

export interface IdleSuspendMonitorDeps {
  store: MetadataStore;
  sm: Pick<SessionManager, 'suspend' | 'workInfo' | 'everWorked' | 'extraProcesses'
    | 'conversationOf' | 'lastTypedAt' | 'hasDraft' | 'cliState' | 'shellUsers'>;
  now: Clock;
  /** Read live config each tick so Settings changes apply without a restart. */
  getConfig: () => IdleSuspendConfig;
  /** Scan period in ms (production: 60_000). */
  intervalMs: number;
  /** 세로탭 그룹: tabs the client reports as on screen. A tab counts as
   *  visible if it is on this list, or (영역별 탭 only) its pane's active tab. */
  isVisible?: (id: string) => boolean;
  /** Whether the screen shows the 영역별 panes (screen style 'panes'), read
   *  each tick. Under 세로탭 그룹 the panes table still names an active tab
   *  per pane, but those are not on screen: only isVisible counts. Absent =
   *  true. */
  panesShown?: () => boolean;
  /** A tab on screen may be closed too (read each tick): 보고 있는 탭도 닫기
   *  (config.idleSuspendVisible === true — chosen in 설정 or by accepting its
   *  notice). Absent or false = tabs on screen are left alone, as before. */
  visibleStandby?: () => boolean;
  /** Tabs marked "출력 없이 백그라운드에서 실행 중" (BackgroundMonitor): never
   *  ended, whatever rule the tab otherwise follows. */
  inBackground?: (id: string) => boolean;
  /** 세션 닫는 방식 확인 후 (config.idleSuspendMode === 'confirm', read each
   *  tick): a claude/codex tab that would be closed is offered instead
   *  (offers / onOffers) and goes only when the user accepts it (accept).
   *  Absent or false = 자동, as before. The other tabs' rule is unchanged. */
  confirmFirst?: () => boolean;
}

/**
 * Periodically ends idle tabs to reclaim memory.
 *
 * claude and codex tabs a reopen would start on their own conversation by id
 * (SessionManager.conversationOf) are closed (SessionManager.suspend) by the
 * rest rule here, and reopen on that same conversation when the user comes
 * back. This holds for a tab on screen too (user
 * decision 2026-12-09) when 보고 있는 탭도 닫기 is chosen (visibleStandby): it shows its
 * last screen and the next key reopens it. Never with something typed into
 * it in the last `minutes` or a probable draft (hasDraft — also set while a
 * schedule pastes), and only when
 *  - the CLI finished its work (done, or a short blink after it) at least
 *    `minutes` ago, mentioned no background shell, and the tab has
 *    no process now that it didn't have when it first worked (a dev server
 *    the CLI left running would die with it); or
 *  - it never worked since it started, the old quiet rule below holds, and
 *    if the CLI exited back to cmd, nothing else runs there.
 * Waiting for the user (input), working, or processes that can't be listed:
 * left alone. The old rule does not apply to these tabs.
 *
 * Every other tab (shell, agy, opencode, claude/codex without an id, or
 * with flags that pick the conversation) keeps the old rule, and only while
 * hidden (영역별 탭: not its pane's active tab; 세로탭 그룹: not on the
 * current screen): suspended once quiet (no output for >= threshold) and
 * settled (created >= threshold ago — guards just-restored rows whose
 * last_seen_at was copied from an old orphan). Suspended rows go 'orphaned'
 * and restore through the click→acceptRestore path.
 *
 * Before either rule: a tab with the background mark (BackgroundMonitor —
 * claude's background agents, a server the CLI left, agy's running
 * commands) is left alone, so a tab showing the teal ring is never ended.
 *
 * 확인 후 (confirmFirst): the tabs the rest rule picks are offered instead of
 * closed. An offer lasts while the rule still holds — except the screen
 * rule, which only decides the first offer, since 보기 brings the tab on
 * screen — and goes when the user accepts it (checked once more then) or
 * dismisses it. A dismissed tab is offered again only after it works and
 * finishes again (a new WorkInfo.since). Memory only.
 */
export class IdleSuspendMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private offerMap = new Map<string, StandbyOffer>();
  /** Tab → the `since` of the offer the user dismissed. */
  private readonly dismissed = new Map<string, number>();
  private readonly offerListeners = new Set<(offers: StandbyOffer[]) => void>();

  constructor(private readonly deps: IdleSuspendMonitorDeps) {}

  /** The tabs offered for closing now. */
  offers(): StandbyOffer[] {
    return [...this.offerMap.values()];
  }

  /** Called with the whole list whenever it changes. */
  onOffers(cb: (offers: StandbyOffer[]) => void): () => void {
    this.offerListeners.add(cb);
    return () => { this.offerListeners.delete(cb); };
  }

  /** 세션 닫기: close the tab if it is still offered (the same offer,
   *  when `since` is given; 확인 후 still on) and the rest rule still holds —
   *  whether it is on screen aside, the user asked. The offer goes either
   *  way; the next scan offers it again if it still qualifies. */
  accept(id: string, since?: number): StandbyAcceptResult {
    if (!this.current(id, since)) return { ok: false, reason: 'withdrawn' };
    const result = this.recheck(id);
    if (result.ok) this.deps.sm.suspend(id, 'idle');
    this.withdraw(id);
    return result;
  }

  /** The card's × / 돌아가기: not offered again until the tab works and
   *  finishes again. With `since`, only that offer (a late request must not
   *  dismiss a newer one). */
  dismiss(id: string, since?: number): void {
    const offer = this.offerMap.get(id);
    if (!offer || (since !== undefined && offer.since !== since)) return;
    this.dismissed.set(id, offer.since);
    this.withdraw(id);
  }

  /** A tab's work state changed (SessionManager.onWorkState): an offered tab
   *  that started working, waits for input, or ended loses its offer now,
   *  not at the next scan — the card must not linger over a tab in use. */
  workChanged(id: string, state: WorkInfo['state'] | null): void {
    if (state === 'done' || state === 'idle') return;
    this.withdraw(id);
  }

  /** The user typed into the tab (SessionManager.onUserKey): its offer goes
   *  now, not at the next scan. Not dismissed — once it rests again for the
   *  whole wait, it is offered again. */
  keyTyped(id: string): void {
    this.withdraw(id);
  }

  private current(id: string, since: number | undefined): boolean {
    const offer = this.offerMap.get(id);
    if (!offer || (since !== undefined && offer.since !== since)) return false;
    const cfg = this.deps.getConfig();
    return cfg.enabled && this.deps.confirmFirst?.() === true;
  }

  private recheck(id: string): StandbyAcceptResult {
    const s = this.deps.store.listSessions('running').find((r) => r.id === id);
    if (!s) return { ok: false, reason: 'closed' };
    if (this.deps.inBackground?.(id) === true) return { ok: false, reason: 'background' };
    if (this.deps.sm.conversationOf(s) === null) return { ok: false, reason: 'no-conversation' };
    const thresholdMs = this.deps.getConfig().minutes * 60_000;
    const now = this.deps.now();
    const quietAndSettled = now - s.lastSeenAt >= thresholdMs && now - s.createdAt >= thresholdMs;
    const why = this.unrest(s, now, thresholdMs, quietAndSettled);
    return why === null ? { ok: true } : { ok: false, reason: why };
  }

  private withdraw(id: string): void {
    if (!this.offerMap.has(id)) return;
    const next = new Map(this.offerMap);
    next.delete(id);
    this.setOffers(next);
  }

  private setOffers(next: Map<string, StandbyOffer>): void {
    const same = next.size === this.offerMap.size
      && [...next.values()].every((o) => this.offerMap.get(o.id)?.since === o.since);
    this.offerMap = next;
    if (same) return;
    const list = this.offers();
    for (const cb of this.offerListeners) {
      try { cb(list); } catch (err) { console.error('[IdleSuspendMonitor] offer listener failed:', err); }
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.tick(), this.deps.intervalMs);
    // Don't keep the Node event loop alive solely for this timer (CLI mode).
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One scan. Exceptions are isolated so a bad tick never kills the timer. */
  tick(): void {
    try {
      const cfg = this.deps.getConfig();
      const thresholdMs = cfg.minutes * 60_000;
      if (!cfg.enabled || thresholdMs <= 0) { this.setOffers(new Map()); return; }
      const confirm = this.deps.confirmFirst?.() === true;
      const now = this.deps.now();
      const running = this.deps.store.listSessions('running');
      for (const id of this.dismissed.keys()) {
        if (!running.some((r) => r.id === id)) this.dismissed.delete(id);
      }
      const offers = new Map<string, StandbyOffer>();
      this.scan(running, now, thresholdMs, confirm, offers);
      this.setOffers(offers);
    } catch (err) {
      console.error('[IdleSuspendMonitor] tick failed:', err);
    }
  }

  /** One pass over the running tabs: ends tabs (자동), or collects the
   *  offers into `offers` (확인 후). */
  private scan(
    running: SessionRow[], now: number, thresholdMs: number, confirm: boolean,
    offers: Map<string, StandbyOffer>,
  ): void {
    if (running.length === 0) return;
    // 세로탭 그룹: a pane's active tab is not on screen, so none count.
    const activeByPane = new Map<string, string | null>();
    if (this.deps.panesShown?.() ?? true) {
      for (const p of this.deps.store.listPanes()) {
        activeByPane.set(p.paneId, p.activeSessionId);
      }
    }
    const visibleStandby = this.deps.visibleStandby?.() ?? false;
    for (const s of running) {
      try {
        if (this.deps.inBackground?.(s.id) === true) continue; // still running something
        const quiet = now - s.lastSeenAt >= thresholdMs;
        const settled = now - s.createdAt >= thresholdMs;
        const visible = (s.paneId !== null && activeByPane.get(s.paneId) === s.id)
          || this.deps.isVisible?.(s.id) === true;
        // The rest rule, on screen too once the notice is answered: the tab keeps its
        // place and last screen, and the next key reopens the conversation.
        if (this.deps.sm.conversationOf(s) !== null) {
          if (confirm) { this.offer(s, now, thresholdMs, quiet && settled, visible && !visibleStandby, offers); continue; }
          if (visible && !visibleStandby) continue;
          if (this.restful(s, now, thresholdMs, quiet && settled)) this.deps.sm.suspend(s.id, 'idle');
          continue;
        }
        if (visible) continue; // the old rule never ends a tab on screen
        if (quiet && settled) this.deps.sm.suspend(s.id, 'idle');
      } catch (err) {
        console.error(`[IdleSuspendMonitor] sid=${s.id} skipped:`, err);
      }
    }
  }

  /** 확인 후: keep or add the tab's offer while the rest rule holds. The
   *  screen rule (`hiddenOnly`: on screen, and 보고 있는 탭도 닫기 is off)
   *  only stops a new offer — 보기 shows the tab, which must not withdraw it.
   *  A dismissed offer stays away until the work's `since` changes. */
  private offer(
    s: SessionRow, now: number, thresholdMs: number, quietAndSettled: boolean, hiddenOnly: boolean,
    offers: Map<string, StandbyOffer>,
  ): void {
    const held = this.offerMap.get(s.id);
    if (!held && hiddenOnly) return;
    if (!this.restful(s, now, thresholdMs, quietAndSettled)) return;
    const since = this.deps.sm.workInfo(s.id)?.since;
    if (since === undefined || this.dismissed.get(s.id) === since) return;
    offers.set(s.id, held?.since === since ? held : { id: s.id, since });
  }

  /** A claude/codex tab with an id may be closed now (see the class note). */
  private restful(s: SessionRow, now: number, thresholdMs: number, quietAndSettled: boolean): boolean {
    return this.unrest(s, now, thresholdMs, quietAndSettled) === null;
  }

  /** Why the tab may not be closed now, or null if it may. */
  private unrest(s: SessionRow, now: number, thresholdMs: number, quietAndSettled: boolean): StandbyRefusal | null {
    const info = this.deps.sm.workInfo(s.id);
    if (!info) return 'not-ready';
    // A prompt being written, or one a schedule is pasting, would be lost
    // (hasDraft errs towards "there is one").
    const typed = this.deps.sm.lastTypedAt(s.id);
    if (typed !== null && now - typed < thresholdMs) return 'typed';
    if (this.deps.sm.hasDraft(s.id)) return 'typed';
    const busy = (state: string): StandbyRefusal => (state === 'input' ? 'input' : 'working');
    if (!this.deps.sm.everWorked(s.id)) {
      if (info.state !== 'idle') return busy(info.state);
      if (!quietAndSettled) return 'not-ready';
      // No baseline to compare with; only a CLI that exited back to cmd can
      // have left something the user started there.
      return this.deps.sm.cliState(s.id) !== 'gone' || this.deps.sm.shellUsers(s.id)?.length === 0
        ? null : 'process';
    }
    if (info.state !== 'done' && info.state !== 'idle') return busy(info.state);
    if (now - info.since < thresholdMs) return 'not-ready';
    if ((info.background ?? 0) > 0) return 'background';
    const extra = this.deps.sm.extraProcesses(s.id);
    return extra !== null && extra.length === 0 ? null : 'process';
  }
}