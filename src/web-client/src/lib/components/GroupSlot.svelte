<script lang="ts">
  import { onDestroy } from 'svelte';
  import TerminalView from './TerminalView.svelte';
  import TabLauncher from './TabLauncher.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { tabNoteStore, noteButtonTitle } from '../stores/tabNoteStore.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import { tabTooltip } from '../tabInfoText';
  import { modelBadge } from '../../../../shared/tabModel';
  import { menuBelowButton } from '../tabMenu';
  import { groupUi } from '../groups/groupUi.svelte';
  import { groupDrag } from '../groups/groupDrag.svelte';
  import { slotPaneId, type DropTarget, type GroupLayout } from '../groups/groupModel';
  import { getInstance } from '../terminal/instanceRegistry';
  import { paneCellDimensions } from '../terminal/measure';
  import { SlotResizer } from '../terminal/slotResizer';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { isStandby, type SessionRow } from '../api/types';
  import ClosedScreen from './ClosedScreen.svelte';
  import { standbyFocus } from '../stores/standbyFocus.svelte';

  /** One 세로탭 그룹 slot: a slim header and exactly one tab (or the new-tab
   *  buttons when empty). Also used alone for a 미배치 tab's screen. */
  let { session, groupId, layout, slot, current, maximizable = false }: {
    session: SessionRow | null;
    /** null = a lone 미배치 tab's screen. */
    groupId: string | null;
    layout: GroupLayout | null;
    slot: number;
    /** This slot's screen is the one shown. */
    current: boolean;
    maximizable?: boolean;
  } = $props();

  const SLOT_MARKS = ['①', '②', '③', '④'];
  let el: HTMLElement | undefined = $state(undefined);
  let launcher: TabLauncher | undefined = $state(undefined);
  let restoring = $state(false);

  const running = $derived(session?.status === 'running' && !groupsStore.parked.has(session.id) ? session : null);
  const focused = $derived(current && (groupId === null || groupsStore.focusedSlot === slot));
  const maximized = $derived(groupId !== null && groupsStore.maximizedSlot === slot);
  // Same rule as the pane tab bar: CLI 모드 gives each position its CLI
  // (slot ① = 왼쪽 위 …), Free 모드 picks one in the menu.
  const paneTool = $derived(
    settingsStore.paneMode === 'free' || !layout ? null : settingsStore.toolForPane(slotPaneId(layout, slot)),
  );
  const target = $derived(groupId && layout ? { groupId, slot, layout } : null);

  // ─── 끌어 놓기: a tab dropped here takes this slot; the header drags this tab ──
  const dropTarget = $derived<DropTarget | null>(groupId ? { kind: 'slot', groupId, slot } : null);
  const dropSpot = $derived.by(() => {
    const o = groupDrag.over;
    return o && o.where === 'screen' && o.target.kind === 'slot' && o.target.groupId === groupId && o.target.slot === slot ? o : null;
  });
  function onDragOver(e: DragEvent): void {
    if (dropTarget && groupDrag.item?.kind === 'tab') groupDrag.hover(e, dropTarget, 'screen');
  }
  function onDrop(e: DragEvent): void {
    if (dropTarget && groupDrag.item?.kind === 'tab') void groupDrag.drop(e, dropTarget);
  }
  function onHeadDragStart(e: DragEvent): void {
    if (!session) { e.preventDefault(); return; }
    groupDrag.start(e, { kind: 'tab', sid: session.id }, session.tabLabel ?? TOOL_LABELS[session.tool]);
  }

  function measure(): { cols: number; rows: number } {
    return paneCellDimensions(el);
  }

  // ─── PTY sizing ────────────────────────────────────────────────────────
  const resizer = new SlotResizer(() => el, () => running?.id ?? null);
  $effect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => resizer.schedule());
    ro.observe(el);
    return () => ro.disconnect();
  });
  $effect(() => {
    void running?.id; void current;
    resizer.schedule();
  });
  onDestroy(() => resizer.dispose());

  // Focused slot on the shown screen → keyboard into its terminal. Goes
  // through TerminalInstance.focus() (the IME proxy), never xterm's textarea.
  // Not while a group name is being typed in the 세로탭: a terminal mounting
  // (or a sessions refresh) must not pull the keyboard out of that field.
  // When the edit ends this runs again and hands the keyboard back here.
  $effect(() => {
    if (!focused || !running || groupUi.renaming) return;
    getInstance(running.id)?.focus();
  });

  function onMouseDown(): void {
    if (groupId !== null) groupsStore.focusSlot(slot);
  }

  /** 최대화/원래 크기로 (button or header double-click). The click took the
   *  keyboard to the button (or nowhere); give it back to this slot's tab so
   *  typing goes on without another click. The mousedown already made this
   *  the focused slot, which is the one a 대기 screen hands focus to. */
  function toggleMaximize(): void {
    groupsStore.toggleMaximize(slot);
    keyboardToSlot();
  }

  /** A window opened from this slot (the folder picker, 같은 탭 window) was
   *  cancelled: the keyboard goes back to this slot's tab. */
  function keyboardToSlot(): void {
    const a = document.activeElement as HTMLElement | null;
    if (a && el?.contains(a) && !a.matches('input, textarea')) a.blur();
    if (!session) return;
    if (running) getInstance(session.id)?.focus();
    else if (isStandby(session)) standbyFocus.request();
  }

  function openTabMenu(e: MouseEvent): void {
    if (!session) return;
    e.preventDefault();
    e.stopPropagation();
    groupUi.open({ kind: 'tab', sid: session.id, x: e.clientX, y: e.clientY });
  }

  function openTabMenuFromButton(e: MouseEvent): void {
    if (!session) return;
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    groupUi.open({ kind: 'tab', sid: session.id, ...menuBelowButton(r, 180, 2) });
  }

  function openLauncher(e: MouseEvent): void {
    e.stopPropagation();
    launcher?.openMenuBelow((e.currentTarget as HTMLElement).getBoundingClientRect());
  }

  // ─── 닫힌 세션·대기: the last screen behind "다시 열기" (ClosedScreen) ──
  // Only the screen being shown reads its picture (hidden screens stay mounted).
  const closedShown = $derived(current && session?.status === 'orphaned' && !groupsStore.parked.has(session.id));

  async function restore(): Promise<void> {
    if (!session || session.status !== 'orphaned' || restoring) return;
    restoring = true;
    try {
      const newId = await sessionsStore.acceptRestore(session.id, measure(), { yoloMode: settingsStore.yoloMode });
      groupsStore.showSession(newId);
    } catch (err) {
      toastStore.show(`'${session.tabLabel ?? session.tool}' 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      restoring = false;
    }
  }
</script>

<section
  class="slot"
  class:focused={focused && groupId !== null && !maximized}
  bind:this={el}
  data-session-slot={session?.id ?? ''}
  onmousedown={onMouseDown}
  ondragover={onDragOver}
  ondragleave={(e) => groupDrag.leave(e)}
  ondrop={onDrop}
  role="region"
  aria-label={session ? `${SLOT_MARKS[slot] ?? ''} ${session.tabLabel ?? TOOL_LABELS[session.tool]}` : `${SLOT_MARKS[slot] ?? ''} 빈 영역`}
>
  <!-- `tab-row` lets measure.ts subtract this header from the terminal height. -->
  <header class="tab-row slot-head" class:grab={!!session} draggable={!!session}
          title={session ? '끌어서 다른 영역이나 세로탭으로 옮길 수 있습니다' : undefined}
          ondragstart={onHeadDragStart} ondragend={() => groupDrag.end()}
          onmouseenter={() => { if (session) tabInfoStore.hover(session); }}
          onmouseleave={() => tabInfoStore.leave()}
          oncontextmenu={openTabMenu} ondblclick={() => { if (maximizable) toggleMaximize(); }}>
    {#if groupId !== null}<span class="mark">{SLOT_MARKS[slot]}</span>{/if}
    {#if session}
      <span class="bar" style:background={TOOL_COLORS[session.tool]}></span>
      <!-- The header's mouseleave cancels this too (the name sits inside it). -->
      <span class="name" role="presentation" onmouseenter={() => tabInfoStore.hover(session)}
            title={tabTooltip(session.tabLabel ?? TOOL_LABELS[session.tool], tabInfoStore.peek(session.id, session.cliSessionId))}>{session.tabLabel ?? TOOL_LABELS[session.tool]}</span>
      {#if modelBadge(session)}{@const badge = modelBadge(session)}<span class="model-badge" title={`모델: ${badge}`}>{badge}</span>{/if}
      <span class="tool">{TOOL_LABELS[session.tool]}</span>
      <span class="cwd" title={session.cwd}>{session.cwd}</span>
      {#if isStandby(session)}<span class="state standby" title="대기 중 · 키를 누르면 같은 대화로 이어서 시작">대기</span>
      {:else if session.status === 'orphaned'}<span class="state">세션 닫힘</span>{/if}
      <span class="spacer"></span>
      <button class="icon note" class:has={!!session.tabNote} title={noteButtonTitle(session.tabNote)}
        aria-label={session.tabNote ? '메모 보기' : '메모 쓰기'}
        onclick={(e) => { e.stopPropagation(); tabNoteStore.open(session.id); }}>✎</button>
      {#if maximizable}
        <button class="icon" title={maximized ? '원래 크기로' : '최대화'} aria-label={maximized ? '원래 크기로' : '최대화'}
          onclick={(e) => { e.stopPropagation(); toggleMaximize(); }}>{maximized ? '❐' : '□'}</button>
      {/if}
      <button class="icon" title="탭 메뉴" aria-label="탭 메뉴" onclick={openTabMenuFromButton}>⋯</button>
    {:else}
      <span class="name dim">빈 영역</span>
      <span class="spacer"></span>
    {/if}
  </header>

  <div class="body">
    {#if running}
      {#each [running] as s (s.id)}
        <div class="term"><TerminalView sid={s.id} takesKeyboard={() => focused && !groupUi.renaming} /></div>
      {/each}
    {:else if session && groupsStore.parked.has(session.id)}
      <div class="placeholder"><p class="ph-title">옮기는 중…</p></div>
    {:else if session}
      <ClosedScreen {session} show={closedShown} {measure} busy={restoring}
                    keyed={focused && !groupUi.renaming} onreopen={() => void restore()} />
    {:else}
      <div class="placeholder">
        <div class="ph">
          <p class="ph-title">이 영역에 열린 탭이 없습니다.</p>
          <div class="ph-actions">
            {#if paneTool}
              <button class="ph-primary" onclick={(e) => { e.stopPropagation(); launcher?.openExistingFolder(); }}>📁 기존 폴더 열기…</button>
              <button onclick={openLauncher}>＋ 새 탭 메뉴</button>
            {:else}
              <button class="ph-primary" onclick={openLauncher}>＋ 새 탭 열기</button>
            {/if}
          </div>
          <p class="ph-hint">세로탭이나 다른 영역의 탭을 끌어다 여기에 놓을 수도 있습니다.</p>
        </div>
      </div>
    {/if}
    {#if dropSpot}
      <div class="drop-overlay" class:ok={dropSpot.ok}><span>{groupDrag.hint}</span></div>
    {/if}
  </div>
</section>

<TabLauncher bind:this={launcher} {paneTool} {target} {measure} onEscape={keyboardToSlot} />

<style>
  .slot {
    position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column;
    background: #1e1e1e; border: 1px solid #2a2a2a;
  }
  .slot.focused { border-color: #3a64a8; }
  .slot-head {
    display: flex; align-items: center; gap: 6px; height: 24px; flex-shrink: 0;
    padding: 0 4px 0 8px; background: #252526; border-bottom: 1px solid #2f2f2f;
    font-size: 0.78rem; color: #bbb; min-width: 0; user-select: none;
  }
  .slot.focused .slot-head { background: #2a2d33; }
  .mark { color: #888; flex-shrink: 0; }
  .bar { width: 3px; height: 13px; border-radius: 2px; flex-shrink: 0; }
  .name { color: #e0e0e0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 40%; flex-shrink: 0; }
  .name.dim { color: #777; }
  .tool { color: #888; flex-shrink: 0; }
  /* 모델·effort (opus·high): small after the name; a long one is cut with …. */
  .model-badge { color: #8a8a8a; font-size: 0.7rem; min-width: 0; max-width: 9em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cwd {
    color: #6f6f6f; font-family: Consolas, monospace; font-size: 0.72rem; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; min-width: 0; direction: rtl; text-align: left;
  }
  .state { color: #d7a64a; flex-shrink: 0; }
  .state.standby { color: #8fb3e8; }
  .spacer { flex: 1; }
  .icon {
    background: none; border: 0; color: #999; cursor: pointer; width: 22px; height: 20px; border-radius: 3px;
    font-size: 0.85rem; line-height: 1; flex-shrink: 0;
  }
  .icon:hover { background: #3a3a3a; color: #fff; }
  /* 탭 메모: faint without a note (still clickable), amber with one. */
  .icon.note { color: #777; opacity: 0.55; }
  .icon.note.has { color: #f0b84a; opacity: 1; }
  .icon.note:hover { opacity: 1; }
  .icon.note.has:hover { color: #ffcc66; }
  .body { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
  .term { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .placeholder { flex: 1; display: grid; place-items: center; color: #888; font-size: 0.9rem; overflow: auto; padding: 12px; }
  .ph { max-width: 440px; text-align: center; }
  .ph-title { margin: 0 0 12px; color: #aaa; }
  .ph-actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 12px; }
  .ph-actions button {
    padding: 6px 14px; border-radius: 4px; border: 1px solid #444; background: #2a2a2a; color: #ddd;
    cursor: pointer; font-size: 0.85rem;
  }
  .ph-actions button:hover { background: #333; color: #fff; }
  .ph-actions button:disabled { opacity: 0.6; cursor: default; }
  .ph-actions .ph-primary { background: #2b4f8a; border-color: #3a64a8; color: #fff; }
  .ph-actions .ph-primary:hover { background: #3361a8; }
  .ph-hint { margin: 6px 0 0; font-size: 0.78rem; line-height: 1.55; color: #7d7d7d; }
  .slot-head.grab { cursor: grab; }
  .drop-overlay {
    position: absolute; inset: 0; z-index: 6; display: grid; place-items: center; pointer-events: none;
    background: rgba(40, 40, 40, 0.55); border: 2px dashed #666; color: #bbb; font-size: 0.86rem;
  }
  .drop-overlay.ok { background: rgba(43, 79, 138, 0.35); border-color: #4a7fd0; color: #fff; }
  .drop-overlay span { max-width: 80%; padding: 6px 12px; border-radius: 4px; background: rgba(20, 20, 20, 0.75); text-align: center; }
</style>
