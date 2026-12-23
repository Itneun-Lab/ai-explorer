import { groupsStore } from '../stores/groupsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import { groupUi } from './groupUi.svelte';
import { firstEmptySlot, locate, planDrop, type DragItem, type DropTarget } from './groupModel';
import { TOOL_LABELS } from '../constants';
import type { SessionRow } from '../api/types';

/**
 * 세로탭 그룹 끌어 놓기. A tab (rail row or slot header) goes onto a slot,
 * a group row (its first empty slot) or 미배치; a group row goes before or
 * after another group. What a drop does is decided by groupModel.planDrop —
 * the same rules as the right-click placement.
 *
 * dataTransfer data can't be read during dragover, so the item lives here.
 * Every handler also checks our own MIME type is on the drag, so a file or
 * text dragged in from Explorer is never taken for a stale item.
 */

const MIME = 'application/x-aie-group-item';
const SLOT_MARKS = ['①', '②', '③', '④'];
/** A collapsed group opens after a tab hovers its row this long. */
const PEEK_MS = 600;

export type DropWhere = 'rail' | 'screen';
export interface DropSpot { target: DropTarget; where: DropWhere; ok: boolean }

const spotKey = (t: DropTarget): string =>
  t.kind === 'ungrouped' ? 'u' : t.kind === 'slot' ? `s:${t.groupId}:${t.slot}` : `g:${t.groupId}:${t.after ? 1 : 0}`;
const label = (s: SessionRow): string => s.tabLabel ?? TOOL_LABELS[s.tool];

function ours(e: DragEvent): boolean {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types).includes(MIME);
}

/** A small chip as the drag image — the default would be a whole slot header. */
function setChip(dt: DataTransfer, text: string): void {
  const chip = document.createElement('div');
  chip.textContent = text;
  chip.style.cssText = 'position:fixed;top:-200px;left:-200px;padding:4px 10px;border-radius:4px;'
    + 'background:#2b4f8a;color:#fff;font:12px "Segoe UI",sans-serif;white-space:nowrap;max-width:260px;'
    + 'overflow:hidden;text-overflow:ellipsis;pointer-events:none';
  document.body.appendChild(chip);
  try { dt.setDragImage(chip, 12, 12); } catch { /* default image */ }
  setTimeout(() => chip.remove(), 0);
}

class GroupDrag {
  item = $state<DragItem | null>(null);
  over = $state<DropSpot | null>(null);
  /** Collapsed groups opened for this drag only. */
  peek = $state<ReadonlySet<string>>(new Set());
  private peekTimer: ReturnType<typeof setTimeout> | null = null;
  private peekFor: string | null = null;

  start(e: DragEvent, item: DragItem, text: string): void {
    if (!e.dataTransfer) return;
    e.stopPropagation();
    groupUi.close();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(MIME, item.kind === 'tab' ? item.sid : item.id);
    setChip(e.dataTransfer, text);
    this.item = item;
    this.over = null;
  }

  /** dragover on a drop spot. Claims the event (a spot inside another spot
   *  wins) and accepts it only when letting go would change something. */
  hover(e: DragEvent, target: DropTarget, where: DropWhere): void {
    const item = this.item;
    if (!item || !ours(e)) return;
    e.stopPropagation();
    const ok = planDrop(groupsStore.sorted, groupsStore.arrangement, item, target) !== null;
    if (ok) {
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'move';
    }
    const cur = this.over;
    if (!cur || cur.ok !== ok || cur.where !== where || spotKey(cur.target) !== spotKey(target)) {
      this.over = { target, where, ok };
    }
    this.armPeek(item, target);
  }

  /** dragleave: forget the spot once the pointer has really left it. */
  leave(e: DragEvent): void {
    if (!this.item) return;
    const to = e.relatedTarget as Node | null;
    if (to && (e.currentTarget as Node).contains(to)) return;
    this.over = null;
    this.disarmPeek();
  }

  async drop(e: DragEvent, target: DropTarget): Promise<void> {
    const item = this.item;
    if (!item || !ours(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const plan = planDrop(groupsStore.sorted, groupsStore.arrangement, item, target);
    this.end();
    if (!plan) return;
    try {
      if (plan.kind === 'order') {
        await groupsStore.reorder(plan.order);
        return;
      }
      await groupsStore.applyMoves(plan.moves);
      const screen = groupsStore.screen;
      if (plan.groupId !== null && plan.slot !== null && screen?.kind === 'group' && screen.id === plan.groupId) {
        groupsStore.focusSlot(plan.slot);
      }
    } catch (err) {
      const what = plan.kind === 'order' ? '그룹 순서 바꾸기' : '탭 옮기기';
      toastStore.show(`${what} 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  end(): void {
    this.item = null;
    this.over = null;
    this.disarmPeek();
    if (this.peek.size > 0) this.peek = new Set();
  }

  /** One line saying what letting go here would do (rail footer, slot overlay). */
  readonly hint = $derived.by((): string | null => {
    const item = this.item;
    if (!item) return null;
    const over = this.over;
    if (item.kind === 'group') {
      if (!over || over.target.kind !== 'group') return '다른 그룹의 위나 아래에 놓으면 순서가 바뀝니다.';
      const g = groupsStore.group(over.target.groupId);
      if (!over.ok || !g) return '지금 자리입니다.';
      return over.target.after ? `'${g.name}' 아래로 옮깁니다.` : `'${g.name}' 위로 옮깁니다.`;
    }
    if (!over) return '영역이나 그룹, 미배치 위에 놓으세요.';
    const t = over.target;
    const arr = groupsStore.arrangement;
    const from = locate(arr, item.sid);
    if (t.kind === 'ungrouped') return over.ok ? '그룹에서 빼서 미배치로 옮깁니다.' : '이미 미배치 탭입니다.';
    const g = groupsStore.group(t.groupId);
    const row = arr.slots.get(t.groupId);
    if (!g || !row) return null;
    if (t.kind === 'group') {
      if (over.ok) return `'${g.name}'의 빈 영역 ${SLOT_MARKS[firstEmptySlot(row)] ?? ''}에 놓습니다.`;
      if (from && 'groupId' in from && from.groupId === g.id) return '이미 이 그룹에 있습니다.';
      return `'${g.name}'에 빈 영역이 없습니다. 바꿀 영역 위에 놓으세요.`;
    }
    const occ = row[t.slot] ?? null;
    const at = `'${g.name}' ${SLOT_MARKS[t.slot] ?? ''}`;
    if (!over.ok) return occ?.id === item.sid ? '지금 자리입니다.' : '여기에는 놓을 수 없습니다.';
    if (!occ) return `${at}에 놓습니다.`;
    if (from && 'groupId' in from && from.groupId === g.id) return `${at}의 '${label(occ)}' 탭과 자리를 바꿉니다.`;
    return `${at}에 놓습니다. '${label(occ)}' 탭은 미배치로 옮겨집니다.`;
  });

  private armPeek(item: DragItem, target: DropTarget): void {
    const id = item.kind === 'tab' && target.kind === 'group' ? target.groupId : null;
    if (!id || !groupsStore.group(id)?.collapsed || this.peek.has(id)) {
      if (id !== this.peekFor) this.disarmPeek();
      return;
    }
    if (this.peekFor === id) return;
    this.disarmPeek();
    this.peekFor = id;
    this.peekTimer = setTimeout(() => {
      this.peekTimer = null;
      this.peekFor = null;
      if (this.item) this.peek = new Set([...this.peek, id]);
    }, PEEK_MS);
  }

  private disarmPeek(): void {
    if (this.peekTimer) clearTimeout(this.peekTimer);
    this.peekTimer = null;
    this.peekFor = null;
  }
}

export const groupDrag = new GroupDrag();
