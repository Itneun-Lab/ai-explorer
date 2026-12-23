<script lang="ts">
  import { TOOL_COLORS } from '../constants';
  import { isStandby, type SessionRow } from '../api/types';
  import { getInstance } from '../terminal/instanceRegistry';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import { tabTooltip } from '../tabInfoText';
  import WorkMark from './WorkMark.svelte';
  import ScheduleMark from './ScheduleMark.svelte';

  /**
   * Collapsed tab presentation (설정 › 탭 표시 방식 = 목록/자동): one header
   * showing the active tab + tab count; clicking it drops down a vertical list
   * of every tab in the pane. Only one console is visible per pane anyway, so
   * this trades the horizontal strip (which hides tabs once it overflows) for
   * a list that always shows all of them.
   */
  let { sessions, activeSid, headerSid, restoringIds, hasActivity,
        onActivate, onClose, onTogglePin, onContextMenu,
        dragging = false, onDragStart, onDragEnd }:
    { sessions: SessionRow[]; activeSid: string | null;
      /** Tab the header names. Differs from activeSid while a pinned tab
       *  (outside this list) is active — the header then shows the last
       *  list tab used, dimmed. */
      headerSid?: string | null | undefined;
      restoringIds: Set<string>;
      hasActivity: (sid: string) => boolean;
      onActivate: (s: SessionRow) => void;
      onClose: (s: SessionRow) => void;
      onTogglePin: (s: SessionRow) => void;
      onContextMenu: (sid: string, x: number, y: number) => void;
      /** The header's tab is being dragged to another pane. */
      dragging?: boolean;
      onDragStart: (s: SessionRow, ev: DragEvent) => void;
      onDragEnd: () => void; } = $props();

  const active = $derived(sessions.find((s) => s.id === (headerSid === undefined ? activeSid : headerSid)) ?? null);
  const inactive = $derived(active !== null && active.id !== activeSid);
  /** Only the tab actually on screen can be dragged out of the header — a
   *  dimmed header (pinned tab active) names a tab the user isn't looking at. */
  const canDrag = $derived(active !== null && !inactive);
  /** Unseen output on a tab other than the active one — surfaced on the
   *  header so a collapsed pane doesn't hide background activity. */
  const othersActive = $derived(sessions.some((s) => s.id !== activeSid && (hasActivity(s.id) || workStateStore.isUnseen(s.id))));

  let open = $state(false);
  let highlight = $state(0);
  let headerEl: HTMLButtonElement | undefined = $state(undefined);
  let listEl: HTMLElement | undefined = $state(undefined);
  let pos = $state({ left: 0, top: 0, width: 0 });

  function label(s: SessionRow): string { return s.tabLabel ?? s.tool; }
  /** The tab's usual tooltip with its CLI conversation title and id below. */
  const withInfo = (s: SessionRow, base: string): string => tabTooltip(base, tabInfoStore.peek(s.id, s.cliSessionId));

  function openList(): void {
    if (!headerEl) return;
    // Fixed positioning — the pane clips overflow, so an absolutely
    // positioned list would be cut off at the pane edge.
    const r = headerEl.getBoundingClientRect();
    const width = Math.min(360, Math.max(240, r.width));
    pos = { left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), top: r.bottom + 2, width };
    highlight = Math.max(0, sessions.findIndex((s) => s.id === activeSid));
    open = true;
    queueMicrotask(() => listEl?.focus());
  }

  /** Header click only drops the list open; switching happens when a row is
   *  picked. While a pinned tab is active the header names a dimmed list
   *  tab — the list opens highlighted on it, but stays on the pinned tab.
   *  With a single tab there is nothing to choose: the click goes straight to
   *  that tab's terminal (pin/close stay on the right-click menu, ↓ still
   *  opens the list). */
  function onHeaderClick(): void {
    if (open) { close(); return; }
    const only = sessions.length === 1 ? sessions[0] : undefined;
    if (only) {
      onActivate(only);
      // Already-active tab: activeSid doesn't change, so the pane's refocus
      // effect won't run — focus it here, after the click settles.
      requestAnimationFrame(() => getInstance(only.id)?.focus());
      return;
    }
    openList();
    if (active) highlight = Math.max(0, sessions.findIndex((s) => s.id === active.id));
  }

  function close(refocus = false): void {
    open = false;
    if (refocus) headerEl?.focus();
  }

  function pick(s: SessionRow): void {
    close();
    onActivate(s);
  }

  function onHeaderKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openList(); }
  }

  function onListKey(e: KeyboardEvent): void {
    const n = sessions.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight = (highlight + 1) % n; }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight = (highlight - 1 + n) % n; }
    else if (e.key === 'Home') { e.preventDefault(); highlight = 0; }
    else if (e.key === 'End') { e.preventDefault(); highlight = n - 1; }
    else if (e.key === 'Enter') { e.preventDefault(); const s = sessions[highlight]; if (s) pick(s); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(true); }
  }

  // Keep the highlighted row in view while arrowing through a long list.
  $effect(() => {
    if (!open || !listEl) return;
    listEl.querySelector<HTMLElement>(`[data-idx="${highlight}"]`)?.scrollIntoView({ block: 'nearest' });
  });

  // Dismiss on any press outside the header/list, and on window resize
  // (the fixed position would drift away from the header).
  $effect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node;
      // A row's right-click menu opens on top of the still-open list; pressing
      // one of its items lands here and closes the list, which is wanted —
      // rename/close confirmations are modals that sit below the list.
      if (listEl?.contains(t) || headerEl?.contains(t)) return;
      close();
    };
    const onResize = (): void => close();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', onResize);
    };
  });

  // The list can empty out under us (last tab closed elsewhere).
  $effect(() => { if (sessions.length === 0) open = false; });
</script>

<button
  class="header"
  class:open
  class:inactive
  class:orphaned={active?.status === 'orphaned' && !isStandby(active)}
  bind:this={headerEl}
  style:--tool-color={active ? TOOL_COLORS[active.tool] : '#666'}
  class:dragging
  draggable={canDrag}
  ondragstart={(e) => { if (!active || !canDrag) { e.preventDefault(); return; } close(); onDragStart(active, e); }}
  ondragend={onDragEnd}
  onclick={onHeaderClick}
  onkeydown={onHeaderKey}
  oncontextmenu={(e) => { if (!active) return; e.preventDefault(); close(); onContextMenu(active.id, e.clientX, e.clientY); }}
  aria-haspopup="listbox"
  aria-expanded={open}
  onmouseenter={() => { if (active) tabInfoStore.hover(active); }}
  onmouseleave={() => tabInfoStore.leave()}
  title={active ? withInfo(active, sessions.length === 1 ? label(active) : `${label(active)} — 클릭하여 탭 목록`) : '탭 목록'}
>
  {#if active && restoringIds.has(active.id)}<span class="spinner" aria-hidden="true"></span>{/if}
  <span class="label">{active ? label(active) : '탭 선택'}</span>
  {#if active}<WorkMark sid={active.id} color={TOOL_COLORS[active.tool]} /><ScheduleMark sid={active.id} />{/if}
  {#if othersActive}<span class="act-dot" title="다른 탭에 새 출력" aria-label="다른 탭에 새 출력"></span>{/if}
  <span class="count" title={`탭 ${sessions.length}개`}>{sessions.length}</span>
  {#if sessions.length > 1}<span class="caret" aria-hidden="true">▾</span>{/if}
</button>

{#if open}
  <div
    class="list"
    bind:this={listEl}
    role="listbox"
    tabindex="-1"
    aria-label="탭 목록"
    style:left={`${pos.left}px`}
    style:top={`${pos.top}px`}
    style:width={`${pos.width}px`}
    onkeydown={onListKey}
  >
    {#each sessions as s, i (s.id)}
      <div
        class="row"
        class:active={s.id === activeSid}
        class:hl={i === highlight}
        class:orphaned={s.status === 'orphaned' && !isStandby(s)}
        data-idx={i}
        role="option"
        tabindex="-1"
        aria-selected={s.id === activeSid}
        style:--tool-color={TOOL_COLORS[s.tool]}
        title={withInfo(s, isStandby(s) ? `${label(s)} (대기 중 · 열고 키를 누르면 같은 대화로 이어서 시작)`
          : s.status === 'orphaned' ? `${label(s)} (클릭하여 복원)` : s.cwd)}
        onclick={() => pick(s)}
        onkeydown={() => { /* handled on the list */ }}
        onmouseenter={() => { highlight = i; tabInfoStore.hover(s); }}
        onmouseleave={() => tabInfoStore.leave()}
        oncontextmenu={(e) => { e.preventDefault(); highlight = i; onContextMenu(s.id, e.clientX, e.clientY); }}
      >
        <span class="stripe" aria-hidden="true"></span>
        {#if restoringIds.has(s.id)}<span class="spinner" aria-hidden="true"></span>{/if}
        <span class="label">{label(s)}</span>
        {#if isStandby(s)}<span class="state standby">대기</span>
        {:else if s.status === 'orphaned'}<span class="state">닫힘</span>{/if}
        <WorkMark sid={s.id} color={TOOL_COLORS[s.tool]} />
        <ScheduleMark sid={s.id} />
        {#if hasActivity(s.id) && s.id !== activeSid}<span class="act-dot" title="새 출력" aria-label="새 출력"></span>{/if}
        <button
          class="pin"
          class:on={s.pinnedAt != null}
          onclick={(e) => { e.stopPropagation(); onTogglePin(s); }}
          aria-label={s.pinnedAt != null ? '고정 해제' : '고정'}
          title={s.pinnedAt != null ? '고정 해제' : '고정 — 탭 줄에 항상 표시'}
        >📌</button>
        <button class="x" onclick={(e) => { e.stopPropagation(); onClose(s); }} aria-label="탭 닫기" title="탭 닫기">×</button>
      </div>
    {/each}
  </div>
{/if}

<style>
  .header {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    min-width: 120px;
    max-width: min(280px, 100%);
    flex-shrink: 0;            /* pinned tabs beside it shrink and scroll first */
    padding: 0 8px 0 10px;
    background: #1e1e1e;
    border: 1px solid #3a3a3a;
    border-bottom: none;
    border-radius: 4px 4px 0 0;
    margin-bottom: -1px;
    color: #fff;
    font: inherit;
    font-size: 0.82rem;
    cursor: pointer;
    overflow: hidden;
  }
  .header::before {
    content: '';
    position: absolute;
    top: 0; left: 0; right: 0;
    height: 2px;
    background: var(--tool-color, #666);
  }
  .header:hover, .header.open { background: #262626; }
  /* Showing the last list tab while a pinned tab is active. */
  .header.inactive { background: #2a2a2a; color: #bbb; }
  .header.inactive::before { opacity: 0.75; }
  .header.inactive:hover, .header.inactive.open { background: #303030; color: #ddd; }
  .header.orphaned .label { opacity: 0.6; font-style: italic; }
  .header.dragging { opacity: 0.4; cursor: grabbing; }
  .header:focus-visible { outline: 1px solid #4080ff; outline-offset: -1px; }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
  }
  .count {
    flex-shrink: 0;
    min-width: 18px;
    padding: 0 5px;
    border-radius: 9px;
    background: #3a3a3a;
    color: #ccc;
    font-size: 0.72rem;
    line-height: 16px;
    text-align: center;
  }
  .caret { flex-shrink: 0; color: #999; font-size: 0.75rem; }

  .list {
    position: fixed;
    z-index: 60;
    max-height: min(60vh, 480px);
    overflow-y: auto;
    padding: 4px 0;
    background: #252525;
    border: 1px solid #444;
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    outline: none;
  }
  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 6px 0 14px;
    color: #bbb;
    font-size: 0.84rem;
    cursor: pointer;
    user-select: none;
  }
  .stripe {
    position: absolute;
    left: 4px; top: 7px; bottom: 7px;
    width: 3px;
    border-radius: 2px;
    background: var(--tool-color, #666);
  }
  .row.hl { background: #333; color: #eee; }
  .row.active { color: #fff; font-weight: 600; }
  .row.active::after {
    content: '';
    position: absolute;
    inset: 0;
    border-left: 2px solid #4080ff;
    pointer-events: none;
  }
  .row.orphaned { font-style: italic; }
  .row.orphaned .label, .row.orphaned .stripe { opacity: 0.55; }
  .state { flex-shrink: 0; font-size: 0.7rem; color: #888; font-style: normal; }
  .state.standby { color: #8fb3e8; }
  .act-dot {
    width: 7px; height: 7px; border-radius: 50%;
    background: #4080ff;
    flex-shrink: 0;
    animation: act-pulse 1.6s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .act-dot { animation: none; }
  }
  @keyframes act-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  .x, .pin {
    flex-shrink: 0;
    background: transparent; border: 0; cursor: pointer;
    padding: 0 5px; line-height: 1;
  }
  .x { color: #777; font-size: 1rem; }
  .x:hover { color: #fff; }
  /* Always shown like ×: faint outline when unpinned, full colour when pinned. */
  .pin { font-size: 0.72rem; opacity: 0.3; filter: grayscale(1); }
  .pin:hover { opacity: 0.85; filter: none; }
  .pin.on { opacity: 1; filter: none; }
  .spinner {
    width: 11px; height: 11px;
    border: 2px solid #444;
    border-top-color: var(--tool-color, #4080ff);
    border-radius: 50%;
    animation: sw-spin 0.7s linear infinite;
    flex-shrink: 0;
  }
  @keyframes sw-spin { to { transform: rotate(360deg); } }
</style>
