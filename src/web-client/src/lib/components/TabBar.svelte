<script lang="ts">
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { historyStore } from '../stores/historyStore.svelte';
  import { activityStore } from '../stores/activityStore.svelte';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { contextStore } from '../stores/contextStore.svelte';
  import { contextLabel, contextLevel, contextTitle } from '../contextText';
  import { toastStore } from '../stores/toastStore.svelte';
  import { tabNoteStore, noteButtonTitle } from '../stores/tabNoteStore.svelte';
  import { DataUnreachableError } from '../stores/storageStore.svelte';
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { HttpError } from '../api/httpClient';
  import Tab from './Tab.svelte';
  import TabSwitcher from './TabSwitcher.svelte';
  import NewTabMenu from './NewTabMenu.svelte';
  import NewProjectModal from './NewProjectModal.svelte';
  import TabMenu from './TabMenu.svelte';
  import FolderPickerModal from './FolderPickerModal.svelte';
  import ToolInstallModal from './ToolInstallModal.svelte';
  import ExistingTabChoiceModal from './ExistingTabChoiceModal.svelte';
  import { paneCellDimensions } from '../terminal/measure';
  import { getInstance } from '../terminal/instanceRegistry';
  import { leaveStoppedActive, renameTab, RESTART_TAB_LABEL, togglePin } from '../tabActions';
  import { menuBelowButton } from '../tabMenu';
  import { isStandby, type Tool, type HistoryEntry, type SessionRow } from '../api/types';
  import { modelBadge, type TabModel } from '../../../../shared/tabModel';
  import { modelFields, NO_MODEL_CHOICE } from '../modelChoice';
  import { decideTwin, twinName } from '../twinTab';
  import { standbyFocus } from '../stores/standbyFocus.svelte';

  let { paneId }: { paneId: PaneId } = $props();

  // Display order: pinned tabs first (pin order), then the rest.
  const visible = $derived(sessionsStore.tabsInPane(paneId));
  const pinnedTabs = $derived(visible.filter((s) => s.pinnedAt != null));
  const unpinnedTabs = $derived(visible.filter((s) => s.pinnedAt == null));
  const activeSid = $derived(layoutStore.getActive(paneId));
  /** Context size of the active tab (claude/codex only; null: no label). */
  const activeContext = $derived(activeSid ? contextStore.get(activeSid) : null);
  const activeNote = $derived(activeSid ? sessionsStore.sessions.find((x) => x.id === activeSid)?.tabNote ?? null : null);
  // free 모드에서는 pane에 고정 도구가 없다 — NewTabMenu가 CLI 선택 단계부터
  // 시작하도록 null을 넘긴다. 할당값 자체는 보존되어 CLI 모드 복귀 시 복원.
  const paneTool = $derived(
    settingsStore.paneMode === 'free' ? null : settingsStore.toolForPane(paneId),
  );

  let menuOpen = $state(false);
  let menuAnchor = $state<{ x: number; y: number } | null>(null);

  let newProjectOpen = $state(false);
  /** Tool the project modal will create with — null means show tool picker. */
  let newProjectTool = $state<Tool | null>(null);
  /** The model and effort picked in the 새 탭 menu for the tab being made. */
  let newProjectChoice = $state<TabModel>(NO_MODEL_CHOICE);

  /** Folder picker (open existing folder as new tab). */
  let folderPickerOpen = $state(false);
  let folderPickerTool = $state<Tool | null>(null);
  let folderPickerChoice = $state<TabModel>(NO_MODEL_CHOICE);

  /** The tab's right-click menu and the questions behind it (TabMenu). */
  let ctx = $state<{ sid: string; x: number; y: number } | null>(null);
  let tabMenu: TabMenu | undefined = $state(undefined);

  let draggingId = $state<string | null>(null);

  // Clear the activity dot the moment a tab becomes active — regardless of
  // HOW it was activated (click here, Ctrl+Tab in KeyboardShortcuts, restore
  // fallback). Keying off activeSid centrally avoids chasing every setActive
  // call site.
  $effect(() => {
    if (activeSid) { activityStore.clear(activeSid); workStateStore.markSeen(activeSid); }
  });

  function openMenu(ev: MouseEvent): void {
    // Stop the opening click from bubbling to the window-level listener
    // NewTabMenu registers on mount — otherwise the same click closes the menu.
    ev.stopPropagation();
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    // The menu is ~440px wide; align its right edge to the button's right
    // edge so it doesn't run off-screen when the button sits at the pane edge.
    menuAnchor = menuBelowButton(r, 440, 4);
    menuOpen = true;
  }

  /** The empty-pane buttons (Pane.svelte) open the same 새 탭 menu, centred
   *  under the button that was clicked. */
  export function openMenuBelow(r: DOMRect): void {
    const MENU_WIDTH = 440;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - MENU_WIDTH / 2, window.innerWidth - MENU_WIDTH - 8));
    menuAnchor = { x: left, y: r.bottom + 4 };
    menuOpen = true;
  }

  /** "기존 폴더 열기" straight from the empty pane — only when the pane has a
   *  CLI of its own (CLI 모드); free 모드 picks the CLI in the menu first. */
  export function openExistingFolder(): boolean {
    if (!paneTool) return false;
    onOpenExisting(paneTool);
    return true;
  }

  function paneDimensions(): { cols: number; rows: number } {
    return paneCellDimensions(tabsEl?.closest('.pane') as HTMLElement | null);
  }

  /**
   * @param resume Pass true when opening an existing folder that may have a
   *   prior CLI conversation we want to pick up (Claude --continue, etc).
   *   False for fresh project folders that we just created.
   */
  async function createTab(tool: Tool, name: string, cwd: string, resume = false, choice: TabModel = NO_MODEL_CHOICE): Promise<void> {
    // Same CLI already open (or faded/suspended) on this folder: not a twin
    // tab by default — twins resumed the same conversation (--continue) and,
    // once one was idle-suspended, showed up as the same tab twice. claude
    // asks (move there, or a new conversation in a tab of its own); the other
    // CLIs move there. Not when a model or effort was picked for this one:
    // that asks for a tab of its own, which must start a new conversation
    // (see twinTab.ts decideTwin).
    const d = decideTwin(sessionsStore.sessions, tool, cwd, resume, choice);
    if (d.kind === 'go') { await goToExisting(d.twin); return; }
    if (d.kind === 'ask') { twinAsk = { tool, name, cwd, twinId: d.twin.id, twinName: twinName(d.twin) }; return; }
    await startTab(tool, name, cwd, d.resume, choice);
  }

  /** The tab itself: no twin check. */
  async function startTab(tool: Tool, name: string, cwd: string, resume: boolean, choice: TabModel): Promise<void> {
    const { cols, rows } = paneDimensions();
    try {
      const id = await sessionsStore.create({
        tool, cwd, cols, rows, paneId, tabLabel: name, resume,
        yoloMode: settingsStore.yoloMode, ...modelFields(choice),
      });
      await historyStore.add(tool, name, cwd);
      layoutStore.setActive(paneId, id);
    } catch (err) {
      // Tool wasn't on PATH at spawn time — daemon returns 409 with
      // body { error: 'not-installed', tool }. HttpError lifts that into
      // err.message via messageFromBody, so we branch on it here. Refresh
      // the availability cache (daemon's 5-min cache may have been stale)
      // and open the install-guide dialog. No toast — the modal IS the feedback.
      if (err instanceof HttpError && err.status === 409 && err.message === 'not-installed') {
        void toolAvailabilityStore.refresh();
        installMissingTool = tool;
        return;
      }
      if (err instanceof DataUnreachableError) {
        toastStore.show('데이터 폴더에 접근할 수 없어 새 탭을 열 수 없습니다');
        return;
      }
      throw err;
    }
  }

  /** The window asking what to do with the tab that is already open (claude). */
  let twinAsk = $state<{ tool: Tool; name: string; cwd: string; twinId: string; twinName: string } | null>(null);

  async function onTwinGoTo(): Promise<void> {
    const ask = twinAsk;
    twinAsk = null;
    if (!ask) return;
    // Looked up again: it may have gone while the window was open — then it is
    // a new tab like any other (and may meet another twin, or none).
    const twin = sessionsStore.sessions.find((s) => s.id === ask.twinId);
    try {
      if (twin && (twin.status === 'running' || twin.status === 'orphaned')) await goToExisting(twin);
      else await createTab(ask.tool, ask.name, ask.cwd, true);
    } catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /** 새 대화로 하나 더 열기: a tab of its own that does not resume (resume:false — the
   *  folder's newest conversation is the open tab's). */
  async function onTwinNew(): Promise<void> {
    const ask = twinAsk;
    twinAsk = null;
    if (!ask) return;
    try { await startTab(ask.tool, ask.name, ask.cwd, false, NO_MODEL_CHOICE); }
    catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  async function goToExisting(s: SessionRow): Promise<void> {
    const label = s.tabLabel ?? s.tool;
    if (s.paneId === paneId || !s.paneId) {
      await activateOrRestore(s);
    } else {
      // Lives in another pane — switch there rather than moving it.
      const target = s.paneId as PaneId;
      layoutStore.setFocused(target);
      if (s.status === 'orphaned' && !isStandby(s)) {
        try {
          const newId = await sessionsStore.acceptRestore(s.id, paneDimensions(), { yoloMode: settingsStore.yoloMode });
          layoutStore.setActive(target, newId);
        } catch (err) {
          toastStore.show(`'${label}' 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      } else {
        layoutStore.setActive(target, s.id);
      }
    }
    toastStore.show(`'${label}'은(는) 이미 열려 있어 해당 탭으로 이동했습니다.`);
  }

  /** Modal state — the install-guide dialog when a tool is missing. */
  let installMissingTool = $state<Tool | null>(null);

  /** Opens NewProjectModal locked to a specific tool, OR the install guide
   *  if the tool is known to be missing. */
  function onCreateNew(tool: Tool, choice: TabModel): void {
    if (!toolAvailabilityStore.isAvailable(tool)) {
      installMissingTool = tool;
      return;
    }
    newProjectTool = tool;
    newProjectChoice = choice;
    newProjectOpen = true;
  }

  async function onNewProjectConfirm(tool: Tool, name: string): Promise<void> {
    newProjectOpen = false;
    newProjectTool = null;
    const choice = newProjectChoice;
    newProjectChoice = NO_MODEL_CHOICE;
    const base = settingsStore.dataPath ?? '.';
    const cwd = `${base.replace(/[\\/]+$/, '')}/${tool}/${name}`;
    try { await createTab(tool, name, cwd, false, choice); }
    catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  async function onPickRecent(tool: Tool, entry: HistoryEntry, choice: TabModel): Promise<void> {
    // Recent picks reopen a previously-used folder, so resume prior history.
    try { await createTab(tool, entry.name, entry.path, true, choice); }
    catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /** "기존 폴더 열기" — opens the folder picker. */
  function onOpenExisting(tool: Tool, choice: TabModel = NO_MODEL_CHOICE): void {
    folderPickerTool = tool;
    folderPickerChoice = choice;
    folderPickerOpen = true;
  }

  /** Strip trailing separators, return the last path segment. Falls back to the
   *  full path for edge cases like a drive root ("D:\\"). */
  function basename(path: string): string {
    const cleaned = path.replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]/);
    return parts[parts.length - 1] || cleaned;
  }

  async function onFolderPickerConfirm(path: string): Promise<void> {
    folderPickerOpen = false;
    const tool = folderPickerTool;
    const choice = folderPickerChoice;
    folderPickerTool = null;
    folderPickerChoice = NO_MODEL_CHOICE;
    if (!tool) return;
    const name = basename(path) || path;
    // Existing folder → resume prior conversation if the CLI has one stored.
    try { await createTab(tool, name, path, true, choice); }
    catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  // ─── Lazy restore on click ─────────────────────────────────────────────
  // Track which orphan ids are currently waking up so the UI can show a
  // spinner and we don't fire concurrent acceptRestore for the same tab.
  let restoringIds = $state<Set<string>>(new Set());

  /** The tab menu was closed with Esc: the keyboard goes back from the tab
   *  to what this pane shows (its terminal, or the 대기 screen). */
  function keyboardToTerminal(): void {
    const a = document.activeElement as HTMLElement | null;
    if (a && tabsEl?.closest('.pane')?.contains(a) && !a.matches('input, textarea')) a.blur();
    const s = activeSid ? sessionsStore.sessions.find((x) => x.id === activeSid) : undefined;
    if (!s) return;
    if (s.status === 'running') getInstance(s.id)?.focus();
    else if (isStandby(s)) standbyFocus.request();
  }

  async function activateOrRestore(s: SessionRow): Promise<void> {
    // A 대기 tab is only shown: the pane offers "키를 누르면 이어서 시작"
    // (Pane.svelte), so a look at it doesn't start the CLI.
    if (s.status !== 'orphaned' || isStandby(s)) {
      layoutStore.setActive(paneId, s.id);
      // Clicked again while already shown: the click put the keyboard on
      // the tab itself; give it back to the 대기 screen.
      if (isStandby(s)) standbyFocus.request();
      return;
    }
    if (restoringIds.has(s.id)) return; // already in-flight
    restoringIds = new Set(restoringIds).add(s.id);
    try {
      const newId = await sessionsStore.acceptRestore(s.id, paneDimensions(), {
        yoloMode: settingsStore.yoloMode,
      });
      layoutStore.setActive(paneId, newId);
    } catch (err) {
      toastStore.show(`'${s.tabLabel ?? s.tool}' 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      const next = new Set(restoringIds);
      next.delete(s.id);
      restoringIds = next;
    }
  }

  function openContext(sid: string, x: number, y: number): void {
    ctx = { sid, x, y };
  }

  /** 탭 다시 시작 — entry from the trailing ↻ button, for the active tab. Only
   *  meaningful for a running session in this pane; orphaned tabs route
   *  through acceptRestore on click and never reach here. */
  function requestRestartActive(): void {
    if (activeSid) tabMenu?.requestRestart(activeSid);
  }

  function onDragStart(s: SessionRow, ev: DragEvent): void {
    draggingId = s.id;
    ev.dataTransfer?.setData('text/plain', s.id);
    ev.dataTransfer!.effectAllowed = 'move';
  }
  function onDragEnd(): void { draggingId = null; }

  // ─── Tabs scroll handling ───────────────────────────────────────────
  let tabsEl: HTMLElement | undefined = $state(undefined);
  /** Pinned tabs shown beside the list header while collapsed. */
  let pinnedEl: HTMLElement | undefined = $state(undefined);
  let hasOverflow = $state(false);
  let pinnedOverflow = $state(false);

  function updateOverflow(): void {
    hasOverflow = !!tabsEl && tabsEl.scrollWidth - tabsEl.clientWidth > 1;
    pinnedOverflow = !!pinnedEl && pinnedEl.scrollWidth - pinnedEl.clientWidth > 1;
  }

  // Recompute overflow whenever the visible-tab list changes — runs after the
  // DOM patch so scrollWidth reflects the new layout.
  $effect(() => {
    visible.length; pinnedTabs.length; // deps
    queueMicrotask(updateOverflow);
  });

  $effect(() => {
    const els = [tabsEl, pinnedEl].filter((e): e is HTMLElement => !!e);
    if (els.length === 0) return;
    const ro = new ResizeObserver(() => { updateOverflow(); revealActiveTab(); });
    for (const e of els) ro.observe(e);
    return () => ro.disconnect();
  });

  // 설정 › 탭 표시 방식: 'list' always collapses to pinned tabs + one header
  // with a dropdown, 'auto' only while the horizontal strip overflows. The
  // full strip stays mounted (hidden, same width) while collapsed so overflow
  // keeps being measured and 'auto' can switch back once tabs fit again.
  const collapsed = $derived(
    settingsStore.tabStyle === 'list' || (settingsStore.tabStyle === 'auto' && hasOverflow),
  );
  /** The strip the user actually sees and scrolls. */
  const scroller = $derived<HTMLElement | undefined>(collapsed ? pinnedEl : tabsEl);
  const showScrollBtns = $derived(collapsed ? pinnedOverflow : hasOverflow);

  // Keep the active tab inside the strip. A new tab is appended at the right
  // end, so with an overflowing strip it opened (and took focus) off-screen.
  // Scroll the strip itself rather than element.scrollIntoView(), which would
  // also nudge overflow:hidden ancestors (pane / layout grid).
  function revealActiveTab(): void {
    const el = scroller;
    const tab = el?.querySelector<HTMLElement>('.tab.active');
    if (!el || !tab) return;
    const strip = el.getBoundingClientRect();
    const r = tab.getBoundingClientRect();
    const left = r.left - strip.left + el.scrollLeft;
    const right = left + r.width;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  }

  $effect(() => {
    activeSid; visible.length; scroller; // deps — runs after the DOM patch
    revealActiveTab();
  });

  function scrollTabs(delta: number): void {
    scroller?.scrollBy({ left: delta, behavior: 'smooth' });
  }

  function onStripWheel(e: WheelEvent): void {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).scrollBy({ left: e.deltaY });
  }

  // The list header names the active tab; while a pinned tab is active it
  // keeps showing the last list tab used, so one click returns to it.
  let lastUnpinnedSid = $state<string | null>(null);
  $effect(() => {
    if (activeSid && unpinnedTabs.some((s) => s.id === activeSid)) lastUnpinnedSid = activeSid;
  });
  const headerSid = $derived(
    unpinnedTabs.some((s) => s.id === activeSid)
      ? activeSid
      : (unpinnedTabs.find((s) => s.id === lastUnpinnedSid) ?? unpinnedTabs[0])?.id ?? null,
  );
</script>

<nav class="tab-row">
  {#if settingsStore.paneMode !== 'free'}
    <span
      class="pane-title"
      class:empty={!paneTool}
      style:--pane-tool-color={paneTool ? TOOL_COLORS[paneTool] : '#666'}
      title={paneTool ? `이 페인의 기본 도구: ${paneTool}` : '도구 미지정 (설정에서 변경)'}
    >
      {paneTool ? TOOL_LABELS[paneTool].toUpperCase() : '미지정'}
    </span>
  {/if}

  {#snippet tab(s: SessionRow)}
    <Tab
      tool={s.tool}
      label={s.tabLabel ?? s.tool}
      badge={modelBadge(s)}
      active={s.id === activeSid}
      dragging={draggingId === s.id}
      orphaned={s.status === 'orphaned' && !isStandby(s)}
      standby={isStandby(s)}
      loading={restoringIds.has(s.id)}
      activity={!workStateStore.tracked(s.id) && activityStore.has(s.id)}
      workSid={s.id}
      infoSid={s.id}
      infoCliId={s.cliSessionId}
      pinned={s.pinnedAt != null}
      onActivate={() => void activateOrRestore(s)}
      onClose={() => tabMenu?.requestClose(s)}
      onTogglePin={() => void togglePin(s)}
      onRename={(next) => void renameTab(s.id, next)}
      onContextMenu={(x, y) => openContext(s.id, x, y)}
      onDragStart={(ev) => onDragStart(s, ev)}
      onDragEnd={onDragEnd}
    />
  {/snippet}

  <div class="tabs-area">
  {#if collapsed}
    {#if pinnedTabs.length > 0}
      <div class="pinned-strip" bind:this={pinnedEl} role="tablist" tabindex="-1" onwheel={onStripWheel}>
        {#each pinnedTabs as s (s.id)}{@render tab(s)}{/each}
      </div>
    {/if}
    {#if unpinnedTabs.length > 0}
      <TabSwitcher
        sessions={unpinnedTabs}
        activeSid={activeSid ?? null}
        {headerSid}
        {restoringIds}
        hasActivity={(sid) => !workStateStore.tracked(sid) && activityStore.has(sid)}
        onActivate={(s) => void activateOrRestore(s)}
        onClose={(s) => tabMenu?.requestClose(s)}
        onTogglePin={(s) => void togglePin(s)}
        onContextMenu={openContext}
        dragging={draggingId !== null && draggingId === headerSid}
        onDragStart={onDragStart}
        {onDragEnd}
      />
    {/if}
  {/if}
  <div class="tabs" class:measuring={collapsed} aria-hidden={collapsed} bind:this={tabsEl} role="tablist" tabindex="-1" onwheel={onStripWheel}>
    {#each visible as s (s.id)}{@render tab(s)}{/each}
  </div>
  </div>

  <div class="trailing">
    {#if activeContext}
      <span class="ctx {contextLevel(activeContext)}" title={contextTitle(activeContext)}>{contextLabel(activeContext)}</span>
    {/if}
    {#if showScrollBtns}
      <button class="scroll-btn" onclick={() => scrollTabs(-160)} title="이전 탭들" aria-label="이전 탭들">‹</button>
      <button class="scroll-btn" onclick={() => scrollTabs(160)} title="다음 탭들" aria-label="다음 탭들">›</button>
    {/if}
    <button class="new" onclick={openMenu}>+ ▾</button>
    <button
      class="restart"
      onclick={requestRestartActive}
      disabled={!activeSid || (sessionsStore.sessions.find((x) => x.id === activeSid)?.status !== 'running')}
      title={RESTART_TAB_LABEL}
      aria-label={RESTART_TAB_LABEL}
    >↻</button>
    <button
      class="note"
      class:has={!!activeNote}
      onclick={() => { if (activeSid) tabNoteStore.open(activeSid); }}
      disabled={!activeSid}
      title={noteButtonTitle(activeNote)}
      aria-label={activeNote ? '메모 보기' : '메모 쓰기'}
    >✎</button>
    {#if layoutStore.mode !== 'single'}
      <button
        class="max"
        onclick={() => { layoutStore.toggleMaximize(paneId); keyboardToTerminal(); }}
        title={layoutStore.maximizedPaneId === paneId ? '복원' : '최대화'}
        aria-label={layoutStore.maximizedPaneId === paneId ? '복원' : '최대화'}
      >
        {layoutStore.maximizedPaneId === paneId ? '◱' : '◰'}
      </button>
    {/if}
  </div>
</nav>

{#if menuOpen && menuAnchor}
  <div class="menu-anchor" style:left={`${menuAnchor.x}px`} style:top={`${menuAnchor.y}px`}>
    <NewTabMenu
      paneTool={paneTool}
      onCreateNew={onCreateNew}
      onPickRecent={onPickRecent}
      onOpenExisting={onOpenExisting}
      onClose={() => { menuOpen = false; menuAnchor = null; }}
      onEscape={keyboardToTerminal}
    />
  </div>
{/if}

{#if newProjectOpen && newProjectTool}
  <NewProjectModal
    initialTool={newProjectTool}
    lockTool={true}
    onConfirm={onNewProjectConfirm}
    onCancel={() => { newProjectOpen = false; newProjectTool = null; newProjectChoice = NO_MODEL_CHOICE; }}
  />
{/if}

{#if folderPickerOpen}
  <FolderPickerModal
    initial={settingsStore.dataPath ?? undefined}
    onConfirm={onFolderPickerConfirm}
    onCancel={() => { folderPickerOpen = false; folderPickerTool = null; folderPickerChoice = NO_MODEL_CHOICE; keyboardToTerminal(); }}
  />
{/if}

{#if installMissingTool}
  <ToolInstallModal
    tool={installMissingTool}
    onClose={() => { installMissingTool = null; }}
  />
{/if}

{#if twinAsk}
  <ExistingTabChoiceModal
    name={twinAsk.twinName}
    onGoTo={() => void onTwinGoTo()}
    onNew={() => void onTwinNew()}
    onCancel={() => { twinAsk = null; keyboardToTerminal(); }}
  />
{/if}

<TabMenu
  bind:this={tabMenu}
  variant="pane"
  menu={ctx}
  onMenuClose={() => (ctx = null)}
  onMenuEscape={keyboardToTerminal}
  dims={() => paneDimensions()}
  restarted={(newId) => layoutStore.setActive(paneId, newId)}
  restartStopped={(sid) => leaveStoppedActive(paneId, sid)}
/>

<style>
  .tab-row {
    position: relative;
    display: flex;
    align-items: flex-end;
    gap: 2px;
    padding: 4px 6px 0 10px;
    background: #252525;
    border-bottom: 1px solid #3a3a3a;
    min-height: 34px;
    min-width: 0;
  }
  .tabs-area {
    position: relative;
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: flex-end;
  }
  /* Collapsed (목록 표시): keep the strip laid out at full width so its
     overflow stays measurable, but invisible and inert. */
  .pinned-strip {
    flex: 0 1 auto;
    min-width: 0;
    display: flex;
    gap: 2px;
    align-items: flex-end;
    margin-right: 4px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .pinned-strip::-webkit-scrollbar { display: none; }
  .tabs.measuring {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
  }
  .tabs {
    flex: 1;
    min-width: 0;
    display: flex;
    gap: 2px;
    align-items: flex-end;
    overflow-x: auto;
    overflow-y: hidden;
    /* Hide scrollbar (Electron behaviour) — user scrolls with wheel/trackpad/buttons. */
    scrollbar-width: none;
  }
  .tabs::-webkit-scrollbar { display: none; }

  .pane-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex-shrink: 0;
    padding: 0 12px 4px 2px;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.6px;
    text-transform: uppercase;
    color: var(--pane-tool-color, #666);
    user-select: none;
    pointer-events: auto;
    cursor: default;
  }
  .pane-title::before {
    content: '';
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  .pane-title.empty { color: #666; }

  .trailing {
    margin-bottom: 2px;
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .ctx {
    flex-shrink: 0;
    white-space: nowrap;
    margin-right: 6px;
    font-size: 0.72rem;
    color: #888;
    user-select: none;
    cursor: default;
  }
  .ctx.warn { color: #ffa067; }
  .ctx.danger { color: #ff6060; }
  .new, .restart, .note, .max, .scroll-btn {
    background: transparent;
    color: #aaa;
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;
    line-height: 1.2;
  }
  .new { padding: 3px 10px; font-size: 0.9rem; }
  .restart { padding: 3px 8px; font-size: 1rem; line-height: 1; }
  .restart:disabled { opacity: 0.35; cursor: default; color: #666; }
  .max { padding: 3px 8px; font-size: 0.95rem; }
  /* 탭 메모: faint when the tab has none (still clickable to write one),
     amber when it has one. */
  .note { padding: 3px 7px; font-size: 0.95rem; line-height: 1; color: #777; opacity: 0.55; }
  .note.has { color: #f0b84a; opacity: 1; }
  .note.has:hover:not(:disabled) { color: #ffcc66; }
  .note:disabled { opacity: 0.25; cursor: default; }
  .scroll-btn {
    padding: 0 8px;
    font-size: 1.1rem;
    line-height: 1;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .new:hover, .restart:hover:not(:disabled), .note:hover:not(:disabled), .max:hover, .scroll-btn:hover {
    background: #353535; color: #ddd; border-color: #444;
  }
  .menu-anchor { position: fixed; z-index: 60; }
</style>
