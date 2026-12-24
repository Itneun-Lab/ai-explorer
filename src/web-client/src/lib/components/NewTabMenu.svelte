<script lang="ts">
  import { PICKER_TOOLS, TOOL_COLORS, TOOL_LABELS, isHiddenTool, isRetiredTool } from '../constants';
  import { historyStore } from '../stores/historyStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import type { Tool, HistoryEntry } from '../api/types';
  import { onEscRelease } from '../escRelease';
  import { isModelTool, modelBadge, type TabModel } from '../../../../shared/tabModel';
  import { NO_MODEL_CHOICE } from '../modelChoice';
  import ModelPickerModal from './ModelPickerModal.svelte';

  let { paneTool, onCreateNew, onPickRecent, onOpenExisting, onClose, onEscape }:
    { /** Tool assigned to this pane via settings, or null for unassigned/free mode. */
      paneTool: Tool | null;
      /** Open the project-name input for the given tool. `choice`: the model
       *  and effort picked for the tab (nothing picked = the CLI's defaults). */
      onCreateNew: (tool: Tool, choice: TabModel) => void;
      onPickRecent: (tool: Tool, entry: HistoryEntry, choice: TabModel) => void;
      /** Open a folder picker and create a tab using the picked folder as cwd. */
      onOpenExisting: (tool: Tool, choice: TabModel) => void;
      onClose: () => void;
      /** Closed with Esc: hand the keyboard back (once Esc is released). */
      onEscape?: (() => void) | undefined; } = $props();

  // Unassigned panes (free 모드 / 미지정 pane): a CLI tab strip sits on top
  // and the SAME menu an assigned pane gets (새 프로젝트 / 기존 폴더 / 최근
  // 항목) renders below it, switching instantly per tab — no page-flip
  // navigation. Assigned panes render the menu alone, unchanged.
  //
  // 초기 선택 탭 = 가장 최근에 실제로 사용한 CLI (히스토리 usedAt 기준).
  // 방금 agy로 작업했다면 메뉴를 열 때 agy가 선택된 채로 시작한다.
  function mostRecentTool(): Tool | null {
    let best: HistoryEntry | null = null;
    for (const e of historyStore.entries) {
      if (!PICKER_TOOLS.includes(e.tool) || isRetiredTool(e.tool)) continue;
      if (!best || e.usedAt > best.usedAt) best = e;
    }
    return best?.tool ?? null;
  }
  // A hidden CLI (OpenCode) keeps its tab only for someone with its recent
  // projects, so they can still reopen them — never on an AI-only install.
  const pickerTools = $derived(PICKER_TOOLS.filter((t) =>
    !isRetiredTool(t) && (!isHiddenTool(t) || historyStore.byTool(t).length > 0)));
  let pickedTool = $state<Tool>((paneTool ?? mostRecentTool() ?? PICKER_TOOLS[0]) as Tool);
  const menuTool = $derived(paneTool ?? pickedTool);
  const menuToolInstalled = $derived(toolAvailabilityStore.isAvailable(menuTool));

  const recents = $derived(historyStore.byTool(menuTool));

  // 모델: the model and effort of the tab this menu opens — this opening only
  // (the menu closed, the next one starts on the CLI's defaults) and only for
  // the CLI shown (switching the CLI tab clears it).
  let choice = $state<TabModel>(NO_MODEL_CHOICE);
  let pickerOpen = $state(false);
  let modelBtn: HTMLButtonElement | undefined = $state(undefined);

  // Quick filter over the recent list: every space-separated word must
  // appear in the name or path (case-insensitive). Kept across CLI tabs so
  // the same search can be checked per CLI.
  let filter = $state('');
  let filterEl: HTMLInputElement | undefined = $state(undefined);
  const terms = $derived(filter.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const shown = $derived(terms.length === 0 ? recents : recents.filter((e) => {
    const hay = `${e.name}\n${e.path}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  }));
  // Typing right after opening the menu goes into the filter.
  $effect(() => { filterEl?.focus(); });

  function onFilterKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && filter) {
      // First Esc clears the filter; the next one closes the menu.
      e.preventDefault(); e.stopPropagation(); filter = '';
    } else if (e.key === 'Enter') {
      const first = shown[0];
      if (first) { e.preventDefault(); onPickRecent(first.tool, first, choice); onClose(); }
    }
  }

  // While the model window is open the menu stays as it is: its clicks and its
  // Esc are the window's own (it closes itself; this only guards).
  function onWindowClick(): void { if (!pickerOpen) onClose(); }
  function onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || pickerOpen) return;
    onClose();
    if (onEscape) onEscRelease(onEscape);
  }

  function pickTab(tool: Tool): void {
    if (tool !== pickedTool) choice = NO_MODEL_CHOICE;
    pickedTool = tool;
  }

  function closePicker(): void {
    pickerOpen = false;
    queueMicrotask(() => modelBtn?.focus());
  }

  async function removeRecent(entry: HistoryEntry, ev: MouseEvent): Promise<void> {
    ev.stopPropagation();
    try { await historyStore.remove(entry.tool, entry.path); }
    catch (err) { toastStore.show(`최근 항목 삭제 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }
</script>

<svelte:window onclick={onWindowClick} onkeydown={onKey} />

<div class="menu" onclick={(e) => e.stopPropagation()} role="menu">
  {#if !paneTool}
    <div class="cli-tabs" role="tablist" aria-label="CLI 선택">
      {#each pickerTools as tool}
        {@const installed = toolAvailabilityStore.isAvailable(tool)}
        <button
          class="cli-tab"
          class:active={menuTool === tool}
          class:missing={!installed}
          role="tab"
          aria-selected={menuTool === tool}
          title={installed ? '' : `${TOOL_LABELS[tool]} 설치 필요`}
          onclick={() => pickTab(tool)}
        >
          <span class="dot" style:background={TOOL_COLORS[tool]}></span>
          {TOOL_LABELS[tool]}
          {#if !installed}<span class="warn" aria-hidden="true">!</span>{/if}
        </button>
      {/each}
    </div>
  {/if}

  {#if !menuToolInstalled}
    <div class="missing-hint">
      {TOOL_LABELS[menuTool]}이(가) 설치되어 있지 않습니다 — 아래 항목을 누르면 설치 안내가 열립니다.
    </div>
  {/if}

  {#if isModelTool(menuTool)}
    <button bind:this={modelBtn} class="model-btn" onclick={() => (pickerOpen = true)} title="이 탭의 모델과 effort 고르기">
      모델: {modelBadge(choice) ?? '기본'} ▾
    </button>
  {/if}

  <button class="new-btn" onclick={() => { onCreateNew(menuTool, choice); onClose(); }}>
    <span class="dot" style:background={TOOL_COLORS[menuTool]}></span>
    ＋ 새 프로젝트…
  </button>
  <button class="open-btn" onclick={() => { onOpenExisting(menuTool, choice); onClose(); }}>
    <span class="folder-icon" aria-hidden="true">📁</span>
    기존 폴더 열기…
  </button>

  {#if recents.length > 0}
    <div class="filter-row">
      <input
        bind:this={filterEl}
        bind:value={filter}
        onkeydown={onFilterKey}
        placeholder="최근 항목 검색 (이름·경로)"
        aria-label="최근 항목 검색"
        spellcheck="false"
      />
      <span class="filter-count">{terms.length > 0 ? `${shown.length} / ${recents.length}` : recents.length}</span>
    </div>
  {/if}

  <div class="recents" role="listbox" aria-label={`${menuTool} 최근 항목`}>
    {#if recents.length === 0}
      <div class="empty">최근 항목 없음</div>
    {:else if shown.length === 0}
      <div class="empty">'{filter.trim()}'에 맞는 항목 없음</div>
    {:else}
      {#each shown as entry (entry.path)}
        <div class="recent-row">
          <button class="recent" onclick={() => { onPickRecent(entry.tool, entry, choice); onClose(); }} title={entry.path}>
            <span class="recent-name">{entry.name}</span>
            <span class="recent-path">{entry.path}</span>
          </button>
          <button class="del" onclick={(e) => removeRecent(entry, e)} title="최근 항목에서 삭제" aria-label="최근 항목에서 삭제">×</button>
        </div>
      {/each}
    {/if}
  </div>
</div>

{#if pickerOpen}
  <ModelPickerModal
    tool={menuTool}
    current={choice}
    mode="new"
    onApply={(tm) => { choice = tm; closePicker(); }}
    onClose={closePicker}
  />
{/if}

<style>
  .menu {
    position: absolute; top: 0; left: 0;
    background: #2a2a2a; border: 1px solid #444; border-radius: 6px;
    width: 360px; padding: 0;
    box-shadow: 0 8px 24px rgba(0,0,0,0.55); z-index: 60;
    display: flex; flex-direction: column; overflow: hidden;
    max-height: 460px;
  }

  .cli-tabs {
    display: flex; flex-wrap: wrap; gap: 2px;
    padding: 5px 6px; background: #242424;
    border-bottom: 1px solid #3a3a3a;
    flex-shrink: 0;
  }
  .cli-tab {
    display: inline-flex; align-items: center; gap: 5px;
    background: transparent; border: 1px solid transparent; border-radius: 4px;
    padding: 3px 8px; color: #aaa; cursor: pointer;
    font-size: 0.76rem;
  }
  .cli-tab:hover { background: #303030; color: #ddd; }
  .cli-tab.active { background: #353535; border-color: #4a4a4a; color: #fff; }
  .cli-tab .dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .cli-tab.missing { color: #777; }
  .cli-tab.missing .dot { opacity: 0.4; }
  .cli-tab .warn {
    color: #ffa067; font-weight: 700; font-size: 0.7rem; line-height: 1;
  }

  .missing-hint {
    padding: 6px 12px; font-size: 0.72rem; color: #ffa067;
    background: rgba(74, 46, 21, 0.45); border-bottom: 1px solid #3a3a3a;
    flex-shrink: 0;
  }

  .new-btn {
    background: transparent; border: 0; border-bottom: 1px solid #3a3a3a;
    color: #4ea0ff; text-align: left; padding: 9px 14px;
    cursor: pointer; font-size: 0.88rem; font-weight: 500;
    display: flex; align-items: center; gap: 8px;
    flex-shrink: 0;
  }
  .new-btn:hover { background: rgba(64, 128, 255, 0.12); }
  .new-btn .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }

  .model-btn {
    background: transparent; border: 0; border-bottom: 1px solid #3a3a3a;
    color: #ccc; text-align: left; padding: 7px 14px;
    cursor: pointer; font-size: 0.82rem;
    flex-shrink: 0;
  }
  .model-btn:hover { background: #353535; color: white; }

  .open-btn {
    background: transparent; border: 0; border-bottom: 1px solid #3a3a3a;
    color: #ddd; text-align: left; padding: 9px 14px;
    cursor: pointer; font-size: 0.88rem;
    display: flex; align-items: center; gap: 8px;
    flex-shrink: 0;
  }
  .open-btn:hover { background: #353535; color: white; }
  .open-btn .folder-icon { font-size: 0.85rem; flex-shrink: 0; }

  .filter-row {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 8px; border-bottom: 1px solid #3a3a3a; flex-shrink: 0;
  }
  .filter-row input {
    flex: 1; min-width: 0; padding: 4px 8px;
    background: #1f1f1f; border: 1px solid #444; border-radius: 4px;
    color: #ddd; font-size: 0.8rem;
  }
  .filter-row input:focus { outline: none; border-color: #4080ff; }
  .filter-count { flex-shrink: 0; font-size: 0.72rem; color: #777; }

  .recents { padding: 4px; overflow-y: auto; flex: 1; }
  .empty { padding: 1rem; text-align: center; color: #666; font-size: 0.82rem; }
  .recent-row { display: flex; align-items: stretch; border-radius: 3px; }
  .recent-row:hover { background: #353535; }
  .recent-row:hover .del { opacity: 1; }
  .recent {
    flex: 1; min-width: 0;
    display: flex; flex-direction: column; align-items: flex-start; gap: 1px;
    background: transparent; border: 0; padding: 6px 8px;
    color: #ddd; cursor: pointer; text-align: left;
  }
  .recent-name { font-size: 0.85rem; }
  .recent-path {
    font-size: 0.7rem; color: #777;
    max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .recent:hover .recent-name { color: white; }
  .del {
    flex-shrink: 0; background: transparent; border: 0;
    color: #888; cursor: pointer; padding: 0 10px;
    opacity: 0; font-size: 1rem; line-height: 1;
  }
  .del:hover { color: #ff6060; }
</style>
