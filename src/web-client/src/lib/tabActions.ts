import { isClosed, staysClosed, type SessionRow } from './api/types';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { layoutStore, type PaneId } from './stores/layoutStore.svelte';
import { closedTabsStore } from './stores/closedTabsStore.svelte';
import { activityStore } from './stores/activityStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { groupsStore } from './stores/groupsStore.svelte';
import { toastStore } from './stores/toastStore.svelte';
import { HttpError, ToolUpdatingError } from './api/httpClient';
import { TOOL_LABELS } from './constants';
import { errText, RESTART_TAB_LABEL } from './tabMenu';
import { modelBadge, type TabModel } from '../../../shared/tabModel';
import { modelFields } from './modelChoice';
import { trackedConversationId } from './tabInfoText';

/** Defined in tabMenu.ts (no stores there); kept exported here for its importers. */
export { RESTART_TAB_LABEL };

/**
 * What a tab's menu does — closing, 세션 닫기, 다시 시작, renaming, pinning,
 * the folder and the path — written once for the 가로탭 and 세로탭 menus
 * (components/TabMenu.svelte), and for the 실행 중인 세션 panel, which reaches
 * tabs in any pane. What differs per screen comes in as an argument or a
 * callback. The actions that throw on failure leave the notice to the caller;
 * rename, pin and 다시 시작 report their own (they have several callers).
 */

/** After a failed restart: the daemon keeps the old tab as a faded
 *  placeholder that restores on click; the pane goes on to a live one. If `sid` is `paneId`'s active tab and no longer
 *  running, show another running tab of the pane, or none (the pane's usual
 *  "pick a tab" prompt). Reads sessionsStore, so refresh it first. */
export function leaveStoppedActive(paneId: PaneId, sid: string): void {
  if (layoutStore.getActive(paneId) !== sid) return;
  const status = (id: string | null): string | undefined =>
    sessionsStore.sessions.find((x) => x.id === id)?.status;
  if (status(sid) === 'running') return;
  const next = layoutStore.nextActiveAfterClose(paneId, sid);
  layoutStore.setActive(paneId, status(next) === 'running' ? next : null);
}

/** A tab the pane may move to by itself: running, or closed on purpose. One
 *  that was only cut off by an app quit would be reopened at the next start
 *  for being the active tab, though it was never picked. */
function canShow(s: SessionRow): boolean {
  return s.status === 'running' || staysClosed(s);
}

/** If `s` was its pane's active tab, show the tab used before it — a running
 *  one first — or, when only closed tabs are left, the pane's prompt. The
 *  active tab is also what the next start reopens (startupTabs.ts), so a
 *  closed tab picked here would come back running though it was never on
 *  screen (VM 16(c), v3.5.53). */
function moveActiveAway(s: SessionRow): void {
  const pane = s.paneId as PaneId | null;
  if (pane && layoutStore.getActive(pane) === s.id) {
    layoutStore.setActive(pane, layoutStore.nextActiveAfterClose(pane, s.id, canShow));
  }
}

/** 탭 닫기: end the session and remove the tab (reopenable from 닫은 탭). */
export async function closeTab(s: SessionRow): Promise<void> {
  // It may have been closed (유휴 탭 자동 종료) while the close dialog was open: there is no
  // process left to end, only the tab to remove (a kill would do nothing).
  const current = sessionsStore.sessions.find((x) => x.id === s.id);
  if (current?.status === 'orphaned') { await discardTab(current); return; }
  if (s.paneId) {
    // The id of the row as it is now (a /clear changes it), when it is one.
    const conversation = trackedConversationId(current?.cliSessionId ?? s.cliSessionId);
    closedTabsStore.push({
      tool: s.tool, name: s.tabLabel ?? s.tool, label: s.tabLabel ?? s.tool,
      cwd: s.cwd, paneId: s.paneId, ...modelFields(s),
      ...(conversation ? { cliSessionId: conversation } : {}),
    });
  }
  await sessionsStore.kill(s.id);
  activityStore.forget(s.id);
  moveActiveAway(s);
}

/** 세션 닫기: end the process but keep the tab; clicking it resumes the
 *  conversation (--continue). */
export async function suspendTab(s: SessionRow): Promise<void> {
  await sessionsStore.suspend(s.id);
  moveActiveAway(s);
}

/** 세션 닫기 안내 applies to these tabs (the CLIs that keep a conversation). */
export function wantsHandoffHint(s: Pick<SessionRow, 'tool'>): boolean {
  return s.tool === 'claude' || s.tool === 'codex';
}

/** Before 세션 닫기: reopening continues the tab's conversation, so a
 *  long one comes back whole. A /clear alone isn't enough — the app picks up
 *  the new conversation's id only after a piece of work in it
 *  (daemon conversationTracker), hence the message after it. */
export const HANDOFF_HINT =
  '이어서 할 일이 남았다면 닫기 전에 인계 메모(docs/handoff.md)에 적혀 있는지 확인하고, /clear(Codex는 /new) 뒤 한 마디(예: "handoff 읽어줘")를 보내 두세요. 그래야 다시 열 때 지난 긴 대화 대신 새 대화로 이어집니다.';

/** 세션 닫기's question on a Claude·Codex tab. */
export function suspendTabMessage(s: SessionRow): string {
  return `'${s.tabLabel ?? TOOL_LABELS[s.tool]}' 세션을 닫을까요? CLI를 끝내 메모리를 돌려받고 탭은 남깁니다. 다시 열면 대화를 이어서 시작합니다.\n\n${HANDOFF_HINT}`;
}

/** Closing a tab with no process : it is only removed, so no
 *  question first. If it was on display, show the tab used before it when
 *  the pane may move to that one (canShow), else the pane's prompt. */
export async function discardTab(s: SessionRow): Promise<void> {
  await removeTab(s);
  moveActiveAway(s);
}

/** Remove a tab with no process and leave the pane's active
 *  tab alone — the 세로탭 menu's way; discardTab also moves it. */
export async function removeTab(s: Pick<SessionRow, 'id'>): Promise<void> {
  await sessionsStore.discardRestore(s.id);
  activityStore.forget(s.id);
}

/** 탭 닫기's question for a running tab. */
export function closeTabMessage(s: SessionRow): string {
  return `'${s.tabLabel ?? TOOL_LABELS[s.tool]}' 탭을 종료하시겠습니까? 실행 중인 ${TOOL_LABELS[s.tool]} 세션이 종료됩니다.`;
}

/** 폴더 열기: open the tab's folder in the file manager. Throws on failure. */
export async function openTabFolder(sid: string): Promise<void> {
  await sessionsStore.openFolder(sid);
  toastStore.show('폴더를 열었습니다.');
}

/** 경로 복사: the tab's folder path to the clipboard. Throws on failure. */
export async function copyTabPath(s: Pick<SessionRow, 'cwd'>): Promise<void> {
  await navigator.clipboard.writeText(s.cwd);
  toastStore.show(`경로를 복사했습니다: ${s.cwd}`);
}

/** 이름 변경 — the menu's and the tab's own edit. A blank name is ignored;
 *  a failure is reported here. */
export async function renameTab(sid: string, next: string): Promise<void> {
  const label = next.trim();
  if (!label) return;
  try { await sessionsStore.rename(sid, label); }
  catch (err) { toastStore.show(`이름 변경 실패: ${errText(err)}`); }
}

/** 고정 / 고정 해제 — the menu's and the tab's 📌. A failure is reported here. */
export async function togglePin(s: Pick<SessionRow, 'id' | 'pinnedAt'>): Promise<void> {
  try { await sessionsStore.setPinned(s.id, s.pinnedAt == null); }
  catch (err) { toastStore.show(`고정 변경 실패: ${errText(err)}`); }
}

/** 실행 중인 세션 › 세션 닫힘: the closed tabs, the most recently closed first. */
export function closedSessions(sessions: readonly SessionRow[]): SessionRow[] {
  const at = (s: SessionRow): number => s.standbyAt ?? s.closedAt ?? 0;
  return sessions.filter(isClosed).sort((a, b) => at(b) - at(a));
}

/** 탭 다시 시작's confirmation. What it continues: the tab's own
 *  conversation when the app knows its id (claude/codex), else the
 *  folder's newest one (--continue). */
export function restartTabMessage(s: SessionRow): string {
  const tool = TOOL_LABELS[s.tool];
  const own = (s.tool === 'claude' || s.tool === 'codex') && !!s.cliSessionId;
  return `'${s.tabLabel ?? tool}' 탭을 다시 시작할까요? 지금 실행 중인 ${tool}을(를) 끝내고 같은 폴더에서 새로 시작합니다. `
    + (own ? '(이 탭의 대화로 이어집니다.)' : '(이전 대화는 가능한 경우 --continue로 이어집니다.)');
}

/** 탭 다시 시작: end the tab's CLI and start it again in the same folder and
 *  place (pane, group slot), on the same conversation where it can. Returns
 *  the new tab's id. Throws on failure — a ToolUpdatingError before anything
 *  was stopped; otherwise the old tab stays as a faded placeholder. */
export function restartTab(s: SessionRow, dim: { cols: number; rows: number }): Promise<string> {
  return sessionsStore.restart(s.id, dim, { yoloMode: settingsStore.yoloMode });
}

export function restartFailedText(err: unknown): string {
  return `${RESTART_TAB_LABEL} 실패: ${errText(err)}`;
}

/** What differs between screens when a tab is restarted. */
export interface RestartPlace {
  /** The tab's terminal size, measured once the question is answered. */
  dims(): { cols: number; rows: number };
  /** The new tab is up: show it (it takes the old one's place). */
  started(newId: string): void;
  /** The restart failed after the old tab was stopped (it stays as a faded
   *  placeholder): show something else if the screen needs to. */
  stopped?: (() => void) | undefined;
  /** Look again that the tab still runs before restarting it. */
  recheckRunning?: boolean | undefined;
  /** Read the tab list again even when the restart was refused before
   *  anything stopped (the CLI is being updated). */
  refreshWhenRefused?: boolean | undefined;
}

/** 탭 다시 시작, once confirmed: restart tab `sid` and report a failure. */
export async function restartTabWithNotice(sid: string, where: RestartPlace): Promise<void> {
  const s = sessionsStore.sessions.find((x) => x.id === sid);
  if (!s) return;
  if (where.recheckRunning && s.status !== 'running') return;
  try {
    where.started(await restartTab(s, where.dims()));
  } catch (err) {
    toastStore.show(restartFailedText(err));
    // Refused before anything was stopped: the tab is still running.
    const refused = err instanceof ToolUpdatingError;
    if (refused && !where.refreshWhenRefused) return;
    await sessionsStore.refresh().catch(() => { /* next sessions-changed refreshes */ });
    if (!refused) where.stopped?.();
  }
}

/** 이 CLI 기본모델 변경's question for a running tab: the CLI is ended and started
 *  again on the new choice, like 탭 다시 시작. */
export function changeModelMessage(s: SessionRow, tm: TabModel): string {
  const tool = TOOL_LABELS[s.tool];
  const own = (s.tool === 'claude' || s.tool === 'codex') && !!s.cliSessionId;
  const tail = s.tool === 'opencode' ? '(OpenCode는 이전 대화를 잇지 못하고 새 대화로 시작합니다.)'
    : own ? '(이 탭의 대화로 이어집니다.)' : '(이전 대화는 가능한 경우 --continue로 이어집니다.)';
  return `'${s.tabLabel ?? tool}' 탭을 ${modelBadge(tm) ?? 'CLI 기본값'}(으)로 바꿔 다시 시작할까요? `
    + `지금 실행 중인 ${tool}을(를) 끝내고 같은 폴더에서 새로 시작합니다. ${tail}`;
}

export function changeModelFailedText(err: unknown): string {
  // The tab was already restarted with other values (a second change sent
  // before the first one's new tab was known).
  if (err instanceof HttpError && err.status === 409 && err.message === 'tab-replaced') {
    return '이 CLI 기본모델 변경 실패: 탭이 이미 다른 값으로 다시 시작되었습니다. 탭을 확인한 뒤 다시 바꿔 주세요.';
  }
  return `이 CLI 기본모델 변경 실패: ${errText(err)}`;
}

/** 이 CLI 기본모델 변경, once chosen (and confirmed, for a running tab): the daemon
 *  restarts a running tab on its conversation (a new id: `started`, as after
 *  탭 다시 시작) and only saves the values of one with no process (same id:
 *  nothing to show). Failures are reported here, as restartTabWithNotice does. */
export async function changeTabModelWithNotice(sid: string, tm: TabModel, where: RestartPlace): Promise<void> {
  const s = sessionsStore.sessions.find((x) => x.id === sid);
  if (!s) return;
  const wasRunning = s.status === 'running';
  try {
    const { cols, rows } = where.dims();
    const newId = await sessionsStore.setModel(sid, { model: tm.model, effort: tm.effort, cols, rows });
    if (newId !== sid) where.started(newId);
  } catch (err) {
    toastStore.show(changeModelFailedText(err));
    // Refused before anything was stopped: the tab is still running.
    const refused = err instanceof ToolUpdatingError;
    if (refused && !where.refreshWhenRefused) return;
    await sessionsStore.refresh().catch(() => { /* next sessions-changed refreshes */ });
    // A tab that had no process was never stopped by this: nothing to leave.
    if (!refused && wasRunning) where.stopped?.();
  }
}

/** Show `s` in its pane. False when that pane isn't on screen. */
export function focusTab(s: SessionRow): boolean {
  // 세로탭 그룹: switch to the screen the tab is on and focus its slot.
  if (settingsStore.screenStyle === 'groups') return groupsStore.showSession(s.id);
  const pane = s.paneId as PaneId | null;
  if (!pane || !layoutStore.panes().includes(pane)) return false;
  if (layoutStore.maximizedPaneId && layoutStore.maximizedPaneId !== pane) layoutStore.maximizedPaneId = pane;
  layoutStore.setActive(pane, s.id);
  layoutStore.setFocused(pane);
  return true;
}
