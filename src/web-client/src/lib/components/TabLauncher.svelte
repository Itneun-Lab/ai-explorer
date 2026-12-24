<script lang="ts">
  import NewTabMenu from './NewTabMenu.svelte';
  import NewProjectModal from './NewProjectModal.svelte';
  import FolderPickerModal from './FolderPickerModal.svelte';
  import ToolInstallModal from './ToolInstallModal.svelte';
  import ExistingTabChoiceModal from './ExistingTabChoiceModal.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { historyStore } from '../stores/historyStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { DataUnreachableError } from '../stores/storageStore.svelte';
  import { HttpError } from '../api/httpClient';
  import { slotPaneId, type GroupLayout } from '../groups/groupModel';
  import type { HistoryEntry, SessionRow, Tool } from '../api/types';
  import type { TabModel } from '../../../../shared/tabModel';
  import { modelFields, NO_MODEL_CHOICE } from '../modelChoice';
  import { decideTwin, twinName } from '../twinTab';

  /**
   * 세로탭 그룹's "새 탭": the same 새 탭 menu, new-project / folder pickers
   * and install guide the pane tab bar uses, opening the tab straight into
   * one group slot. (TabBar keeps its own copy so the 영역별 탭 screen is
   * untouched by this feature.)
   */
  let { paneTool, target, measure, onEscape }: {
    /** CLI the slot defaults to (CLI 모드), or null to pick one first. */
    paneTool: Tool | null;
    /** Slot the new tab goes into; null = a lone 미배치 tab. */
    target: { groupId: string; slot: number; layout: GroupLayout } | null;
    measure: () => { cols: number; rows: number };
    /** The 새 탭 menu was closed with Esc: hand the keyboard back. */
    onEscape?: (() => void) | undefined;
  } = $props();

  let menuAnchor = $state<{ x: number; y: number } | null>(null);
  let newProjectTool = $state<Tool | null>(null);
  /** The model and effort picked in the 새 탭 menu for the tab being made. */
  let newProjectChoice = $state<TabModel>(NO_MODEL_CHOICE);
  let folderPickerTool = $state<Tool | null>(null);
  let folderPickerChoice = $state<TabModel>(NO_MODEL_CHOICE);
  let installMissingTool = $state<Tool | null>(null);

  const MENU_WIDTH = 440;

  export function openMenuBelow(r: DOMRect): void {
    const left = Math.max(8, Math.min(r.left + r.width / 2 - MENU_WIDTH / 2, window.innerWidth - MENU_WIDTH - 8));
    menuAnchor = { x: left, y: r.bottom + 4 };
  }

  /** Menu with its top-left corner at (x, y), kept on screen. */
  export function openMenuAt(x: number, y: number): void {
    menuAnchor = {
      x: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - 200)),
    };
  }

  /** "기존 폴더 열기" straight away — only when the slot has a CLI (CLI 모드). */
  export function openExistingFolder(): boolean {
    if (!paneTool) return false;
    folderPickerTool = paneTool;
    return true;
  }

  function basename(path: string): string {
    const cleaned = path.replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]/);
    return parts[parts.length - 1] || cleaned;
  }

  async function goToExisting(s: SessionRow): Promise<void> {
    const name = s.tabLabel ?? s.tool;
    if (s.status === 'orphaned') {
      try {
        const newId = await sessionsStore.acceptRestore(s.id, measure(), { yoloMode: settingsStore.yoloMode });
        groupsStore.showSession(newId);
      } catch (err) {
        toastStore.show(`'${name}' 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else {
      groupsStore.showSession(s.id);
    }
    toastStore.show(`'${name}'은(는) 이미 열려 있어 해당 탭으로 이동했습니다.`);
  }

  type LaunchTarget = { groupId: string; slot: number; layout: GroupLayout } | null;

  async function createTab(tool: Tool, name: string, cwd: string, resume = false, choice: TabModel = NO_MODEL_CHOICE, at: LaunchTarget = target): Promise<void> {
    // Same CLI already open (or closed / 대기) on this folder: claude asks, the
    // other CLIs move there; a model or effort picked for this tab asks for a
    // tab of its own, on a new conversation (see twinTab.ts decideTwin).
    const d = decideTwin(sessionsStore.sessions, tool, cwd, resume, choice);
    if (d.kind === 'go') { await goToExisting(d.twin); return; }
    if (d.kind === 'ask') { twinAsk = { tool, name, cwd, twinId: d.twin.id, twinName: twinName(d.twin), target: at }; return; }
    await startTab(tool, name, cwd, d.resume, choice, at);
  }

  /** The tab itself: no twin check. */
  async function startTab(tool: Tool, name: string, cwd: string, resume: boolean, choice: TabModel, at: LaunchTarget = target): Promise<void> {
    const { cols, rows } = measure();
    try {
      const id = await sessionsStore.create({
        tool, cwd, cols, rows, tabLabel: name, resume, yoloMode: settingsStore.yoloMode, ...modelFields(choice),
        paneId: at ? slotPaneId(at.layout, at.slot) : 'pane-top-left',
        groupId: at?.groupId ?? null,
        groupSlot: at?.slot ?? null,
      });
      await historyStore.add(tool, name, cwd);
      groupsStore.showSession(id);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.message === 'not-installed') {
        void toolAvailabilityStore.refresh();
        installMissingTool = tool;
        return;
      }
      if (err instanceof DataUnreachableError) {
        toastStore.show('데이터 폴더에 접근할 수 없어 새 탭을 열 수 없습니다');
        return;
      }
      toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The window asking what to do with the tab that is already open (claude).
   *  `target` is the slot as it was when the window opened: the `target` prop may
   *  move on (another slot focused) while it is open, and the new tab goes where
   *  it was asked for. */
  let twinAsk = $state<{ tool: Tool; name: string; cwd: string; twinId: string; twinName: string; target: LaunchTarget } | null>(null);

  async function onTwinGoTo(): Promise<void> {
    const ask = twinAsk;
    twinAsk = null;
    if (!ask) return;
    // Looked up again: it may have gone while the window was open — then it is
    // a new tab like any other (and may meet another twin, or none).
    const twin = sessionsStore.sessions.find((s) => s.id === ask.twinId);
    try {
      if (twin && (twin.status === 'running' || twin.status === 'orphaned')) await goToExisting(twin);
      else await createTab(ask.tool, ask.name, ask.cwd, true, NO_MODEL_CHOICE, ask.target);
    } catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /** 새 대화로 하나 더 열기: a tab of its own that does not resume (resume:false — the
   *  folder's newest conversation is the open tab's). */
  async function onTwinNew(): Promise<void> {
    const ask = twinAsk;
    twinAsk = null;
    if (!ask) return;
    try { await startTab(ask.tool, ask.name, ask.cwd, false, NO_MODEL_CHOICE, ask.target); }
    catch (err) { toastStore.show(`탭 생성 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  function onCreateNew(tool: Tool, choice: TabModel): void {
    if (!toolAvailabilityStore.isAvailable(tool)) { installMissingTool = tool; return; }
    newProjectTool = tool;
    newProjectChoice = choice;
  }

  async function onNewProjectConfirm(tool: Tool, name: string): Promise<void> {
    newProjectTool = null;
    const choice = newProjectChoice;
    newProjectChoice = NO_MODEL_CHOICE;
    const base = settingsStore.dataPath ?? '.';
    await createTab(tool, name, `${base.replace(/[\\/]+$/, '')}/${tool}/${name}`, false, choice);
  }

  async function onPickRecent(tool: Tool, entry: HistoryEntry, choice: TabModel): Promise<void> {
    await createTab(tool, entry.name, entry.path, true, choice);
  }

  async function onFolderPickerConfirm(path: string): Promise<void> {
    const tool = folderPickerTool;
    const choice = folderPickerChoice;
    folderPickerTool = null;
    folderPickerChoice = NO_MODEL_CHOICE;
    if (!tool) return;
    await createTab(tool, basename(path) || path, path, true, choice);
  }
</script>

{#if menuAnchor}
  <div class="menu-anchor" style:left={`${menuAnchor.x}px`} style:top={`${menuAnchor.y}px`}>
    <NewTabMenu
      {paneTool}
      {onCreateNew}
      {onPickRecent}
      onOpenExisting={(tool, choice) => { folderPickerTool = tool; folderPickerChoice = choice; }}
      onClose={() => { menuAnchor = null; }}
      {onEscape}
    />
  </div>
{/if}

{#if newProjectTool}
  <NewProjectModal
    initialTool={newProjectTool}
    lockTool={true}
    onConfirm={(tool, name) => void onNewProjectConfirm(tool, name)}
    onCancel={() => { newProjectTool = null; newProjectChoice = NO_MODEL_CHOICE; }}
  />
{/if}

{#if folderPickerTool}
  <FolderPickerModal
    initial={settingsStore.dataPath ?? undefined}
    onConfirm={(path) => void onFolderPickerConfirm(path)}
    onCancel={() => { folderPickerTool = null; folderPickerChoice = NO_MODEL_CHOICE; onEscape?.(); }}
  />
{/if}

{#if installMissingTool}
  <ToolInstallModal tool={installMissingTool} onClose={() => { installMissingTool = null; }} />
{/if}

{#if twinAsk}
  <ExistingTabChoiceModal
    name={twinAsk.twinName}
    onGoTo={() => void onTwinGoTo()}
    onNew={() => void onTwinNew()}
    onCancel={() => { twinAsk = null; onEscape?.(); }}
  />
{/if}

<style>
  .menu-anchor { position: fixed; z-index: 60; }
</style>
