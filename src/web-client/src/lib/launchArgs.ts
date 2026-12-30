import { historyStore } from './stores/historyStore.svelte';
import { layoutStore, type PaneId } from './stores/layoutStore.svelte';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { toastStore } from './stores/toastStore.svelte';
import { groupsStore } from './stores/groupsStore.svelte';
import { launchTarget, slotPaneId, visibleIds } from './groups/groupModel';
import { paneCellDimensions, paneDimensionsById } from './terminal/measure';
import { TOOL_LABELS, isRetiredTool } from './constants';
import { staysClosed, type SessionRow } from './api/types';
import { pickStartupTabs } from './startupTabs';

/**
 * Start-up work of the main screen: the Electron host's `--cwd/--tool`
 * launch arguments (right-click "AI Explorer → <tool>") and the auto-restore
 * of the tabs that were open when the app closed. Moved out of
 * MainScreen.svelte; everything here reads the store singletons, and the one
 * piece of the component's own state it needs (`shownAtQuit`) is a parameter.
 */

export interface LaunchArgs { cwd: string | null; tool: string | null }

// ─── Electron host: right-click "AI Explorer → <tool>" handler ────────
// The desktop shell forwards `--cwd <path> --tool <tool>` via the Electron
// singleInstance bridge → preload.onInitArgs → here. Open a new tab in
// the pane assigned to that tool (fallback: first non-empty assignment,
// then pane-top-left).

export async function handleLaunchArgs(args: LaunchArgs): Promise<void> {
  if (!args.cwd && !args.tool) return;
  // `aie shell`, or an Explorer "Opencode" entry an older install left
  // behind, on an AI-only install: say so instead of a failed tab.
  if (args.tool && isRetiredTool(args.tool)) {
    const name = (TOOL_LABELS as Record<string, string>)[args.tool] ?? args.tool;
    toastStore.show(`이 설치에서는 ${name} 탭을 열 수 없습니다. Claude·Codex·Antigravity를 사용해 주세요.`);
    return;
  }
  if (settingsStore.screenStyle === 'groups') { await handleLaunchArgsGroups(args); return; }
  const tool = args.tool ?? Object.values(settingsStore.paneAssignments).find(Boolean) ?? 'codex';
  // Resolve to a pane that exists in the CURRENT layout. The assignments
  // map is keyed by four-pane slot ids — in single/two-pane layouts those
  // aren't real panes, and a session created on a nonexistent pane renders
  // nowhere (window focuses, no tab appears — the right-click-open field
  // report). toolForPane maps each real pane to its assignment slot.
  // free 모드: pane에 도구 할당이 없으므로 포커스된 pane(현 레이아웃에
  // 존재할 때) → 첫 pane 순으로 연다.
  const panes = layoutStore.panes();
  const paneId = (settingsStore.paneMode === 'free'
    ? ((layoutStore.focusedPaneId && (panes as readonly string[]).includes(layoutStore.focusedPaneId)
        ? layoutStore.focusedPaneId : panes[0]) ?? 'pane-top-left')
    : (panes.find((p) => settingsStore.toolForPane(p) === tool)
        ?? panes[0]
        ?? 'pane-top-left')) as PaneId;
  // Dedupe: right-clicking the same folder repeatedly must focus the
  // existing tab, not stack an indistinguishable twin each time. Field
  // report: 6 identical "demo.aeas3" sessions piled up because every new
  // tab looked exactly like the already-active one (same label, same
  // resumed conversation), so each click seemed to do nothing.
  if (args.cwd) {
    const wanted = args.cwd.toLowerCase();
    // A stored paneId can reference a pane the current layout doesn't have
    // (e.g. pane-left after switching two → four). Those tabs render
    // nowhere, so rehome to the resolved pane before activating.
    const visiblePane = (p: string | null | undefined): PaneId =>
      (p && (layoutStore.panes() as readonly string[]).includes(p) ? p : paneId) as PaneId;

    const running = sessionsStore.sessions.find((s) =>
      s.tool === tool && s.status === 'running' && s.cwd?.toLowerCase() === wanted);
    if (running) {
      const target = visiblePane(running.paneId);
      try {
        if (running.paneId !== target) await sessionsStore.movePane(running.id, target);
        layoutStore.show(target, running.id);
        return;
      } catch { /* move failed — fall through to a fresh create */ }
    }
    const orphaned = sessionsStore.sessions.find((s) =>
      s.tool === tool && s.status === 'orphaned' && s.cwd?.toLowerCase() === wanted);
    if (orphaned) {
      try {
        const target = visiblePane(orphaned.paneId);
        const newId = await sessionsStore.acceptRestore(orphaned.id, measurePane(target), {
          yoloMode: settingsStore.yoloMode,
        });
        if (orphaned.paneId !== target) await sessionsStore.movePane(newId, target);
        layoutStore.show(target, newId);
        return;
      } catch {
        // Restore failed (stale orphan) — fall through to a fresh create.
      }
    }
  }
  const tabName = args.cwd ? args.cwd.split(/[/\\]/).filter(Boolean).pop() ?? '새 탭' : '새 탭';
  const cwd = args.cwd ?? '.';
  const dim = measurePane(paneId);
  try {
    const id = await sessionsStore.create({
      tool: tool as never,
      cwd,
      cols: dim.cols,
      rows: dim.rows,
      paneId,
      tabLabel: tabName,
      // Existing folder + recents convention: resume the prior CLI
      // conversation in this cwd if there is one. shellResolver wraps
      // it in (resumeCmd || bareCmd) so a brand-new cwd lands cleanly.
      resume: true,
      yoloMode: settingsStore.yoloMode,
    });
    await historyStore.add(tool as never, tabName, cwd);
    layoutStore.show(paneId, id);
  } catch (err) {
    toastStore.show(`'${tabName}' 탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * For each pane with no active tab yet, bring back the tab it showed when
 * the app closed (pickStartupTabs): one closed on purpose stays
 * closed (its last screen; a key reopens it), others restored as the active tab. No record, or that tab can't
 * be opened: the pane shows none. Restored one by one because spawning two
 * Claude CLIs in parallel can race on ~/.claude.json writes.
 */
export async function autoRestoreOrphans(shownAtQuit: ReadonlyMap<string, string>): Promise<void> {
  const { restore, rest } = pickStartupTabs(sessionsStore.sessions, shownAtQuit,
    (p) => layoutStore.getActive(p as PaneId) !== null);
  for (const s of rest) layoutStore.setActive(s.paneId as PaneId, s.id);
  for (const s of restore) {
    const paneId = s.paneId as PaneId;
    const dim = measurePane(paneId);
    try {
      const newId = await sessionsStore.acceptRestore(s.id, dim, {
        yoloMode: settingsStore.yoloMode,
      });
      layoutStore.setActive(paneId, newId);
    } catch (err) {
      toastStore.show(`'${s.tabLabel ?? s.tool}' 자동 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function measurePane(paneId: PaneId): { cols: number; rows: number } {
  return paneDimensionsById(paneId);
}

// ─── 세로탭 그룹 ───────────────────────────────────────────────────────

function measureSlot(sid: string): { cols: number; rows: number } {
  return paneCellDimensions(document.querySelector(`[data-session-slot="${CSS.escape(sid)}"]`) as HTMLElement | null);
}

/** Startup in 세로탭 그룹: reopen the suspended tabs of the screen being
 *  shown (sequentially — parallel claude spawns race on ~/.claude.json). */

export async function autoRestoreGroupScreen(): Promise<void> {
  // Read the screen kind BEFORE restoring: a lone 미배치 tab's screen is
  // keyed by its id, which the restore replaces — afterwards the screen
  // has already fallen back to the first group.
  const loneTab = groupsStore.screen?.kind === 'tab';
  const ids = visibleIds(groupsStore.screen, groupsStore.arrangement);
  for (const id of ids) {
    const s = sessionsStore.sessions.find((x) => x.id === id);
    // One closed on purpose stays closed (its slot offers 다시 열기).
    if (!s || s.status !== 'orphaned' || staysClosed(s)) continue;
    try {
      const newId = await sessionsStore.acceptRestore(s.id, measureSlot(s.id), { yoloMode: settingsStore.yoloMode });
      if (loneTab) groupsStore.showSession(newId);
    } catch (err) {
      toastStore.show(`'${s.tabLabel ?? s.tool}' 자동 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** aie / 탐색기 우클릭 in 세로탭 그룹: an open tab for that folder is shown
 *  where it is; otherwise the new tab takes the current group's focused (or
 *  first) empty slot, else opens as a lone 미배치 tab. */
async function handleLaunchArgsGroups(args: LaunchArgs): Promise<void> {
  const tool = args.tool ?? Object.values(settingsStore.paneAssignments).find(Boolean) ?? 'codex';
  if (args.cwd) {
    const wanted = args.cwd.toLowerCase();
    const same = (st: string): SessionRow | undefined => sessionsStore.sessions.find((s) =>
      s.tool === tool && s.status === st && s.cwd?.toLowerCase() === wanted);
    const running = same('running');
    if (running) { groupsStore.showSession(running.id); return; }
    const orphaned = same('orphaned');
    if (orphaned) {
      try {
        const newId = await sessionsStore.acceptRestore(orphaned.id, measureSlot(orphaned.id), { yoloMode: settingsStore.yoloMode });
        groupsStore.showSession(newId);
        return;
      } catch { /* stale orphan — fall through to a fresh tab */ }
    }
  }
  const target = launchTarget(groupsStore.sorted, groupsStore.arrangement, groupsStore.screen, groupsStore.focusedSlot);
  const layout = target ? groupsStore.group(target.groupId)?.layout ?? null : null;
  const tabName = args.cwd ? args.cwd.split(/[/\\]/).filter(Boolean).pop() ?? '새 탭' : '새 탭';
  const cwd = args.cwd ?? '.';
  const dim = paneCellDimensions(document.querySelector('.screen.shown .slot') as HTMLElement | null);
  try {
    const id = await sessionsStore.create({
      tool: tool as never, cwd, cols: dim.cols, rows: dim.rows, tabLabel: tabName,
      paneId: target && layout ? slotPaneId(layout, target.slot) : 'pane-top-left',
      groupId: target?.groupId ?? null,
      groupSlot: target?.slot ?? null,
      resume: true,
      yoloMode: settingsStore.yoloMode,
    });
    await historyStore.add(tool as never, tabName, cwd);
    groupsStore.showSession(id);
  } catch (err) {
    toastStore.show(`'${tabName}' 탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
}
