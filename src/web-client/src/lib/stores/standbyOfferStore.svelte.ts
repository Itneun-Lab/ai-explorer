import { HttpClient } from '../api/httpClient';
import { isClosed, type ServerWsMsg, type StandbyOffer } from '../api/types';
import { TOOL_LABELS } from '../constants';
import { slotCount, type Screen } from '../groups/groupModel';
import { focusTab } from '../tabActions';
import {
  afterShow, goBack, groupsBefore, panesBefore, refusalText, type BackTo, type GroupsView,
} from '../standbyView';
import { sessionsStore } from './sessionsStore.svelte';
import { layoutStore, type PaneId } from './layoutStore.svelte';
import { groupsStore } from './groupsStore.svelte';
import { settingsStore } from './settingsStore.svelte';
import { toastStore } from './toastStore.svelte';
import { standbyFocus } from './standbyFocus.svelte';

type Viewing = { id: string; back: BackTo<PaneId> };

/** groupsStore as standbyView needs it. */
const groupsView: GroupsView = {
  get screen() { return groupsStore.screen; },
  get focusedSlot() { return groupsStore.focusedSlot; },
  set focusedSlot(n) { groupsStore.focusedSlot = n; },
  get maximizedSlot() { return groupsStore.maximizedSlot; },
  set maximizedSlot(n) { groupsStore.maximizedSlot = n; },
  show: (screen, slot) => groupsStore.show(screen, slot),
  slotsOf: (screen: Screen) => {
    if (screen.kind === 'tab') {
      return groupsStore.arrangement.ungrouped.some((s) => s.id === screen.id) ? 1 : null;
    }
    const g = groupsStore.group(screen.id);
    return g ? slotCount(g.layout) : null;
  },
};

/**
 * 세션 닫는 방식 확인 후: the tabs the daemon offers for closing (stream message
 * 'standby-offers') and the card's actions. 보기 shows the tab and remembers
 * what was on screen; 세션 닫기, 돌아가기 and × bring that back, unless the
 * user has moved on meanwhile. Nothing here takes the keyboard: the card
 * keeps it where it was (StandbyOfferCard).
 */
class StandbyOfferStore {
  /** As the daemon sent them. */
  offers = $state<StandbyOffer[]>([]);
  /** The offered tab put on screen by 보기, and where to go back to. A new
   *  object for every 보기, so a reply can tell whether it is still the one. */
  viewing = $state<Viewing | null>(null);
  /** Tabs whose 세션 닫기 or dismissal is under way. */
  busy = $state<ReadonlySet<string>>(new Set());
  /** A 한글 (IME) composition is under way somewhere: 세션 닫기 waits, or the
   *  syllable being typed would go with the CLI (it reaches the daemon only
   *  when the composition ends, so the daemon cannot see it). */
  private composing = false;

  private readonly client = new HttpClient();

  /** The offers the card lists: running tabs of this window, while 확인 후
   *  is the setting (switched back to 자동, the daemon drops them within a
   *  minute; the card goes at once). */
  readonly shown = $derived(
    settingsStore.idleSuspendEnabled && settingsStore.idleSuspendMode === 'confirm'
      ? this.offers.filter((o) => sessionsStore.sessions.some((s) => s.id === o.id && s.status === 'running'))
      : [],
  );

  /** Follow IME compositions (they bubble from every terminal's input).
   *  Returns the teardown. */
  watchComposition(target: Document = document): () => void {
    const on = (): void => { this.composing = true; };
    const off = (): void => { this.composing = false; };
    // A key outside a composition, or the input losing focus, also ends it
    // (a compositionend can go missing when focus is taken mid-syllable).
    const key = (e: KeyboardEvent): void => { if (!e.isComposing) this.composing = false; };
    target.addEventListener('compositionstart', on, true);
    target.addEventListener('compositionend', off, true);
    target.addEventListener('keydown', key, true);
    target.addEventListener('focusout', off, true);
    return () => {
      target.removeEventListener('compositionstart', on, true);
      target.removeEventListener('compositionend', off, true);
      target.removeEventListener('keydown', key, true);
      target.removeEventListener('focusout', off, true);
    };
  }

  apply(msg: Extract<ServerWsMsg, { t: 'standby-offers' }>): void {
    this.offers = msg.items;
    // The viewed tab's offer went (typed into, working again, closed): the
    // user is on that tab now, so there is nothing to go back from — unless
    // it went because of our own 세션 닫기, whose reply goes back itself.
    const v = this.viewing;
    if (v && !this.busy.has(v.id) && !msg.items.some((o) => o.id === v.id)) this.viewing = null;
  }

  /** A tab got a new id (a schedule reopened it): keep pointing at it. */
  replaced(oldId: string, newId: string): void {
    const v = this.viewing;
    if (!v) return;
    if (v.id === oldId) { this.viewing = null; return; }
    const b = v.back;
    if (b.kind === 'panes' && b.prevActive === oldId) {
      this.viewing = { id: v.id, back: { ...b, prevActive: newId } };
    } else if (b.kind === 'groups' && b.screen?.kind === 'tab' && b.screen.id === oldId) {
      this.viewing = { id: v.id, back: { ...b, screen: { kind: 'tab', id: newId } } };
    }
  }

  /** 보기: show the offered tab. Looking at another one first goes back
   *  from the one shown, so 돌아가기 always returns to where the user was. */
  view(id: string): void {
    const s = sessionsStore.sessions.find((r) => r.id === id);
    if (!s || this.viewing?.id === id) return;
    if (this.viewing) this.leave(this.viewing);
    let back: BackTo<PaneId>;
    if (settingsStore.screenStyle === 'groups') {
      back = groupsBefore(groupsView);
    } else {
      const pane = s.paneId as PaneId | null;
      if (!pane) return;
      back = panesBefore(layoutStore, pane, id);
    }
    if (!focusTab(s)) {
      toastStore.show('이 탭은 지금 화면 배치에서 보이지 않습니다.');
      return;
    }
    this.viewing = { id, back: afterShow(back, layoutStore, groupsView) };
  }

  /** 세션 닫기: the daemon checks the tab once more. Either way, if the tab
   *  was being looked at (and still is), go back to where the user was. */
  async accept(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    if (this.composing) {
      toastStore.show('글자를 입력하는 중이라 세션을 닫지 않았습니다. 입력을 마친 뒤 다시 눌러 주세요.');
      return;
    }
    const offer = this.offers.find((o) => o.id === id);
    const viewing = this.viewing?.id === id ? this.viewing : null;
    const label = this.label(id);
    this.setBusy(id, true);
    try {
      const r = await this.client.acceptStandbyOffer(id, offer?.since);
      toastStore.show(r.ok ? `'${label}' 세션을 닫았습니다. 다시 열면 같은 대화로 이어집니다.` : refusalText(r.reason));
      // Not if 보기 was used on another tab meanwhile (a new object then).
      if (viewing && this.viewing === viewing) this.leave(viewing);
    } catch (err) {
      toastStore.show(`세션을 닫지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.setBusy(id, false);
      // Its offer may have gone while the reply was awaited (kept for it).
      if (viewing && this.viewing === viewing && !this.offers.some((o) => o.id === id)) this.viewing = null;
    }
  }

  /** 돌아가기 (or × on one tab): not offered again until it works and
   *  finishes again; back to where the user was if it was being looked at. */
  async dismiss(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    const offer = this.offers.find((o) => o.id === id);
    if (this.viewing?.id === id) this.leave(this.viewing);
    this.setBusy(id, true);
    try {
      await this.client.dismissStandbyOffer(id, offer?.since);
    } catch {
      /* the offer stays; the card still lists it */
    } finally {
      this.setBusy(id, false);
    }
  }

  /** The card's ×: every offer listed, then back to where the user was. */
  async dismissAll(): Promise<void> {
    const ids = this.shown.map((o) => o.id);
    if (this.viewing) this.leave(this.viewing);
    await Promise.all(ids.map((id) => this.dismiss(id)));
  }

  private leave(v: Viewing): void {
    if (this.viewing === v) this.viewing = null;
    // The screen style changed while looking: the other style's state is
    // not what is on screen.
    if ((v.back.kind === 'groups') !== (settingsStore.screenStyle === 'groups')) return;
    const went = goBack(v.back, {
      panes: layoutStore,
      groups: groupsView,
      canShow: (sid) => {
        const s = sessionsStore.sessions.find((r) => r.id === sid);
        return !!s && (s.status === 'running' || isClosed(s));
      },
    });
    // A closed tab shown again takes keys on its screen (ClosedScreen).
    if (went) standbyFocus.request();
  }

  private label(id: string): string {
    const s = sessionsStore.sessions.find((r) => r.id === id);
    return s ? (s.tabLabel ?? TOOL_LABELS[s.tool]) : '탭';
  }

  private setBusy(id: string, on: boolean): void {
    const next = new Set(this.busy);
    if (on) next.add(id); else next.delete(id);
    this.busy = next;
  }
}

export const standbyOfferStore = new StandbyOfferStore();
