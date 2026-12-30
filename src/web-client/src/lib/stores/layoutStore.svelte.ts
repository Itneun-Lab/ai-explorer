import { daemonRequest } from '../api/transport';
import { sessionsStore } from './sessionsStore.svelte';
import type { SessionRow } from '../api/types';
import {
  FOUR_PANE_IDS, TWO_PANE_IDS, SINGLE_PANE_IDS, PANE_IDS_BY_MODE,
  type LayoutMode,
} from '../constants';

export type { LayoutMode };
export { FOUR_PANE_IDS, TWO_PANE_IDS, SINGLE_PANE_IDS };
export type PaneId =
  | (typeof FOUR_PANE_IDS)[number]
  | (typeof TWO_PANE_IDS)[number]
  | (typeof SINGLE_PANE_IDS)[number];

class LayoutStore {
  mode = $state<LayoutMode>('four');
  activeByPane = $state<Record<string, string | null>>({});
  maximizedPaneId = $state<PaneId | null>(null);
  /** Currently focused pane — shown with brighter border + tab row bg. */
  focusedPaneId = $state<PaneId | null>(null);
  /** pane별 최근 활성 탭 순서(MRU, 맨 앞이 가장 최근). 탭을 닫을 때 직전에
   *  쓰던 탭으로 되돌아가기 위한 것. 반응성 불필요 — 닫는 시점에만 읽는다. */
  private activeHistory: Record<string, string[]> = {};

  panes(): readonly PaneId[] {
    return PANE_IDS_BY_MODE[this.mode] as readonly PaneId[];
  }

  setMode(mode: LayoutMode): void {
    if (this.mode === mode) return;
    const oldPanes = this.panes();
    this.mode = mode;
    const newPanes = this.panes();
    // Re-home active state for panes that no longer exist by clearing them.
    // Actual tab rehoming runs in MainScreen via movePane API.
    for (const old of oldPanes) {
      if (!newPanes.includes(old as PaneId)) this.activeByPane = { ...this.activeByPane, [old]: null };
    }
    if (this.maximizedPaneId && !newPanes.includes(this.maximizedPaneId)) {
      this.maximizedPaneId = null;
    }
    if (this.focusedPaneId && !newPanes.includes(this.focusedPaneId)) {
      this.focusedPaneId = null;
    }
  }

  setActive(paneId: PaneId, sid: string | null): void {
    this.activeByPane = { ...this.activeByPane, [paneId]: sid };
    if (sid) {
      const prev = (this.activeHistory[paneId] ?? []).filter((x) => x !== sid);
      this.activeHistory[paneId] = [sid, ...prev].slice(0, 50);
    }
    void this.persist(paneId, sid);
  }

  /** A tab the user asked for from outside its pane (dropped there, opened
   *  from Explorer, a closed one reopened): shown, and typed into next. A
   *  pane behind a maximized one stays without the keyboard. */
  show(paneId: PaneId, sid: string): void {
    this.setActive(paneId, sid);
    if (!this.panes().includes(paneId)) return;
    if (this.maximizedPaneId === null || this.maximizedPaneId === paneId) this.setFocused(paneId);
  }

  getActive(paneId: PaneId): string | null {
    return this.activeByPane[paneId] ?? null;
  }

  /** The pane in use: the focused one, else the first with an active tab,
   *  else the first. */
  currentPane(): PaneId | null {
    const panes = this.panes();
    const focused = this.focusedPaneId;
    if (focused && panes.includes(focused)) return focused;
    return panes.find((p) => this.getActive(p)) ?? panes[0] ?? null;
  }

  /** Which tab to activate after `closingSid` is closed in `paneId`. Prefers
   *  the most-recently-used tab that's still alive AND running — a running
   *  tab shows its live screen, whereas a closed one has only its
   *  last screen (ClosedScreen). Falls
   *  back to the MRU tab `canShow` accepts, then any remaining running tab,
   *  then any remaining tab `canShow` accepts, then null. Without `canShow`
   *  every tab is accepted. */
  nextActiveAfterClose(
    paneId: PaneId,
    closingSid: string,
    canShow: (s: SessionRow) => boolean = () => true,
  ): string | null {
    const alive = sessionsStore.sessions.filter((s) => s.paneId === paneId && s.id !== closingSid);
    const byId = new Map(alive.map((s) => [s.id, s]));
    const hist = (this.activeHistory[paneId] ?? []).filter((x) => x !== closingSid);
    for (const sid of hist) { const s = byId.get(sid); if (s && s.status === 'running') return sid; }
    for (const sid of hist) { const s = byId.get(sid); if (s && canShow(s)) return sid; }
    return alive.find((s) => s.status === 'running')?.id ?? alive.find(canShow)?.id ?? null;
  }

  toggleMaximize(paneId: PaneId): void {
    this.maximizedPaneId = this.maximizedPaneId === paneId ? null : paneId;
  }

  setFocused(paneId: PaneId): void {
    this.focusedPaneId = paneId;
  }

  private async persist(paneId: PaneId, sid: string | null): Promise<void> {
    const tool = sid ? sessionsStore.sessions.find((s) => s.id === sid)?.tool ?? null : null;
    try {
      await daemonRequest('PUT', `/api/panes/${encodeURIComponent(paneId)}`,
        JSON.stringify({ tool, activeSessionId: sid }));
    } catch (err) {
      // The next start may then bring back another tab of this pane.
      console.error(`[layout] the active tab of ${paneId} was not saved`, err);
    }
  }
}

export const layoutStore = new LayoutStore();
