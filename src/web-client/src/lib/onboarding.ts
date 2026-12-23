import {
  FOUR_PANE_IDS, TOOL_LABELS, isHiddenTool,
  type FourPaneId, type LayoutMode, type PaneAssignments,
} from './constants';
import type { PaneMode, ScreenStyle, TabStyle, Tool } from './api/types';

/** The AI CLIs the setup guide checks and can install. */
export const ONBOARDING_TOOLS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type OnboardingTool = (typeof ONBOARDING_TOOLS)[number];

/** CLIs with a YOLO (auto-approve) launch option. */
export const YOLO_TOOLS: readonly OnboardingTool[] = ['claude', 'codex', 'agy'];

/**
 * What changing the data folder does — shown before the change is applied
 * (setup guide and Settings), so nobody moves it without knowing. Nothing is
 * moved or copied; only where new things go changes.
 */
export const DATA_PATH_CHANGE_NOTES: readonly string[] = [
  '새로 여는 탭의 세션 기록과 새 프로젝트가 새 폴더에 저장됩니다.',
  '기존 폴더의 프로젝트와 기록은 옮겨지지 않고 그 자리에 그대로 남습니다.',
  '이미 열려 있는 탭은 계속 기존 폴더에 기록하며, 복원도 그대로 됩니다.',
  '설정 › 프로젝트 폴더 목록에는 새 폴더의 프로젝트만 보입니다.',
];

/** Same folder, ignoring case, slash direction and a trailing slash (Windows). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Pane defaults for a fresh install: a pane whose CLI isn't installed would
 * fail to open a tab, so it gets an installed CLI no other pane uses, or
 * none (the pane's + menu then asks) — Settings rejects the same CLI on two
 * panes. Non-AI tools (shell, cursor) and installed CLIs are kept. With
 * nothing installed it is unchanged.
 */
export function fitPaneAssignments(assign: PaneAssignments, installed: readonly OnboardingTool[]): PaneAssignments {
  if (installed.length === 0) return { ...assign };
  const isAi = (t: Tool | undefined): t is OnboardingTool =>
    !!t && (ONBOARDING_TOOLS as readonly string[]).includes(t);
  const used = new Set<Tool>(FOUR_PANE_IDS.map((id) => assign[id]).filter((t): t is Tool => !!t && (!isAi(t) || installed.includes(t))));
  const out: PaneAssignments = { ...assign };
  for (const id of FOUR_PANE_IDS) {
    const t = assign[id];
    if (!isAi(t) || installed.includes(t)) continue;
    // A hidden CLI (OpenCode) is never picked for a pane, only kept.
    const pick = installed.find((c) => !used.has(c) && !isHiddenTool(c));
    if (pick) { out[id] = pick; used.add(pick); } else delete out[id];
  }
  return out;
}

/** Panes (of those visible in `layout`) sharing a CLI with an earlier one —
 *  Settings and the guide both refuse that: under 영역별 탭 a CLI's new tab
 *  goes to *its* pane. 세로탭 그룹 never looks a slot up by CLI (a slot's
 *  CLI only fills it when empty), so there one CLI may sit in several. */
export function hasDuplicatePane(assign: PaneAssignments, layout: LayoutMode, screenStyle: ScreenStyle = 'panes'): boolean {
  if (screenStyle === 'groups') return false;
  const n = layout === 'four' ? 4 : layout === 'two' ? 2 : 1;
  const tools = FOUR_PANE_IDS.slice(0, n).map((id) => assign[id]).filter(Boolean);
  return new Set(tools).size !== tools.length;
}

/** The values the guide edits. */
export interface OnboardingValues {
  dataPath: string;
  /** 화면 구성: 영역별 탭 or 세로탭 그룹. */
  screenStyle: ScreenStyle;
  /** 세로탭 그룹: keep the rail folded to the left edge. */
  groupRailCollapsed: boolean;
  layoutMode: LayoutMode;
  paneMode: PaneMode;
  tabStyle: TabStyle;
  paneAssignments: PaneAssignments;
  yolo: Partial<Record<OnboardingTool, boolean>>;
  autoUpdateCli: boolean;
  autoRestore: boolean;
  runAsAdmin: boolean;
}

const LAYOUT_LABEL: Record<LayoutMode, string> = { four: '4분할', two: '2분할', single: '단일' };
export const SCREEN_STYLE_LABEL: Record<ScreenStyle, string> = { panes: '영역별 탭', groups: '세로탭 그룹' };
const PANE_MODE_LABEL: Record<PaneMode, string> = { cli: 'CLI 모드', free: 'Free 모드' };
const TAB_STYLE_LABEL: Record<TabStyle, string> = { tabs: '가로 탭', list: '목록', auto: '자동' };
const onOff = (b: boolean): string => (b ? '켜짐' : '꺼짐');

/** Human-readable list of what the guide would change, for the final step
 *  when it is reopened from Settings (empty = nothing changes). */
/** What the guide saves: a field the chosen 화면 구성 hides keeps its old
 *  value (세로탭 접기 under 영역별 탭; 화면 분할·탭 표시 under 세로탭 그룹),
 *  so trying one 화면 구성 and going back never saves a change you can't see. */
export function shownValues(before: OnboardingValues, after: OnboardingValues): OnboardingValues {
  return after.screenStyle === 'groups'
    ? { ...after, layoutMode: before.layoutMode, tabStyle: before.tabStyle }
    : { ...after, groupRailCollapsed: before.groupRailCollapsed };
}

/** The 화면 fields Settings saves. */
export interface ScreenValues {
  screenStyle: ScreenStyle;
  paneMode: PaneMode;
  layoutMode: LayoutMode;
  tabStyle: TabStyle;
  paneAssignments: PaneAssignments;
}

/** Settings › 화면 shows only what the chosen 화면 구성 and 탭 생성 방식 use,
 *  as the guide does: 화면 분할·탭 표시 are 영역별 탭 only, 페인별 CLI is
 *  CLI 모드 only. A hidden field saves its stored value, so a choice made
 *  before switching away is never applied unseen — under 세로탭 그룹 a
 *  화면 분할 change would also move the 영역별 탭 tabs out of their panes. */
export function screenValuesToSave(stored: ScreenValues, local: ScreenValues): ScreenValues {
  const out = { ...local };
  if (local.screenStyle === 'groups') {
    out.layoutMode = stored.layoutMode;
    out.tabStyle = stored.tabStyle;
  }
  if (local.paneMode === 'free') out.paneAssignments = stored.paneAssignments;
  return out;
}

export function describeChanges(before: OnboardingValues, after: OnboardingValues): string[] {
  const out: string[] = [];
  if (!samePath(before.dataPath, after.dataPath)) out.push(`데이터 폴더: ${before.dataPath} → ${after.dataPath}`);
  if (before.screenStyle !== after.screenStyle) out.push(`화면 구성: ${SCREEN_STYLE_LABEL[before.screenStyle]} → ${SCREEN_STYLE_LABEL[after.screenStyle]}`);
  if (before.groupRailCollapsed !== after.groupRailCollapsed) out.push(`세로탭 접어 두기: ${onOff(before.groupRailCollapsed)} → ${onOff(after.groupRailCollapsed)}`);
  if (before.layoutMode !== after.layoutMode) out.push(`화면 분할: ${LAYOUT_LABEL[before.layoutMode]} → ${LAYOUT_LABEL[after.layoutMode]}`);
  if (before.paneMode !== after.paneMode) out.push(`탭 생성 방식: ${PANE_MODE_LABEL[before.paneMode]} → ${PANE_MODE_LABEL[after.paneMode]}`);
  if (before.tabStyle !== after.tabStyle) out.push(`탭 표시 방식: ${TAB_STYLE_LABEL[before.tabStyle]} → ${TAB_STYLE_LABEL[after.tabStyle]}`);
  for (const id of FOUR_PANE_IDS as readonly FourPaneId[]) {
    const a = before.paneAssignments[id];
    const b = after.paneAssignments[id];
    if (a !== b) {
      out.push('페인별 CLI 할당 변경');
      break;
    }
  }
  for (const t of YOLO_TOOLS) {
    const a = !!before.yolo[t];
    const b = !!after.yolo[t];
    if (a !== b) out.push(`${TOOL_LABELS[t]} YOLO 모드: ${onOff(a)} → ${onOff(b)}`);
  }
  if (before.autoUpdateCli !== after.autoUpdateCli) out.push(`시작 시 CLI 자동 업데이트: ${onOff(before.autoUpdateCli)} → ${onOff(after.autoUpdateCli)}`);
  if (before.autoRestore !== after.autoRestore) out.push(`탭 자동 복원: ${onOff(before.autoRestore)} → ${onOff(after.autoRestore)}`);
  if (before.runAsAdmin !== after.runAsAdmin) out.push(`관리자 권한으로 실행: ${onOff(before.runAsAdmin)} → ${onOff(after.runAsAdmin)}`);
  return out;
}
