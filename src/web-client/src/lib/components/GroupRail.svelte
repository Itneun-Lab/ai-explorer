<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import GroupNameEditor from './GroupNameEditor.svelte';
  import GroupFolderIcon from './GroupFolderIcon.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { activityStore } from '../stores/activityStore.svelte';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import WorkMark from './WorkMark.svelte';
  import ScheduleMark from './ScheduleMark.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { groupUi } from '../groups/groupUi.svelte';
  import { groupDrag } from '../groups/groupDrag.svelte';
  import { locate, slotCount, type DropTarget, type TabGroup } from '../groups/groupModel';
  import { groupHex } from '../groups/groupColors';
  import { getInstance } from '../terminal/instanceRegistry';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { isStandby, type SessionRow } from '../api/types';
  import { standbyFocus } from '../stores/standbyFocus.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import { tabTooltip } from '../tabInfoText';

  /** Left 세로탭: groups (one screen each) with their slots indented below,
   *  then the 미배치 tabs. Visual language after tauri-lab's vertical tabs:
   *  rows drag onto slots/groups/미배치, group rows drag to reorder, and the
   *  whole rail folds to a thin edge strip that slides the list over the
   *  screen on hover (the screen itself never moves). */
  const SLOT_MARKS = ['①', '②', '③', '④'];
  const screen = $derived(groupsStore.screen);
  const ungrouped = $derived(groupsStore.arrangement.ungrouped);

  const label = (s: SessionRow): string => s.tabLabel ?? TOOL_LABELS[s.tool];
  /** A row's tooltip: name and folder, then the CLI conversation's title and id. */
  const rowTitle = (s: SessionRow): string => tabTooltip(`${label(s)} — ${s.cwd}`, tabInfoStore.peek(s.id, s.cliSessionId));
  const isGroupShown = (g: TabGroup): boolean => screen?.kind === 'group' && screen.id === g.id;
  const isTabShown = (s: SessionRow): boolean => screen?.kind === 'tab' && screen.id === s.id;
  const rowOf = (g: TabGroup): (SessionRow | null)[] => groupsStore.arrangement.slots.get(g.id) ?? [];
  const used = (g: TabGroup): number => rowOf(g).filter(Boolean).length;
  /** The blue new-output dot, for tabs without a work mark (not claude/codex). */
  const hasAct = (id: string): boolean => !workStateStore.tracked(id) && activityStore.has(id);
  const groupActivity = (g: TabGroup): boolean => rowOf(g).some((s) => !!s && (hasAct(s.id) || workStateStore.isUnseen(s.id)));
  const expanded = (g: TabGroup): boolean => !g.collapsed || groupDrag.peek.has(g.id);

  function openAdd(e: MouseEvent): void {
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    groupUi.open({ kind: 'add', x: r.left, y: r.bottom + 2 });
  }
  function groupMenu(e: MouseEvent, g: TabGroup): void {
    e.preventDefault(); e.stopPropagation();
    groupUi.open({ kind: 'group', groupId: g.id, x: e.clientX, y: e.clientY });
  }
  function tabMenu(e: MouseEvent, s: SessionRow): void {
    e.preventDefault(); e.stopPropagation();
    groupUi.open({ kind: 'tab', sid: s.id, x: e.clientX, y: e.clientY });
  }
  function toggle(e: MouseEvent, g: TabGroup): void {
    e.stopPropagation();
    void groupsStore.toggleCollapsed(g.id).catch(() => { /* reverted inside */ });
  }

  // ─── 끌어 놓기 ──────────────────────────────────────────────────────────
  const drag = $derived(groupDrag.item);
  const over = $derived(groupDrag.over?.where === 'rail' ? groupDrag.over : null);
  const draggingSid = $derived(drag?.kind === 'tab' ? drag.sid : null);
  const draggingGroup = $derived(drag?.kind === 'group' ? drag.id : null);
  /** 미배치 is a drop spot while a grouped tab is dragged, even when empty. */
  const draggingGrouped = $derived.by(() => {
    if (!draggingSid) return false;
    const at = locate(groupsStore.arrangement, draggingSid);
    return !!at && 'groupId' in at;
  });
  const overSlot = (g: TabGroup, i: number): boolean =>
    !!over?.ok && over.target.kind === 'slot' && over.target.groupId === g.id && over.target.slot === i;
  /** A tab over a group row: 'in' (goes to its first empty slot) or 'full'. */
  const overGroupRow = (g: TabGroup): 'in' | 'full' | null =>
    drag?.kind === 'tab' && over?.target.kind === 'group' && over.target.groupId === g.id ? (over.ok ? 'in' : 'full') : null;
  /** A group over another group: insertion line above or below it. */
  const orderMark = (g: TabGroup): 'before' | 'after' | null =>
    drag?.kind === 'group' && over?.ok && over.target.kind === 'group' && over.target.groupId === g.id
      ? (over.target.after ? 'after' : 'before') : null;
  const overUngrouped = $derived(!!over?.ok && over.target.kind === 'ungrouped');

  /** Group drags answer to the whole group block (row + its slots), split in half. */
  function groupTarget(e: DragEvent, g: TabGroup): DropTarget {
    const block = (e.currentTarget as HTMLElement).closest('.group') ?? (e.currentTarget as HTMLElement);
    const r = block.getBoundingClientRect();
    return { kind: 'group', groupId: g.id, after: e.clientY > r.top + r.height / 2 };
  }
  function onGroupBlockOver(e: DragEvent, g: TabGroup): void {
    if (drag?.kind === 'group') groupDrag.hover(e, groupTarget(e, g), 'rail');
  }
  function onGroupBlockDrop(e: DragEvent, g: TabGroup): void {
    if (drag?.kind === 'group') void groupDrag.drop(e, groupTarget(e, g));
  }
  // Rows inside a group take tab drags; a dragged group falls through to the block.
  function onRowOver(e: DragEvent, t: DropTarget): void {
    if (drag?.kind === 'tab') groupDrag.hover(e, t, 'rail');
  }
  function onRowDrop(e: DragEvent, t: DropTarget): void {
    if (drag?.kind === 'tab') void groupDrag.drop(e, t);
  }

  /** Near the list's top/bottom edge while dragging, scroll it (many groups). */
  function autoScroll(e: DragEvent): void {
    if (!drag) return;
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const EDGE = 28;
    if (e.clientY < r.top + EDGE) el.scrollTop -= 14;
    else if (e.clientY > r.bottom - EDGE) el.scrollTop += 14;
  }

  // ─── 세로탭 접기 ────────────────────────────────────────────────────────
  const collapsed = $derived(settingsStore.groupRailCollapsed);
  let peek = $state(false);
  let dockEl: HTMLElement | undefined = $state(undefined);
  let hovered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Open menus and the name field keep the slid-out list up (their popups
   *  sit partly outside it, so the pointer leaving means nothing then). */
  function keepOpen(): boolean {
    if (hovered || groupUi.menu || groupUi.renaming) return true;
    const a = document.activeElement as HTMLElement | null;
    return !!(dockEl && a && dockEl.contains(a) && a.matches('input, :focus-visible'));
  }
  function openPeek(delay: number): void {
    clearTimeout(timer);
    if (delay <= 0) { peek = true; return; }
    timer = setTimeout(() => { peek = true; }, delay);
  }
  function maybeClose(delay = 280): void {
    if (!collapsed || keepOpen()) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (keepOpen()) return;
      peek = false;
      // The list is about to hide: give the keyboard back to the terminal.
      const a = document.activeElement as HTMLElement | null;
      if (dockEl && a && dockEl.contains(a)) {
        a.blur();
        const sid = groupsStore.focusedSid();
        if (sid) getInstance(sid)?.focus();
        else standbyFocus.request(); // a 대기 slot takes it, if that is what's focused
      }
    }, delay);
  }
  onDestroy(() => clearTimeout(timer));

  $effect(() => { if (!collapsed) { clearTimeout(timer); peek = false; } });
  // A new group made from the screen (intro button) still needs its name field shown.
  $effect(() => { if (collapsed && groupUi.renaming) untrack(() => openPeek(0)); });
  // A menu/rename that ends with the pointer already outside closes the list.
  $effect(() => {
    const held = !!groupUi.menu || !!groupUi.renaming;
    if (!held) untrack(() => { if (peek) maybeClose(); });
  });
  // Mouse events don't fire during a drag: after one, learn from the next
  // move whether the pointer is still over the list.
  let wasDragging = false;
  $effect(() => {
    const dragging = !!groupDrag.item;
    if (wasDragging && !dragging) {
      window.addEventListener('pointermove', (e) => {
        hovered = !!dockEl?.contains(e.target as Node);
        if (!hovered && peek) maybeClose();
      }, { once: true });
    }
    wasDragging = dragging;
  });

  function onDockEnter(): void {
    hovered = true;
    if (collapsed && !peek) openPeek(120);
  }
  function onDockLeave(): void {
    hovered = false;
    if (!collapsed) return;
    if (!peek) { clearTimeout(timer); return; }
    maybeClose();
  }
  function onDockDragEnter(): void {
    if (collapsed && groupDrag.item) openPeek(0);
  }
  function onDockDragLeave(e: DragEvent): void {
    if (!collapsed || !dockEl || dockEl.contains(e.relatedTarget as Node | null)) return;
    hovered = false;
    maybeClose(400);
  }
  function onDockKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !collapsed || !peek || groupUi.menu || groupUi.renaming) return;
    e.stopPropagation();
    peek = false;
    dockEl?.querySelector<HTMLElement>('.handle')?.focus();
  }
  function openFromHandle(): void {
    openPeek(0);
    requestAnimationFrame(() => dockEl?.querySelector<HTMLElement>('.group-row, .tab-row-item')?.focus());
  }

  // ─── 세로탭 너비 ────────────────────────────────────────────────────────
  // Dragging moves a guide line only; the width (and so every visible
  // terminal's size) changes once, on release — a live resize would
  // resize the PTYs at every pause in the drag.
  const MIN_W = 160;
  const MAX_W = 480;
  const DEFAULT_W = 200;
  const railWidth = $derived(settingsStore.groupRailWidth);
  const maxW = (): number => Math.max(MIN_W, Math.min(MAX_W, Math.floor(window.innerWidth * 0.5)));
  const clampW = (w: number): number => Math.round(Math.max(MIN_W, Math.min(maxW(), w)));
  let guide = $state<{ x: number; top: number; w: number } | null>(null);
  let resizeFrom: { x: number; w: number; left: number; moved: boolean } | null = null;

  function onResizeDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const r = (el.closest('.rail') as HTMLElement).getBoundingClientRect();
    resizeFrom = { x: e.clientX, w: r.width, left: r.left, moved: false };
    guide = { x: r.right, top: r.top, w: Math.round(r.width) };
    document.body.classList.add('rail-resizing');
    window.addEventListener('keydown', onResizeKeyWhileDragging, true);
  }
  function onResizeMove(e: PointerEvent): void {
    if (!resizeFrom || !guide) return;
    if (Math.abs(e.clientX - resizeFrom.x) >= 3) resizeFrom.moved = true;
    const w = clampW(resizeFrom.w + e.clientX - resizeFrom.x);
    guide = { ...guide, x: resizeFrom.left + w, w };
  }
  /** apply=false (cancel, Esc, lost capture) leaves the width as it was. */
  function endResize(apply: boolean): void {
    if (!resizeFrom) return;
    // A plain click (or the first half of a double-click) changes nothing.
    const w = resizeFrom.moved ? guide?.w ?? null : null;
    resizeFrom = null;
    guide = null;
    document.body.classList.remove('rail-resizing');
    window.removeEventListener('keydown', onResizeKeyWhileDragging, true);
    if (apply && w !== null) void setRailWidth(w);
  }
  function onResizeKeyWhileDragging(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    endResize(false);
  }
  function onResizeKey(e: KeyboardEvent): void {
    const step = e.shiftKey ? 40 : 10;
    if (e.key === 'ArrowLeft') { e.preventDefault(); void setRailWidth(railWidth - step); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); void setRailWidth(railWidth + step); }
    else if (e.key === 'Home') { e.preventDefault(); void setRailWidth(DEFAULT_W); }
  }
  async function setRailWidth(w: number): Promise<void> {
    const next = clampW(w);
    const prev = settingsStore.groupRailWidth;
    if (next === prev) return;
    settingsStore.groupRailWidth = next; // show it now; the write follows
    try { await settingsStore.update({ groupRailWidth: next }); }
    catch (e) {
      settingsStore.groupRailWidth = prev;
      toastStore.show(`세로탭 너비 저장 실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  onDestroy(() => endResize(false));

  async function toggleRail(): Promise<void> {
    const next = !collapsed;
    peek = false;
    hovered = false;
    settingsStore.groupRailCollapsed = next; // show it now; the write follows
    try { await settingsStore.update({ groupRailCollapsed: next }); }
    catch (e) {
      settingsStore.groupRailCollapsed = !next;
      toastStore.show(`세로탭 ${next ? '접기' : '펼치기'} 저장 실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="dock" class:collapsed class:peek bind:this={dockEl} style:--rail-w={`${railWidth}px`}
     onmouseenter={onDockEnter} onmouseleave={onDockLeave}
     ondragenter={onDockDragEnter} ondragleave={onDockDragLeave} onkeydown={onDockKey}>
  {#if collapsed}
    <button class="handle" aria-label="세로탭 열기" aria-expanded={peek} title="세로탭" onclick={openFromHandle}></button>
  {/if}

  <nav class="rail" aria-label="탭 그룹">
    <div class="rail-head">
      <span class="rail-title">탭 그룹</span>
      <button class="add" title="새 그룹 (2분할 / 4분할) · 새 미배치 탭" aria-label="새 그룹 또는 미배치 탭" onclick={openAdd}>＋</button>
    </div>

    <div class="rail-list" ondragovercapture={autoScroll}>
      {#if groupsStore.sorted.length === 0}
        <p class="empty">＋를 눌러 2분할이나 4분할 그룹을 만든 뒤, 탭을 끌어다 그룹의 영역에 놓으세요.</p>
      {/if}

      {#each groupsStore.sorted as g (g.id)}
        {@const editing = groupUi.renaming === g.id}
        {@const rowOver = overGroupRow(g)}
        {@const hex = groupHex(g.color)}
        <div class="group" class:shown={isGroupShown(g)} class:dragging={draggingGroup === g.id}
             class:colored={!!hex} style:--g={hex ?? undefined}
             class:drop-before={orderMark(g) === 'before'} class:drop-after={orderMark(g) === 'after'}
             ondragover={(e) => onGroupBlockOver(e, g)} ondragleave={(e) => groupDrag.leave(e)}
             ondrop={(e) => onGroupBlockDrop(e, g)}>
          <div class="group-row" role="button" tabindex="0"
               class:drop-in={rowOver === 'in'} class:drop-full={rowOver === 'full'}
               draggable={!editing}
               ondragstart={(e) => groupDrag.start(e, { kind: 'group', id: g.id }, `📁 ${g.name}`)}
               ondragend={() => groupDrag.end()}
               ondragover={(e) => onRowOver(e, { kind: 'group', groupId: g.id, after: false })}
               ondragleave={(e) => groupDrag.leave(e)}
               ondrop={(e) => onRowDrop(e, { kind: 'group', groupId: g.id, after: false })}
               onclick={() => groupsStore.show({ kind: 'group', id: g.id })}
               onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); groupsStore.show({ kind: 'group', id: g.id }); } }}
               oncontextmenu={(e) => groupMenu(e, g)}>
            <button class="chev" aria-expanded={!g.collapsed}
                    aria-label={`${g.name} 그룹 ${g.collapsed ? '펼치기' : '접기'}`}
                    onclick={(e) => toggle(e, g)}>{g.collapsed ? '▸' : '▾'}</button>
            <GroupFolderIcon color={g.color} />
            {#if editing}
              <GroupNameEditor group={g} />
            {:else}
              <span class="gname" title={`${g.name} — 두 번 눌러 이름 바꾸기`}
                    ondblclick={(e) => { e.stopPropagation(); groupUi.startRename(g.id); }}>{g.name}</span>
              {#if !isGroupShown(g) && groupActivity(g)}<span class="act" title="새 출력이 있습니다"></span>{/if}
              {#if rowOver === 'full'}
                <span class="full">가득 참</span>
              {:else}
                <span class="count" title={`${g.layout === 'two' ? '2분할' : '4분할'} · 탭 ${used(g)}개`}>{used(g)}/{slotCount(g.layout)}</span>
              {/if}
            {/if}
          </div>

          {#if expanded(g)}
            <div class="children">
              {#each rowOf(g) as s, i (i)}
                {@const target = { kind: 'slot' as const, groupId: g.id, slot: i }}
                {#if s}
                  <div class="tab-row-item" class:focus={isGroupShown(g) && groupsStore.focusedSlot === i}
                       class:drop-in={overSlot(g, i)} class:dragging={draggingSid === s.id}
                       role="button" tabindex="0" title={rowTitle(s)} onmouseenter={() => tabInfoStore.hover(s)} onmouseleave={() => tabInfoStore.leave()}
                       draggable="true"
                       ondragstart={(e) => groupDrag.start(e, { kind: 'tab', sid: s.id }, label(s))}
                       ondragend={() => groupDrag.end()}
                       ondragover={(e) => onRowOver(e, target)} ondragleave={(e) => groupDrag.leave(e)}
                       ondrop={(e) => onRowDrop(e, target)}
                       onclick={() => { groupsStore.show({ kind: 'group', id: g.id }, i); if (isStandby(s)) standbyFocus.request(); }}
                       onkeydown={(e) => { if (e.key === 'Enter') groupsStore.show({ kind: 'group', id: g.id }, i); }}
                       oncontextmenu={(e) => tabMenu(e, s)}>
                    <span class="mark">{SLOT_MARKS[i]}</span>
                    <span class="bar" style:background={TOOL_COLORS[s.tool]}></span>
                    <span class="tname" class:faded={s.status === 'orphaned' && !isStandby(s)}>{label(s)}</span>
                    {#if isStandby(s)}<span class="standby" title="대기 중 · 키를 누르면 같은 대화로 이어서 시작">대기</span>{/if}
                    <WorkMark sid={s.id} color={TOOL_COLORS[s.tool]} />
                    <ScheduleMark sid={s.id} />
                    {#if hasAct(s.id)}<span class="act"></span>{/if}
                  </div>
                {:else}
                  <div class="tab-row-item empty-slot" class:drop-in={overSlot(g, i)} role="button" tabindex="0"
                       ondragover={(e) => onRowOver(e, target)} ondragleave={(e) => groupDrag.leave(e)}
                       ondrop={(e) => onRowDrop(e, target)}
                       onclick={() => groupsStore.show({ kind: 'group', id: g.id }, i)}
                       onkeydown={(e) => { if (e.key === 'Enter') groupsStore.show({ kind: 'group', id: g.id }, i); }}>
                    <span class="mark">{SLOT_MARKS[i]}</span>
                    <span class="tname">빈 영역</span>
                  </div>
                {/if}
              {/each}
            </div>
          {/if}
        </div>
      {/each}

      {#if ungrouped.length > 0 || draggingGrouped}
        <div class="ungrouped" class:drop-in={overUngrouped}
             ondragover={(e) => onRowOver(e, { kind: 'ungrouped' })} ondragleave={(e) => groupDrag.leave(e)}
             ondrop={(e) => onRowDrop(e, { kind: 'ungrouped' })}>
          <div class="ungrouped-head" title="그룹에 속하지 않은 탭 — 끌어다 그룹의 영역에 놓으세요">미배치 탭 <span class="count">{ungrouped.length}</span></div>
          {#if ungrouped.length === 0}
            <p class="drop-note">여기에 놓으면 그룹에서 빠집니다.</p>
          {/if}
          {#each ungrouped as s (s.id)}
            <div class="tab-row-item loose" class:shown={isTabShown(s)} class:dragging={draggingSid === s.id}
                 role="button" tabindex="0" title={rowTitle(s)} onmouseenter={() => tabInfoStore.hover(s)} onmouseleave={() => tabInfoStore.leave()}
                 draggable="true"
                 ondragstart={(e) => groupDrag.start(e, { kind: 'tab', sid: s.id }, label(s))}
                 ondragend={() => groupDrag.end()}
                 onclick={() => { groupsStore.show({ kind: 'tab', id: s.id }); if (isStandby(s)) standbyFocus.request(); }}
                 onkeydown={(e) => { if (e.key === 'Enter') groupsStore.show({ kind: 'tab', id: s.id }); }}
                 oncontextmenu={(e) => tabMenu(e, s)}>
              <span class="bar" style:background={TOOL_COLORS[s.tool]}></span>
              <span class="tname" class:faded={s.status === 'orphaned' && !isStandby(s)}>{label(s)}</span>
              {#if isStandby(s)}<span class="standby" title="대기 중 · 키를 누르면 같은 대화로 이어서 시작">대기</span>{/if}
              <WorkMark sid={s.id} color={TOOL_COLORS[s.tool]} />
              <ScheduleMark sid={s.id} />
              {#if !isTabShown(s) && hasAct(s.id)}<span class="act"></span>{/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

    {#if drag && groupDrag.hint}
      <div class="drag-hint" role="status">{groupDrag.hint}</div>
    {/if}

    <button class="rail-toggle" aria-expanded={!collapsed}
            title={collapsed ? '세로탭을 항상 표시' : '세로탭 접기 · 왼쪽 가장자리에 마우스를 올리면 열립니다'}
            onclick={() => void toggleRail()}>
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" /><path d="M7.5 3.5v13" />
        <path d={collapsed ? 'm11 8 2 2-2 2' : 'm13 8-2 2 2 2'} />
      </svg>
      <span>{collapsed ? '항상 표시' : '탭 접기'}</span>
    </button>

    {#if !collapsed}
      <!-- A focusable separator is a widget (ARIA); svelte counts it as static. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div class="resizer" class:active={!!guide} role="separator" aria-orientation="vertical" tabindex="0"
           aria-label="세로탭 너비" aria-valuenow={railWidth} aria-valuemin={MIN_W} aria-valuemax={MAX_W}
           title="끌어서 세로탭 너비 조절 · 두 번 누르면 기본 너비"
           onpointerdown={onResizeDown} onpointermove={onResizeMove}
           onpointerup={() => endResize(true)} onpointercancel={() => endResize(false)}
           onlostpointercapture={() => endResize(false)}
           ondblclick={() => void setRailWidth(DEFAULT_W)} onkeydown={onResizeKey}></div>
    {/if}
  </nav>
</div>

{#if guide}
  <div class="resize-guide" style:left={`${guide.x - 1}px`} style:top={`${guide.top}px`}>
    <span class="resize-w">{guide.w}px</span>
  </div>
{/if}

<style>
  .dock { position: relative; z-index: 40; flex-shrink: 0; display: flex; min-height: 0; }
  .rail {
    position: relative; width: min(var(--rail-w, 200px), 50vw);
    flex-shrink: 0; display: flex; flex-direction: column; min-height: 0;
    background: #1b1b1c; border-right: 1px solid #2d2d2d; font-size: 0.82rem; color: #ccc; user-select: none;
  }

  /* Folded: only a thin edge strip stays. Hover (or a drag, or the keyboard
     handle) slides the list over the screen; the slots never move. */
  .dock.collapsed { width: 10px; background: #1b1b1c; border-right: 1px solid #2d2d2d; }
  .handle {
    position: absolute; inset: 0; width: 100%; padding: 0; border: 0; background: transparent; cursor: pointer;
  }
  .handle::before {
    content: ''; position: absolute; left: 3px; top: 50%; width: 3px; height: 36px; margin-top: -18px;
    border-radius: 2px; background: #555; opacity: 0.6; transition: opacity 0.15s, height 0.15s, margin-top 0.15s, background 0.15s;
  }
  .dock.collapsed:hover .handle::before, .handle:focus-visible::before {
    opacity: 1; height: 52px; margin-top: -26px; background: #4080ff;
  }
  .handle:focus-visible { outline: 1px solid #4080ff; outline-offset: -1px; }
  .dock.collapsed .rail {
    position: absolute; left: 0; top: 0; bottom: 0;
    transform: translateX(calc(-100% - 12px)); visibility: hidden;
    transition: transform 0.16s ease, visibility 0s linear 0.16s;
  }
  .dock.collapsed.peek .rail {
    transform: none; visibility: visible; transition: transform 0.16s ease;
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.3);
  }
  @media (prefers-reduced-motion: reduce) { .dock.collapsed .rail { transition: none; } }

  .rail-head { display: flex; align-items: center; height: 30px; padding: 0 6px 0 10px; border-bottom: 1px solid #2a2a2a; flex-shrink: 0; }
  .rail-title { flex: 1; color: #999; font-size: 0.78rem; letter-spacing: 0.3px; }
  .add {
    width: 24px; height: 22px; border: 0; border-radius: 4px; background: none; color: #bbb; cursor: pointer; font-size: 0.95rem;
  }
  .add:hover { background: #333; color: #fff; }
  /* margin-right keeps the scrollbar clear of the width handle. */
  .rail-list { flex: 1; overflow-y: auto; padding: 4px 0 12px; margin-right: 4px; }
  .empty { margin: 10px 12px; color: #777; font-size: 0.78rem; line-height: 1.5; }

  .group { position: relative; margin: 1px 4px; border-radius: 5px; }
  .group.dragging { opacity: 0.45; }
  /* Where a dragged group would land: one straight bar in the 1px gap
     between two groups (their margins collapse), so "below A" and "above
     the next group" draw the very same line. z-index keeps the next
     group's row background from covering its lower half. */
  .group.drop-before::before, .group.drop-after::after {
    content: ''; position: absolute; left: 0; right: 0; height: 2px; z-index: 2;
    border-radius: 1px; background: #4080ff; pointer-events: none;
  }
  .group.drop-before::before { top: -2px; }
  .group.drop-after::after { bottom: -1px; }
  .group-row {
    position: relative; display: flex; align-items: center; gap: 4px; height: 26px; padding: 0 6px 0 2px; border-radius: 5px; cursor: pointer;
  }
  .group-row:hover { background: #2a2a2b; }
  .group.shown > .group-row { background: #23304a; color: #fff; }
  .group-row.drop-in, .tab-row-item.drop-in { background: #2b4f8a; color: #fff; outline: 1px solid #4a7fd0; outline-offset: -1px; }
  .group-row.drop-full { outline: 1px dashed #8a5a2a; outline-offset: -1px; }
  .group-row:focus-visible, .tab-row-item:focus-visible { outline: 1px solid #4080ff; outline-offset: -1px; }
  .chev {
    width: 18px; height: 18px; border: 0; background: none; color: #999; cursor: pointer; font-size: 0.7rem; padding: 0; flex-shrink: 0;
  }
  .chev:hover { color: #fff; }
  /* A coloured group: a bar on its row and its guide line in the colour. */
  .group.colored > .group-row { box-shadow: inset 3px 0 var(--g); }
  .group.colored > .children { border-left-color: color-mix(in srgb, var(--g) 55%, #333); }
  .gname { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .count { color: #777; font-size: 0.72rem; flex-shrink: 0; }
  .full { color: #d79a4a; font-size: 0.72rem; flex-shrink: 0; }

  .children { position: relative; margin-left: 15px; padding-left: 8px; border-left: 1px solid #333; }
  .tab-row-item {
    display: flex; align-items: center; gap: 5px; height: 24px; padding: 0 6px; border-radius: 4px; cursor: pointer; min-width: 0;
  }
  .tab-row-item:hover { background: #2a2a2b; }
  .tab-row-item.focus { background: #2a3550; }
  .tab-row-item.dragging { opacity: 0.45; }
  .tab-row-item.empty-slot .tname { color: #666; font-style: italic; }
  .tab-row-item.empty-slot.drop-in .tname { color: #fff; }
  .mark { color: #808080; font-size: 0.75rem; flex-shrink: 0; }
  .bar { width: 3px; height: 12px; border-radius: 2px; flex-shrink: 0; }
  .tname { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tname.faded { color: #777; }
  .standby {
    flex-shrink: 0; padding: 0 4px; border-radius: 3px; font-size: 0.66rem; line-height: 14px;
    color: #8fb3e8; background: rgba(64, 128, 255, 0.14);
  }
  .act { width: 6px; height: 6px; border-radius: 50%; background: #4fc1ff; flex-shrink: 0; }

  .ungrouped { margin-top: 12px; border-radius: 5px; padding-bottom: 2px; }
  .ungrouped.drop-in { background: #22314d; outline: 1px dashed #4a7fd0; outline-offset: -2px; }
  .ungrouped-head {
    margin: 0 10px 4px; padding-top: 8px; border-top: 1px solid #2d2d2d; color: #8a8a8a; font-size: 0.75rem;
  }
  .drop-note { margin: 2px 12px 6px; color: #7d8aa5; font-size: 0.75rem; }
  .tab-row-item.loose { margin: 1px 4px; padding-left: 10px; }
  .tab-row-item.loose.shown { background: #23304a; color: #fff; }

  .drag-hint {
    flex-shrink: 0; margin: 0; padding: 7px 10px; border-top: 1px solid #2d3a52; background: #1f2a3d;
    color: #c9d7f0; font-size: 0.76rem; line-height: 1.45;
  }
  .rail-toggle {
    display: flex; align-items: center; gap: 8px; flex: 0 0 30px; padding: 0 10px; border: 0; border-top: 1px solid #2a2a2a;
    background: transparent; color: #8a8a8a; font: inherit; font-size: 0.78rem; cursor: pointer; text-align: left;
  }
  .rail-toggle:hover { color: #ddd; background: #252526; }
  .rail-toggle span { white-space: nowrap; }

  .resizer {
    position: absolute; top: 0; right: 0; bottom: 0; width: 4px; z-index: 3; cursor: col-resize; touch-action: none;
  }
  .resizer:hover, .resizer.active, .resizer:focus-visible { background: #4080ff; outline: none; }
  .resizer:hover { transition: background 0.1s 0.15s; }
  .resize-guide {
    position: fixed; bottom: 0; width: 2px; z-index: 90; background: #4080ff; pointer-events: none;
  }
  .resize-w {
    position: absolute; top: 8px; left: 6px; padding: 1px 6px; border-radius: 3px; background: #1f2a3d;
    border: 1px solid #3a64a8; color: #c9d7f0; font-size: 0.72rem; white-space: nowrap;
  }
  :global(body.rail-resizing), :global(body.rail-resizing *) { cursor: col-resize !important; user-select: none !important; }
</style>
