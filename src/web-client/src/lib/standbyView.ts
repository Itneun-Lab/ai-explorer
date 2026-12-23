import type { StandbyRefusal } from './api/types';
import { screenKey, type Screen } from './groups/groupModel';

/**
 * 대기 전환 제안 card (대기 전환 방식 확인 후): 보기 shows an offered tab,
 * and 대기 적용 / 돌아가기 / × bring back what was on screen before. These
 * are the pure parts; standbyOfferStore wires them to the real stores.
 */

/** What 영역별 탭 needs (layoutStore has all of it). */
export interface PanesView<P extends string = string> {
  focusedPaneId: P | null;
  maximizedPaneId: P | null;
  getActive(pane: P): string | null;
  setActive(pane: P, sid: string | null): void;
  setFocused(pane: P): void;
}

/** What 세로탭 그룹 needs (groupsStore has the rest; slotsOf is wired in). */
export interface GroupsView {
  readonly screen: Screen | null;
  focusedSlot: number | null;
  maximizedSlot: number | null;
  show(screen: Screen | null, slot?: number | null): void;
  /** How many slots `screen` has now (a lone tab: 1), or null if it is gone. */
  slotsOf(screen: Screen): number | null;
}

/** Where to go back to after 보기, and what 보기 left on screen (`shown*`):
 *  if that is no longer what shows — another tab, pane, slot or 최대화 —
 *  the user moved on and nothing is restored. */
export type BackTo<P extends string = string> =
  | {
    kind: 'panes'; pane: P; prevActive: string | null; focused: P | null; maximized: P | null;
    shown: string; shownFocused: P | null; shownMaximized: P | null;
  }
  | {
    kind: 'groups'; screen: Screen | null; slot: number | null; maximized: number | null;
    shownKey: string | null; shownSlot: number | null; shownMaximized: number | null;
  };

/** Before 보기 in 영역별 탭: `pane` is the offered tab's pane. */
export function panesBefore<P extends string>(v: PanesView<P>, pane: P, shown: string): BackTo<P> {
  return {
    kind: 'panes', pane, prevActive: v.getActive(pane), focused: v.focusedPaneId, maximized: v.maximizedPaneId,
    shown, shownFocused: null, shownMaximized: null,
  };
}

/** Before 보기 in 세로탭 그룹. */
export function groupsBefore(v: GroupsView): BackTo<never> {
  return {
    kind: 'groups', screen: v.screen, slot: v.focusedSlot, maximized: v.maximizedSlot,
    shownKey: null, shownSlot: null, shownMaximized: null,
  };
}

/** After 보기: remember what it put on screen. */
export function afterShow<P extends string>(back: BackTo<P>, panes: PanesView<P>, groups: GroupsView): BackTo<P> {
  if (back.kind === 'panes') {
    return { ...back, shownFocused: panes.focusedPaneId, shownMaximized: panes.maximizedPaneId };
  }
  return {
    ...back,
    shownKey: groups.screen ? screenKey(groups.screen) : null,
    shownSlot: groups.focusedSlot,
    shownMaximized: groups.maximizedSlot,
  };
}

/**
 * Go back. 영역별 탭: the offered tab's pane shows its earlier tab again
 * (when that one can still be drawn — running or 대기), and the earlier pane
 * gets the keyboard and the 최대화 back. 세로탭 그룹: the earlier screen, slot
 * and 최대화 — kept within the slots it has now; a screen that is gone is not
 * gone back to. Returns false (nothing changed) when the user has moved on.
 */
export function goBack<P extends string>(
  back: BackTo<P>,
  env: { panes: PanesView<P>; groups: GroupsView; canShow: (sid: string) => boolean },
): boolean {
  if (back.kind === 'panes') {
    const v = env.panes;
    if (v.getActive(back.pane) !== back.shown || v.focusedPaneId !== back.shownFocused
      || v.maximizedPaneId !== back.shownMaximized) return false;
    if (back.prevActive === null || env.canShow(back.prevActive)) v.setActive(back.pane, back.prevActive);
    v.maximizedPaneId = back.maximized;
    if (back.focused !== null) v.setFocused(back.focused);
    return true;
  }
  const v = env.groups;
  if ((v.screen ? screenKey(v.screen) : null) !== back.shownKey || v.focusedSlot !== back.shownSlot
    || v.maximizedSlot !== back.shownMaximized) return false;
  if (back.screen === null) return false;
  const slots = v.slotsOf(back.screen);
  if (slots === null) return false;
  const fit = (n: number | null): number | null => (n !== null && n < slots ? n : null);
  v.show(back.screen, fit(back.slot) ?? 0);
  v.maximizedSlot = fit(back.maximized);
  return true;
}

/** Why 대기 적용 left the tab alone, for the toast. */
export function refusalText(reason: StandbyRefusal): string {
  switch (reason) {
    case 'closed': return '탭이 이미 닫혔거나 대기 중입니다.';
    case 'no-conversation': return '이 탭의 대화를 알 수 없어 대기로 바꿀 수 없습니다.';
    case 'background': return '백그라운드에서 실행 중인 작업이 있어 그대로 둡니다.';
    case 'working': return '그 사이 작업을 시작해 그대로 둡니다.';
    case 'input': return '승인이나 선택을 기다리고 있어 그대로 둡니다.';
    case 'typed': return '최근에 입력했거나 입력하던 글이 있어 그대로 둡니다.';
    case 'process': return '작업이 띄운 프로그램이 아직 실행 중이라 그대로 둡니다.';
    case 'not-ready': return '작업을 마친 지 얼마 되지 않아 그대로 둡니다.';
    case 'withdrawn': return '이 제안은 이미 없어졌습니다. 탭은 그대로 둡니다.';
  }
}

/** "12분 전" / "1시간 5분 전" for the card. */
export function agoText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h}시간 전` : `${h}시간 ${m}분 전`;
}
