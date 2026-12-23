import { compareTabOrder, type SessionRow, type TabGroupDto, type GroupMoveDto } from '../api/types';
import { FOUR_PANE_IDS, TWO_PANE_IDS } from '../constants';

/**
 * 세로탭 그룹 화면 구성의 순수 규칙. A group is one screen of 2 or 4 slots
 * holding at most one tab each; tabs in no group are "미배치" and each shows
 * alone. Storage (groupId/groupSlot on the session row) can hold anything —
 * a group that was deleted, a slot past a shrunken split, two tabs claiming
 * one slot — so every view goes through arrange(), which settles those into
 * a consistent picture without touching the sessions themselves.
 *
 * 그룹 닫기: a group with closedAt is hidden — no screen, no rail row — and
 * its tabs go with it (they are neither in a slot nor 미배치). Group and tabs
 * are kept as they were; 최근 그룹 열기 clears closedAt. A tab of it that is
 * running again (reopened from 영역별 탭, a schedule, a restore) means the
 * group is open, as the daemon also decides when it starts a tab.
 */

export type GroupLayout = 'two' | 'four';
export type TabGroup = TabGroupDto;
export type GroupMove = GroupMoveDto;
export type Screen = { kind: 'group'; id: string } | { kind: 'tab'; id: string };

export interface Arrangement {
  /** groupId → one entry per slot (null = empty). Open groups only. */
  slots: Map<string, (SessionRow | null)[]>;
  /** Live tabs in no (valid) group, in tab-bar order (tabOrder). */
  ungrouped: SessionRow[];
  /** Closed groups → their live tabs. Shown nowhere; kept out of 미배치. */
  hidden: Map<string, SessionRow[]>;
}

export function slotCount(layout: GroupLayout): 2 | 4 {
  return layout === 'two' ? 2 : 4;
}

/** The pane a slot corresponds to in the 영역별 탭 layout — new tabs opened
 *  in a slot get this paneId, so switching the screen style back puts them
 *  somewhere sensible. */
export function slotPaneId(layout: GroupLayout, slot: number): string {
  const ids = layout === 'two' ? TWO_PANE_IDS : FOUR_PANE_IDS;
  return ids[Math.max(0, Math.min(slot, ids.length - 1))]!;
}

export function sortGroups(groups: readonly TabGroup[]): TabGroup[] {
  return [...groups].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const isLive = (s: SessionRow): boolean => s.status === 'running' || s.status === 'orphaned';

/** The groups that are open: not closed, or closed but with a running tab. */
function openGroups(groups: readonly TabGroup[], sessions: readonly SessionRow[]): TabGroup[] {
  const running = new Set<string>();
  for (const s of sessions) if (s.status === 'running' && s.groupId != null) running.add(s.groupId);
  return groups.filter((g) => g.closedAt == null || running.has(g.id));
}

/** `groups` that arrange() put on screen (it decides what is open). */
export function openIn(groups: readonly TabGroup[], arr: Arrangement): TabGroup[] {
  return groups.filter((g) => arr.slots.has(g.id));
}

/** The closed groups (hidden by 그룹 닫기), the most recently closed first. */
export function closedGroupsOf(groups: readonly TabGroup[], arr: Arrangement): TabGroup[] {
  return groups
    .filter((g) => g.closedAt != null && !arr.slots.has(g.id))
    .sort((a, b) => b.closedAt! - a.closedAt! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** "방금" / "5분 전" / "3시간 전" / "2일 전" for the closed-group list. */
export function closedAgo(closedAt: number, now: number): string {
  const min = Math.floor((now - closedAt) / 60_000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  return `${Math.floor(hr / 24)}일 전`;
}

export function arrange(groups: readonly TabGroup[], sessions: readonly SessionRow[]): Arrangement {
  const open = openGroups(groups, sessions);
  const openIds = new Set(open.map((x) => x.id));
  const slots = new Map<string, (SessionRow | null)[]>();
  for (const grp of open) slots.set(grp.id, new Array<SessionRow | null>(slotCount(grp.layout)).fill(null));
  const hidden = new Map<string, SessionRow[]>();
  for (const grp of groups) if (!openIds.has(grp.id)) hidden.set(grp.id, []);
  const live = sessions.filter(isLive);
  // A tab of a closed group is hidden with it — never turned loose into 미배치.
  const hiddenIds = new Set<string>();
  for (const s of live) {
    const away = s.groupId != null ? hidden.get(s.groupId) : undefined;
    if (away) { away.push(s); hiddenIds.add(s.id); }
  }
  // Clash winner: a running tab beats a suspended one, then the most
  // recently seen. Decide in that order, then report losers in list order.
  const claimants = live
    .filter((s) => s.groupId != null && s.groupSlot != null && slots.has(s.groupId))
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.lastSeenAt - a.lastSeenAt);
  const placed = new Set<string>();
  for (const s of claimants) {
    const row = slots.get(s.groupId!)!;
    const slot = s.groupSlot!;
    if (Number.isInteger(slot) && slot >= 0 && slot < row.length && row[slot] === null) {
      row[slot] = s;
      placed.add(s.id);
    }
  }
  return { slots, hidden, ungrouped: live.filter((s) => !placed.has(s.id) && !hiddenIds.has(s.id)).sort(compareTabOrder) };
}

export function locate(arr: Arrangement, sid: string): { groupId: string; slot: number } | { ungrouped: true } | null {
  for (const [groupId, row] of arr.slots) {
    const slot = row.findIndex((r) => r?.id === sid);
    if (slot >= 0) return { groupId, slot };
  }
  return arr.ungrouped.some((s) => s.id === sid) ? { ungrouped: true } : null;
}

/** Put `sid` into `groupId`'s `slot`. Whoever sits there swaps into `sid`'s
 *  old slot when both are in that group; otherwise it goes to 미배치 — a
 *  displaced tab is never closed. */
export function placeMoves(arr: Arrangement, sid: string, groupId: string, slot: number): GroupMove[] {
  const row = arr.slots.get(groupId);
  if (!row || slot < 0 || slot >= row.length) return [];
  const occupant = row[slot];
  if (occupant?.id === sid) return [];
  const from = locate(arr, sid);
  const moves: GroupMove[] = [];
  if (occupant) {
    if (from && 'groupId' in from && from.groupId === groupId) moves.push({ id: occupant.id, groupId, slot: from.slot });
    else moves.push({ id: occupant.id, groupId: null, slot: null });
  }
  moves.push({ id: sid, groupId, slot });
  return moves;
}

export function unassignMoves(sid: string): GroupMove[] {
  return [{ id: sid, groupId: null, slot: null }];
}

/** Tabs that no longer fit when `group` changes to `layout`. */
export function shrinkDisplaced(arr: Arrangement, group: TabGroup, layout: GroupLayout): SessionRow[] {
  const row = arr.slots.get(group.id) ?? [];
  return row.slice(slotCount(layout)).filter((r): r is SessionRow => r !== null);
}

export function firstEmptySlot(row: readonly (SessionRow | null)[], prefer?: number | null): number {
  if (prefer != null && prefer >= 0 && prefer < row.length && row[prefer] === null) return prefer;
  return row.findIndex((r) => r === null);
}

/** Where a tab opened from outside the screen (aie, 탐색기 우클릭, 닫은 탭
 *  다시 열기) goes: the current group's focused slot if empty, else its first
 *  empty slot. null → open it as a lone 미배치 tab. */
export function launchTarget(
  groups: readonly TabGroup[], arr: Arrangement, screen: Screen | null, focusedSlot: number | null,
): { groupId: string; slot: number } | null {
  if (!screen || screen.kind !== 'group' || !groups.some((x) => x.id === screen.id)) return null;
  const row = arr.slots.get(screen.id); // none for a closed group
  if (!row) return null;
  const slot = firstEmptySlot(row, focusedSlot);
  return slot < 0 ? null : { groupId: screen.id, slot };
}

export function screenKey(screen: Screen): string {
  return `${screen.kind === 'group' ? 'g' : 't'}:${screen.id}`;
}

export function parseScreen(key: string | null | undefined): Screen | null {
  const m = key ? /^([gt]):(.+)$/.exec(key) : null;
  if (!m) return null;
  return { kind: m[1] === 'g' ? 'group' : 'tab', id: m[2]! };
}

/** Every screen in 세로탭 order: groups, then each 미배치 tab. */
export function screenOrder(groups: readonly TabGroup[], arr: Arrangement): Screen[] {
  return [
    ...sortGroups(openIn(groups, arr)).map((x): Screen => ({ kind: 'group', id: x.id })),
    ...arr.ungrouped.map((s): Screen => ({ kind: 'tab', id: s.id })),
  ];
}

export function stepScreen(order: readonly Screen[], current: Screen | null, dir: 1 | -1): Screen | null {
  if (order.length === 0) return null;
  const at = current ? order.findIndex((x) => screenKey(x) === screenKey(current)) : -1;
  if (at < 0) return dir > 0 ? order[0]! : order[order.length - 1]!;
  return order[(at + dir + order.length) % order.length]!;
}

/** The saved screen if it still exists (a closed group does not); a tab now
 *  in a group shows its group; otherwise the first screen in order. */
export function resolveScreen(saved: string | null | undefined, groups: readonly TabGroup[], arr: Arrangement): Screen | null {
  const want = parseScreen(saved);
  if (want?.kind === 'group' && arr.slots.has(want.id) && groups.some((x) => x.id === want.id)) return want;
  if (want?.kind === 'tab') {
    const at = locate(arr, want.id);
    if (at && 'ungrouped' in at) return want;
    if (at && 'groupId' in at) return { kind: 'group', id: at.groupId };
  }
  return screenOrder(groups, arr)[0] ?? null;
}

export function visibleIds(screen: Screen | null, arr: Arrangement): string[] {
  if (!screen) return [];
  if (screen.kind === 'tab') return arr.ungrouped.some((s) => s.id === screen.id) ? [screen.id] : [];
  return (arr.slots.get(screen.id) ?? []).filter((r): r is SessionRow => r !== null).map((r) => r.id);
}

/** The tabs actually drawn on `screen`: with a slot maximized (최대화) only
 *  that slot's tab — the others are mounted but hidden. */
export function shownIds(screen: Screen | null, arr: Arrangement, maximizedSlot: number | null): string[] {
  if (screen?.kind !== 'group' || maximizedSlot === null) return visibleIds(screen, arr);
  const row = arr.slots.get(screen.id) ?? [];
  const r = row[maximizedSlot];
  return r ? [r.id] : [];
}

/** `ids` with `id` moved just before (or after) `targetId`. */
export function reorderIds(ids: readonly string[], id: string, targetId: string, after: boolean): string[] {
  if (id === targetId || !ids.includes(id)) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const at = rest.indexOf(targetId);
  if (at < 0) return [...ids];
  rest.splice(after ? at + 1 : at, 0, id);
  return rest;
}

// ─── 끌어 놓기 ───────────────────────────────────────────────────────────
/** What is being dragged in the 세로탭 / slot headers. */
export type DragItem = { kind: 'tab'; sid: string } | { kind: 'group'; id: string };

/** Where it would land. `group` is a group row: a tab goes to its first
 *  empty slot, a group goes before/after it (`after`). */
export type DropTarget =
  | { kind: 'slot'; groupId: string; slot: number }
  | { kind: 'group'; groupId: string; after: boolean }
  | { kind: 'ungrouped' };

export type DropPlan =
  | { kind: 'moves'; moves: GroupMove[]; groupId: string | null; slot: number | null }
  | { kind: 'order'; order: string[] };

/** What letting go would do, or null when it would change nothing or isn't
 *  allowed (own place, a full group, a group onto a slot…). Same rules as
 *  the right-click placement: a displaced tab goes to 미배치, never closed. */
export function planDrop(
  groups: readonly TabGroup[], arr: Arrangement, item: DragItem, target: DropTarget,
): DropPlan | null {
  if (item.kind === 'group') {
    if (target.kind !== 'group') return null;
    const ids = sortGroups(openIn(groups, arr)).map((x) => x.id);
    const order = reorderIds(ids, item.id, target.groupId, target.after);
    return order.every((x, i) => x === ids[i]) ? null : { kind: 'order', order };
  }
  const from = locate(arr, item.sid);
  if (!from) return null;
  if (target.kind === 'ungrouped') {
    return 'groupId' in from ? { kind: 'moves', moves: unassignMoves(item.sid), groupId: null, slot: null } : null;
  }
  const row = arr.slots.get(target.groupId);
  if (!row) return null;
  let slot = target.kind === 'slot' ? target.slot : -1;
  if (target.kind === 'group') {
    if ('groupId' in from && from.groupId === target.groupId) return null;
    slot = firstEmptySlot(row);
    if (slot < 0) return null;
  }
  const moves = placeMoves(arr, item.sid, target.groupId, slot);
  return moves.length > 0 ? { kind: 'moves', moves, groupId: target.groupId, slot } : null;
}

const norm = (name: string): string => name.trim().toLowerCase();

/** Closed groups keep their names: pass every group, not only the open ones. */
export function nameTaken(groups: readonly TabGroup[], name: string, exceptId?: string): boolean {
  const want = norm(name);
  return groups.some((x) => x.id !== exceptId && norm(x.name) === want);
}

export function nextGroupName(groups: readonly TabGroup[]): string {
  for (let n = 1; ; n++) {
    const name = `그룹 ${n}`;
    if (!nameTaken(groups, name)) return name;
  }
}
