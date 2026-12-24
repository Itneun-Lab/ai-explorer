<script lang="ts">
  import { TOOL_COLORS } from '../constants';
  import type { Tool } from '../api/types';
  import WorkMark from './WorkMark.svelte';
  import ScheduleMark from './ScheduleMark.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import { tabTooltip } from '../tabInfoText';

  let { tool, label, active, badge = null, dragging = false, orphaned = false, standby = false, loading = false,
        activity = false, pinned = false, workSid, infoSid, infoCliId,
        onActivate, onClose, onTogglePin, onRename, onContextMenu, onDragStart, onDragEnd }:
    { tool: Tool; label: string; active: boolean;
      /** The tab's model and effort in a few letters (`opus·high`, modelBadge);
       *  null = it runs on the CLI's defaults: nothing is shown. */
      badge?: string | null | undefined;
      dragging?: boolean;
      orphaned?: boolean;
      /** 대기: the app put it to rest. Not faded; a small mark instead. */
      standby?: boolean;
      loading?: boolean;
      /** New output arrived while this tab was hidden — shows the dot. */
      activity?: boolean;
      /** claude/codex tab: its work mark (작업 중 · ✓ · !). */
      workSid?: string;
      /** The tab's session id: the tooltip adds the CLI's conversation title
       *  and id (tabInfoStore), fetched when the mouse enters. */
      infoSid?: string;
      /** The id the app tracks for the tab's CLI conversation (row.cliSessionId):
       *  info naming another conversation is not shown, and is asked for again. */
      infoCliId?: string | null;
      /** Pinned tab: pin mark (not clickable), narrower, no × — unpin and
       *  close via the context menu. */
      pinned?: boolean;
      onActivate: () => void;
      onClose: () => void;
      onTogglePin: () => void;
      onRename: (next: string) => void;
      onContextMenu: (x: number, y: number) => void;
      onDragStart: (ev: DragEvent) => void;
      onDragEnd: () => void; } = $props();

  const baseTitle = $derived(orphaned ? `${label} (클릭하여 복원)`
    : standby ? `${label} (대기 중 · 열고 키를 누르면 같은 대화로 이어서 시작)`
    : pinned ? `${label} (고정됨)` : label);
  const tooltip = $derived(tabTooltip(baseTitle, infoSid ? tabInfoStore.peek(infoSid, infoCliId) : null));

  let editing = $state(false);
  let draft = $state(label);
  let inputEl: HTMLInputElement | undefined = $state(undefined);

  function startEdit(): void { draft = label; editing = true; queueMicrotask(() => { inputEl?.focus(); inputEl?.select(); }); }
  function commit(): void {
    const next = draft.trim();
    editing = false;
    if (next.length > 0 && next !== label) onRename(next);
  }
  function cancelEdit(): void { editing = false; draft = label; }
  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  }
</script>

<div
  class="tab"
  class:active
  class:dragging
  class:orphaned
  class:loading
  class:pinned
  draggable="true"
  ondragstart={onDragStart}
  ondragend={onDragEnd}
  oncontextmenu={(e) => { e.preventDefault(); onContextMenu(e.clientX, e.clientY); }}
  ondblclick={startEdit}
  onclick={onActivate}
  onmouseenter={() => { if (infoSid) tabInfoStore.hover({ id: infoSid, tool, cliSessionId: infoCliId }); }}
  onmouseleave={() => tabInfoStore.leave()}
  style:--tool-color={TOOL_COLORS[tool]}
  role="tab"
  tabindex="0"
  aria-selected={active}
  title={tooltip}
>
  {#if pinned}
    <!-- Mark only: unpinning by a stray click on it dropped the tab into the
         list. 고정 해제 lives in the right-click menu. -->
    <span class="pin on" aria-hidden="true">📌</span>
  {/if}
  {#if loading}
    <span class="spinner" aria-hidden="true"></span>
  {/if}
  {#if editing}
    <input bind:this={inputEl} bind:value={draft} onkeydown={onKey} onblur={commit} onclick={(e) => e.stopPropagation()} />
  {:else}
    <span class="label" class:has-badge={!!badge}>{label}</span>
    {#if badge}<span class="model-badge" title={`모델: ${badge}`}>{badge}</span>{/if}
  {/if}
  {#if standby}<span class="standby-mark" aria-label="대기">대기</span>
  {:else if workSid}<WorkMark sid={workSid} color={TOOL_COLORS[tool]} />{/if}
  {#if workSid}<ScheduleMark sid={workSid} />{/if}
  {#if activity && !active}
    <span class="act-dot" title="새 출력" aria-label="새 출력"></span>
  {/if}
  {#if !pinned}
  <button class="pin" onclick={(e) => { e.stopPropagation(); onTogglePin(); }} aria-label="고정" title="고정">📌</button>
  <button class="x" onclick={(e) => { e.stopPropagation(); onClose(); }} aria-label="탭 닫기">×</button>
  {/if}
</div>

<style>
  .tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    height: 28px;
    min-width: 80px;
    max-width: 150px;
    padding: 0 8px 0 10px;
    background: #2a2a2a;
    border: 1px solid #3a3a3a;
    border-bottom: none;
    border-radius: 4px 4px 0 0;
    margin-bottom: -1px;       /* dock the bottom edge into the content area */
    cursor: pointer;
    font-size: 0.82rem;
    color: #bbb;
    user-select: none;
    overflow: hidden;
    flex-shrink: 0;
  }
  /* Top accent stripe (tool color) */
  .tab::before {
    content: '';
    position: absolute;
    top: 0; left: 0; right: 0;
    height: 2px;
    background: var(--tool-color, #666);
    opacity: 0.75;
  }
  .tab:hover { background: #303030; color: #ddd; }
  .tab.active {
    background: #1e1e1e;            /* same as pane content background */
    color: #fff;
    z-index: 2;
  }
  .tab.active::before { opacity: 1; height: 2px; }
  .tab.dragging { opacity: 0.4; cursor: grabbing; }
  /* Orphaned: dim everything but the colour stripe so users still see which
     tool it is. Click to lazily restore via acceptRestore. */
  .tab.orphaned { opacity: 0.55; font-style: italic; }
  .tab.orphaned::before { opacity: 0.4; }
  .tab.orphaned:hover { opacity: 0.85; background: #2e2e2e; }
  .tab.orphaned.loading { opacity: 1; cursor: progress; }
  /* 대기: looks like a live tab, with a small mark where the work mark goes. */
  .standby-mark {
    flex-shrink: 0; margin-left: 5px; padding: 0 4px; border-radius: 3px;
    font-size: 0.68rem; line-height: 14px; color: #8fb3e8; background: rgba(64, 128, 255, 0.14);
  }
  .spinner {
    width: 11px; height: 11px;
    border: 2px solid #444;
    border-top-color: var(--tool-color, #4080ff);
    border-radius: 50%;
    animation: tab-spin 0.7s linear infinite;
    flex-shrink: 0;
    margin-right: 5px;
  }
  @keyframes tab-spin { to { transform: rotate(360deg); } }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* 모델·effort: small and grey after the name; a long one is cut with … so
     the name keeps room (.label.has-badge never shrinks below 3em). */
  .label.has-badge { min-width: 3em; flex: 0 1 auto; }
  .model-badge {
    flex: 0 1 auto; min-width: 0; max-width: 9em; margin: 0 auto 0 5px; /* the free space goes after it, as it went after the name */
    font-size: 0.68rem; color: #8a8a8a;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .tab.active .model-badge { color: #9aa7b8; }
  input { background: #1e1e1e; border: 1px solid #4080ff; color: #fff;
          padding: 0 4px; font-size: 0.9rem; min-width: 60px; flex: 1; }
  /* Unseen-output dot. Sits between the label and ×; gentle pulse so it
     draws the eye without competing with the tool-color stripe. */
  .act-dot {
    width: 7px; height: 7px; border-radius: 50%;
    background: #4080ff;
    flex-shrink: 0;
    margin-left: 5px;
    animation: act-pulse 1.6s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .act-dot { animation: none; }
  }
  @keyframes act-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  /* Pinned: narrower so more fit; the label truncates instead. */
  .tab.pinned { min-width: 0; max-width: 120px; padding-right: 10px; }
  .pin {
    flex-shrink: 0; background: transparent; border: 0; cursor: pointer;
    padding: 0 2px; font-size: 0.7rem; line-height: 1;
  }
  /* Pinned: a plain mark leading the label (clicks go to the tab).
     Unpinned: faint pin button beside ×, shown under the same rule as ×
     (hover / active tab). */
  .pin.on { margin-right: 4px; filter: grayscale(0.3); cursor: inherit; }
  .pin:not(.on) { margin-left: 4px; opacity: 0; filter: grayscale(1); }
  .tab:hover .pin:not(.on), .tab.active .pin:not(.on) { opacity: 0.35; }
  .tab .pin:not(.on):hover { opacity: 0.9; filter: none; }
  .x { background: transparent; border: 0; color: #888; cursor: pointer;
       padding: 0 4px; margin-left: 4px; opacity: 0; font-size: 1rem; line-height: 1; }
  .tab:hover .x, .tab.active .x { opacity: 1; }
  .x:hover { color: #fff; }
</style>
