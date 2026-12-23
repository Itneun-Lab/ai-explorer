<script lang="ts">
  import NewTabMenu from './NewTabMenu.svelte';
  import NewProjectModal from './NewProjectModal.svelte';
  import FolderPickerModal from './FolderPickerModal.svelte';
  import ToolInstallModal from './ToolInstallModal.svelte';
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
  let folderPickerTool = $state<Tool | null>(null);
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

  function samePath(a: string, b: string): boolean {
    const norm = (p: string): string => p.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
    return norm(a) === norm(b);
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

  async function createTab(tool: Tool, name: string, cwd: string, resume = false): Promise<void> {
    const existing = sessionsStore.sessions.find((s) =>
      s.tool === tool && samePath(s.cwd, cwd) && (s.status === 'running' || s.status === 'orphaned'));
    if (existing) { await goToExisting(existing); return; }
    const { cols, rows } = measure();
    try {
      const id = await sessionsStore.create({
        tool, cwd, cols, rows, tabLabel: name, resume, yoloMode: settingsStore.yoloMode,
        paneId: target ? slotPaneId(target.layout, target.slot) : 'pane-top-left',
        groupId: target?.groupId ?? null,
        groupSlot: target?.slot ?? null,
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

  function onCreateNew(tool: Tool): void {
    if (!toolAvailabilityStore.isAvailable(tool)) { installMissingTool = tool; return; }
    newProjectTool = tool;
  }

  async function onNewProjectConfirm(tool: Tool, name: string): Promise<void> {
    newProjectTool = null;
    const base = settingsStore.dataPath ?? '.';
    await createTab(tool, name, `${base.replace(/[\\/]+$/, '')}/${tool}/${name}`);
  }

  async function onPickRecent(tool: Tool, entry: HistoryEntry): Promise<void> {
    await createTab(tool, entry.name, entry.path, true);
  }

  async function onFolderPickerConfirm(path: string): Promise<void> {
    const tool = folderPickerTool;
    folderPickerTool = null;
    if (!tool) return;
    await createTab(tool, basename(path) || path, path, true);
  }
</script>

{#if menuAnchor}
  <div class="menu-anchor" style:left={`${menuAnchor.x}px`} style:top={`${menuAnchor.y}px`}>
    <NewTabMenu
      {paneTool}
      {onCreateNew}
      {onPickRecent}
      onOpenExisting={(tool) => { folderPickerTool = tool; }}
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
    onCancel={() => { newProjectTool = null; }}
  />
{/if}

{#if folderPickerTool}
  <FolderPickerModal
    initial={settingsStore.dataPath ?? undefined}
    onConfirm={(path) => void onFolderPickerConfirm(path)}
    onCancel={() => { folderPickerTool = null; }}
  />
{/if}

{#if installMissingTool}
  <ToolInstallModal tool={installMissingTool} onClose={() => { installMissingTool = null; }} />
{/if}

<style>
  .menu-anchor { position: fixed; z-index: 60; }
</style>
