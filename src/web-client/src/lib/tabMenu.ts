import type { SessionRow } from './api/types';
import { TOOL_LABELS } from './constants';
import { isModelTool } from '../../../shared/tabModel';

/**
 * A tab's right-click menu, as the 가로탭 (a pane's tab bar) and the 세로탭
 * (그룹 screen) show it. The items are defined once here; what differs
 * between the two screens is listed in TAB_MENU_VARIANTS, so a difference is
 * a line to read, not a copy that drifted. Pure: no stores, no DOM.
 */
export type TabMenuVariant = 'pane' | 'group';

export type TabMenuAction =
  | 'open-folder' | 'copy-path' | 'rename' | 'note' | 'info' | 'model' | 'pin' | 'unpin'
  | 'place' | 'unassign' | 'restart' | 'suspend' | 'close';

export interface TabMenuItem { label: string; action: TabMenuAction; danger?: boolean }

/** What the menu reads of a tab. */
export type TabMenuTab = Pick<SessionRow, 'status' | 'tabNote' | 'pinnedAt' | 'tool' | 'command'>;

/** 탭 다시 시작 — the tab bar's ↻ and the 세로탭 tab menu. */
export const RESTART_TAB_LABEL = '탭 다시 시작';

/** The tab menu's item that opens the 모델 고르기 창. */
export const MODEL_CHANGE_LABEL = '이 CLI 기본모델 변경…';

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One place per screen's own habits. Each field below is a difference that
 *  existed before the menus were shared and was kept as it was. */
export interface TabMenuVariantSpec {
  /** The items, in this order; each is shown only when it applies to the tab. */
  order: readonly Exclude<TabMenuAction, 'unpin'>[];
  /** The name the rename field starts with for a tab that has none. */
  nameOf(s: Pick<SessionRow, 'tabLabel' | 'tool'>): string;
  /** A failure of an action run straight from the menu (폴더 열기·경로 복사·
   *  세션 닫기 without a question) is reported as 작업 실패, not by name. */
  genericFailure: boolean;
  /** Removing a closed tab also moves its pane's active tab away. */
  discardMovesActive: boolean;
  /** 탭 다시 시작, once confirmed: look again that the tab still runs. */
  restartRechecksRunning: boolean;
  /** 탭 다시 시작 refused before anything stopped (CLI updating): read the
   *  tab list again anyway. */
  restartRefreshesWhenRefused: boolean;
}

export const TAB_MENU_VARIANTS: Record<TabMenuVariant, TabMenuVariantSpec> = {
  pane: {
    order: ['open-folder', 'copy-path', 'rename', 'note', 'info', 'model', 'pin', 'suspend', 'close'],
    nameOf: (s) => s.tabLabel ?? s.tool,
    genericFailure: false,
    discardMovesActive: true,
    restartRechecksRunning: false,
    restartRefreshesWhenRefused: false,
  },
  group: {
    order: ['rename', 'note', 'info', 'model', 'open-folder', 'copy-path', 'place', 'unassign', 'restart', 'suspend', 'close'],
    nameOf: (s) => s.tabLabel ?? TOOL_LABELS[s.tool],
    genericFailure: true,
    discardMovesActive: false,
    restartRechecksRunning: true,
    restartRefreshesWhenRefused: true,
  },
};

function itemFor(action: Exclude<TabMenuAction, 'unpin'>, tab: TabMenuTab, inGroup: boolean): TabMenuItem | null {
  const running = tab.status === 'running';
  switch (action) {
    case 'open-folder': return { label: '폴더 열기', action };
    case 'copy-path': return { label: '경로 복사', action };
    case 'rename': return { label: '이름 변경', action };
    case 'note': return { label: tab.tabNote ? '메모 보기·고치기…' : '메모 쓰기…', action };
    case 'info': return { label: '정보 보기…', action };
    // The four AI CLIs started as themselves (not a shell, not another command).
    case 'model': return isModelTool(tab.tool) && (!tab.command || tab.command.toLowerCase() === tab.tool)
      ? { label: MODEL_CHANGE_LABEL, action } : null;
    case 'pin': return tab.pinnedAt != null ? { label: '고정 해제', action: 'unpin' } : { label: '고정', action };
    case 'place': return { label: '그룹으로 이동…', action };
    case 'unassign': return inGroup ? { label: '그룹에서 빼기', action } : null;
    // A running tab can be restarted or have its session closed (kept as a
    // faded tab); one with no process has only 탭 닫기 (it is removed).
    case 'restart': return running ? { label: RESTART_TAB_LABEL, action } : null;
    case 'suspend': return running ? { label: '세션 닫기', action } : null;
    case 'close': return { label: '탭 닫기', action, danger: true };
  }
}

/** The menu of a tab: its state → the items to show, in the screen's order.
 *  `inGroup`: the tab sits in a 세로탭 group (it can be taken out of it). */
export function tabMenuItems(tab: TabMenuTab, variant: TabMenuVariant, inGroup = false): TabMenuItem[] {
  const out: TabMenuItem[] = [];
  for (const action of TAB_MENU_VARIANTS[variant].order) {
    const item = itemFor(action, tab, inGroup);
    if (item) out.push(item);
  }
  return out;
}

/** The notice for a failed menu action. `what` names the action; `direct`:
 *  it ran straight from the menu click, with no question in between. */
export function menuFailText(variant: TabMenuVariant, what: string, err: unknown, direct: boolean): string {
  return TAB_MENU_VARIANTS[variant].genericFailure && direct
    ? `작업 실패: ${errText(err)}`
    : `${what} 실패: ${errText(err)}`;
}

/** Where a menu `width` wide opens under a button: its right edge on the
 *  button's, kept 8px inside the window's left edge. */
export function menuBelowButton(r: { right: number; bottom: number }, width: number, gap: number): { x: number; y: number } {
  return { x: Math.max(8, r.right - width), y: r.bottom + gap };
}
