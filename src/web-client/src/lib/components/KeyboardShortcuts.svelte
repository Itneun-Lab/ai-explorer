<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { closedTabsStore, type ClosedTab } from '../stores/closedTabsStore.svelte';
  import { historyStore } from '../stores/historyStore.svelte';
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { paneDimensionsById, paneCellDimensions } from '../terminal/measure';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { modelFields } from '../modelChoice';
  import { findOpenForReopen } from '../twinTab';
  import { isStandby, type SessionRow } from '../api/types';
  import { launchTarget, screenOrder, slotCount, slotPaneId, stepScreen } from '../groups/groupModel';

  const groupMode = (): boolean => settingsStore.screenStyle === 'groups';

  /** 세로탭 그룹: Ctrl+Tab and friends step through screens in 세로탭 order
   *  (each slot holds one tab, so there is nothing to cycle inside it). */
  function cycleScreen(direction: 1 | -1): void {
    const next = stepScreen(screenOrder(groupsStore.sorted, groupsStore.arrangement), groupsStore.screen, direction);
    if (next) groupsStore.show(next);
  }

  /** 세로탭 그룹: Alt+1..4 focuses that slot of the group on screen. */
  function focusSlotByIndex(idx: number): void {
    const screen = groupsStore.screen;
    if (screen?.kind !== 'group') return;
    const g = groupsStore.group(screen.id);
    if (!g || idx >= slotCount(g.layout)) return;
    groupsStore.focusSlot(idx);
  }

  /** The closed tab's own conversation for the create request (see ClosedTab.cliSessionId). */
  const conversationField = (ct: ClosedTab): { conversationId?: string } =>
    ct.cliSessionId ? { conversationId: ct.cliSessionId } : {};

  /** The reopened tab in 최근 항목. The tab is up by now, so a failure here is
   *  not a failed reopen. */
  function noteRecent(ct: ClosedTab): void {
    historyStore.add(ct.tool, ct.name, ct.cwd).catch((err: unknown) => {
      console.warn('[reopen] recent list not saved:', err);
    });
  }

  /** Ctrl+Shift+T found the closed tab's conversation already open (or a tab that
   *  may be in it): move to that tab, as 새 탭 on an open folder does, and start
   *  no second process on the conversation. */
  async function goToOpen(s: SessionRow, ct: ClosedTab): Promise<void> {
    const label = s.tabLabel ?? s.tool;
    const restore = s.status === 'orphaned' && !isStandby(s);
    try {
      if (groupMode()) {
        const { cols, rows } = paneCellDimensions(document.querySelector('.screen.shown .slot') as HTMLElement | null);
        const id = restore ? await sessionsStore.acceptRestore(s.id, { cols, rows }, { yoloMode: settingsStore.yoloMode }) : s.id;
        groupsStore.showSession(id);
      } else {
        const pane = (s.paneId ?? ct.paneId) as PaneId;
        layoutStore.setFocused(pane);
        const id = restore
          ? await sessionsStore.acceptRestore(s.id, paneDimensionsById(pane), { yoloMode: settingsStore.yoloMode })
          : s.id;
        layoutStore.setActive(pane, id);
      }
    } catch (err) {
      closedTabsStore.putBack(ct);
      toastStore.show(`'${label}' 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toastStore.show(`'${label}'은(는) 이미 열려 있어 해당 탭으로 이동했습니다.`);
  }

  /** 세로탭 그룹 Ctrl+Shift+T: reopen into the current group's empty slot,
   *  else as a lone 미배치 tab. */
  async function reopenClosedInGroups(): Promise<void> {
    const ct = closedTabsStore.pop();
    if (!ct) return;
    const open = findOpenForReopen(sessionsStore.sessions, ct);
    if (open) { await goToOpen(open, ct); return; }
    const target = launchTarget(groupsStore.sorted, groupsStore.arrangement, groupsStore.screen, groupsStore.focusedSlot);
    const layout = target ? groupsStore.group(target.groupId)?.layout ?? null : null;
    let id: string;
    try {
      const { cols, rows } = paneCellDimensions(document.querySelector('.screen.shown .slot') as HTMLElement | null);
      id = await sessionsStore.create({
        tool: ct.tool, cwd: ct.cwd, cols, rows, tabLabel: ct.label, resume: true,
        yoloMode: settingsStore.yoloMode, ...modelFields(ct), ...conversationField(ct),
        paneId: target && layout ? slotPaneId(layout, target.slot) : ct.paneId,
        groupId: target?.groupId ?? null,
        groupSlot: target?.slot ?? null,
      });
    } catch (err) {
      closedTabsStore.putBack(ct);
      toastStore.show(`복원 실패: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    groupsStore.showSession(id);
    noteRecent(ct);
  }

  function isEditableTarget(t: EventTarget | null): boolean {
    if (!(t instanceof HTMLElement)) return false;
    // xterm renders an invisible <textarea class="xterm-helper-textarea"> inside
    // .terminal-container — that's its keystroke receiver, NOT a user-editable
    // form field. Treat anything under a terminal as non-editable so global
    // shortcuts (Alt+1..4 etc.) still fire while the terminal has focus.
    if (t.closest('.terminal-container')) return false;
    const tag = t.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || t.isContentEditable;
  }

  async function reopenClosed(): Promise<void> {
    if (groupMode()) { await reopenClosedInGroups(); return; }
    const ct = closedTabsStore.pop();
    if (!ct) return;
    const open = findOpenForReopen(sessionsStore.sessions, ct);
    if (open) { await goToOpen(open, ct); return; }
    let id: string;
    try {
      const { cols, rows } = paneDimensionsById(ct.paneId);
      id = await sessionsStore.create({
        tool: ct.tool, cwd: ct.cwd, cols, rows,
        paneId: ct.paneId, tabLabel: ct.label,
        // 닫은 탭 복원 = 그 탭의 대화를 이어받는 게 기대 동작.
        // resume:true 여야 claude --continue / codex resume --last가 붙는다.
        // (우클릭 진입·최근 항목 복원과 동일. 이게 빠져 새 대화로 떴다.)
        // 대화 번호를 알면 폴더의 최신 대화(같은 폴더 쌍둥이 탭의 대화일 수 있음)
        // 대신 그 번호로 이어받는다. 번호가 없던 옛 항목은 그대로 최신 대화.
        resume: true,
        yoloMode: settingsStore.yoloMode, ...modelFields(ct), ...conversationField(ct),
      });
    } catch (err) {
      closedTabsStore.putBack(ct);
      toastStore.show(`복원 실패: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    layoutStore.show(ct.paneId as PaneId, id);
    noteRecent(ct);
  }

  function focusPaneByIndex(idx: number): void {
    if (groupMode()) { focusSlotByIndex(idx); return; }
    const panes = layoutStore.panes();
    const target = panes[idx];
    if (!target) return;
    // Visually highlight the pane — Pane.svelte's $effect picks this up and
    // focuses the xterm textarea inside.
    layoutStore.setFocused(target);
    const sid = layoutStore.getActive(target);
    if (sid) layoutStore.setActive(target, sid);
  }

  /** The pane tab-navigation acts on: the focused pane, else the first pane
   *  with an active session, else the first pane. */
  function resolveActivePane(): PaneId | null {
    const panes = layoutStore.panes();
    if (panes.length === 0) return null;
    const focused = layoutStore.focusedPaneId;
    if (focused && panes.includes(focused)) return focused;
    for (const p of panes) if (layoutStore.getActive(p)) return p;
    return panes[0] ?? null;
  }

  /** Switch the active tab within the resolved pane. direction +1 = next,
   *  -1 = previous; wraps around. Tab order mirrors TabBar's
   *  `tabsInPane` (pinned first) so the cycle matches what the user sees. */
  function cycleTab(direction: 1 | -1): void {
    if (groupMode()) { cycleScreen(direction); return; }
    const pane = resolveActivePane();
    if (!pane) return;
    const tabs = sessionsStore.tabsInPane(pane);
    if (tabs.length < 2) return;
    const activeSid = layoutStore.getActive(pane);
    const currentIdx = tabs.findIndex((s) => s.id === activeSid);
    const len = tabs.length;
    const nextIdx = currentIdx < 0
      ? (direction > 0 ? 0 : len - 1)
      : (currentIdx + direction + len) % len;
    const next = tabs[nextIdx];
    if (!next) return;
    layoutStore.setFocused(pane);
    layoutStore.setActive(pane, next.id);
  }

  function handle(e: KeyboardEvent): void {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKey(e: KeyboardEvent): void {
    // A dialog is open (the 같은 탭 window, a confirm, …): the shortcuts are not
    // for the page behind it.
    if (document.querySelector('[aria-modal="true"]')) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.shiftKey && k === 't') { if (isEditableTarget(e.target)) return; handle(e); void reopenClosed(); return; }
      // No Ctrl+W here: in claude/codex/bash it deletes the previous word, and
      // taking it closed a tab (not even the focused one) with no confirm and
      // killed the work running in it. Tabs close from the tab bar / its menu.
      // Ctrl+Tab → next tab, Ctrl+Shift+Tab → previous tab (focused pane).
      if (k === 'tab') { if (isEditableTarget(e.target)) return; handle(e); cycleTab(e.shiftKey ? -1 : 1); return; }
    }
    // Alt+Shift+Left/Right → previous/next tab. Browser-safe alternative to
    // Ctrl+Tab, which some browsers reserve for their own tab strip.
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      if (k === 'arrowright') { if (isEditableTarget(e.target)) return; handle(e); cycleTab(1); return; }
      if (k === 'arrowleft') { if (isEditableTarget(e.target)) return; handle(e); cycleTab(-1); return; }
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const idx = ['1','2','3','4'].indexOf(e.key);
      if (idx >= 0) { if (isEditableTarget(e.target)) return; handle(e); focusPaneByIndex(idx); }
    }
  }

  // Capture phase so xterm's target-phase handler on its textarea sees the
  // event AFTER us — stopImmediatePropagation() above then prevents xterm
  // from forwarding e.g. "Alt+1" as an ESC sequence to the PTY.
  onMount(() => { window.addEventListener('keydown', onKey, { capture: true }); });
  onDestroy(() => { window.removeEventListener('keydown', onKey, { capture: true } as EventListenerOptions); });
</script>
