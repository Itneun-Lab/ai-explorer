import { tick, untrack } from 'svelte';
import { HttpClient } from '../api/httpClient';
import type { SessionRow } from '../api/types';
import { sessionsStore } from './sessionsStore.svelte';
import {
  arrange, closedGroupsOf, locate, nameTaken, nextGroupName, openIn, placeMoves, reorderIds, resolveScreen, screenKey,
  shrinkDisplaced, sortGroups, unassignMoves, visibleIds,
  type GroupLayout, type GroupMove, type Screen, type TabGroup,
} from '../groups/groupModel';
import { nextGroupColor, type GroupColor } from '../groups/groupColors';

/**
 * 세로탭 그룹 state (screen style 'groups'). The groups live in the daemon
 * DB; each tab's slot lives on its session row. Everything shown is derived
 * from (groups, sessions) through groupModel.arrange, so a stale or clashing
 * stored value can never put two terminals in one slot.
 *
 * `groups` holds every group, closed ones too (그룹 닫기: hidden, nothing
 * deleted, so 최근 그룹 열기 can bring it back). What is on screen is
 * `sorted` / `arrangement`, which leave closed groups out.
 */
type GroupsApi = Pick<HttpClient,
  'listGroups' | 'createGroup' | 'updateGroup' | 'deleteGroup' | 'setGroupView' | 'applyGroupMoves'>;

export class GroupsStore {
  /** Every group, closed ones included (use `sorted` for what is open). */
  groups = $state<TabGroup[]>([]);
  /** Screen the user picked ("g:<id>" / "t:<sid>"); `screen` resolves it. */
  savedScreen = $state<string | null>(null);
  /** Slot with keyboard focus on the current group screen. */
  focusedSlot = $state<number | null>(0);
  /** Slot shown alone on the current group screen (최대화). */
  maximizedSlot = $state<number | null>(null);
  loaded = $state(false);
  /** Tabs mid-move. Their terminal is unmounted everywhere until the move
   *  lands, so the old view's WS detach can never cut off the new view
   *  (both would otherwise exist for a moment in the same flush). */
  parked = $state<ReadonlySet<string>>(new Set());

  readonly arrangement = $derived(arrange(this.groups, sessionsStore.sessions));
  /** The open groups in 세로탭 order. */
  readonly sorted = $derived(sortGroups(openIn(this.groups, this.arrangement)));
  /** The closed groups, the most recently closed first (최근 그룹). */
  readonly closedGroups = $derived(closedGroupsOf(this.groups, this.arrangement));
  readonly screen = $derived<Screen | null>(resolveScreen(this.savedScreen, this.groups, this.arrangement));

  private lastReported = '';

  constructor(private readonly client: GroupsApi = new HttpClient()) {
    // The groups are fetched once, but a closed group's tab can start again at
    // any time (the daemon then clears closed_at itself). Mirror that here, in
    // either screen style: otherwise the group would shut again the moment
    // that tab is closed, because of the stale closedAt kept in memory.
    $effect.root(() => {
      $effect(() => { this.clearRevived(); });
    });
  }

  async load(): Promise<void> {
    const r = await this.client.listGroups();
    this.groups = r.groups;
    this.savedScreen = r.screen;
    this.loaded = true;
  }

  group(id: string): TabGroup | undefined {
    return this.groups.find((g) => g.id === id);
  }

  isCurrent(screen: Screen): boolean {
    return this.screen !== null && screenKey(this.screen) === screenKey(screen);
  }

  /** Switch screens. `slot` focuses that slot on a group screen. */
  show(screen: Screen | null, slot?: number | null): void {
    const next = screen ? screenKey(screen) : null;
    const changed = next !== (this.screen ? screenKey(this.screen) : null);
    this.savedScreen = next;
    if (changed) this.maximizedSlot = null;
    if (slot !== undefined) this.focusedSlot = slot;
    else if (changed) this.focusedSlot = 0;
  }

  /** Show wherever `sid` lives — its group (focusing its slot) or alone. */
  showSession(sid: string): boolean {
    const at = locate(this.arrangement, sid);
    if (!at) return false;
    if ('groupId' in at) {
      this.show({ kind: 'group', id: at.groupId }, at.slot);
      if (this.maximizedSlot !== null && this.maximizedSlot !== at.slot) this.maximizedSlot = at.slot;
    } else {
      this.show({ kind: 'tab', id: sid });
    }
    return true;
  }

  focusSlot(slot: number): void {
    this.focusedSlot = slot;
  }

  /** The running tab the keyboard belongs to on the current screen, if any. */
  focusedSid(): string | null {
    const screen = this.screen;
    if (!screen) return null;
    if (screen.kind === 'tab') {
      // A lone closed tab has no terminal: its ClosedScreen takes keys.
      return this.arrangement.ungrouped.find((x) => x.id === screen.id)?.status === 'running' ? screen.id : null;
    }
    const row = this.arrangement.slots.get(screen.id) ?? [];
    const s = row[this.focusedSlot ?? 0] ?? null;
    return s?.status === 'running' ? s.id : null;
  }

  /** The tab in front of the user, running or closed (see windowTitle.ts). */
  frontTab(): SessionRow | null {
    const screen = this.screen;
    if (!screen) return null;
    if (screen.kind === 'tab') return this.arrangement.ungrouped.find((x) => x.id === screen.id) ?? null;
    return this.arrangement.slots.get(screen.id)?.[this.maximizedSlot ?? this.focusedSlot ?? 0] ?? null;
  }

  toggleMaximize(slot: number): void {
    this.maximizedSlot = this.maximizedSlot === slot ? null : slot;
  }

  /** Tell the daemon which screen is up and which tabs are on it (the
   *  idle-suspend monitor spares those). Deduped — effects re-run often. */
  reportView(): void {
    const screen = this.screen;
    const key = screen ? screenKey(screen) : null;
    const visible = visibleIds(screen, this.arrangement);
    const sig = JSON.stringify([key, visible]);
    if (sig === this.lastReported) return;
    this.lastReported = sig;
    void this.client.setGroupView(key, visible).catch(() => { this.lastReported = ''; });
  }

  /** Leaving the 세로탭 그룹 screen style: nothing of it is on screen any
   *  more, so let the idle-suspend monitor treat those tabs normally. */
  clearView(): void {
    this.lastReported = '';
    void this.client.setGroupView(this.screen ? screenKey(this.screen) : null, []).catch(() => { /* best-effort */ });
  }

  async createGroup(layout: GroupLayout): Promise<TabGroup> {
    // New groups get the least-used colour; groups from before colours keep none.
    const g = await this.client.createGroup(nextGroupName(this.groups), layout, nextGroupColor(this.groups));
    this.groups = [...this.groups, g];
    this.show({ kind: 'group', id: g.id }, 0);
    return g;
  }

  /** Throws with a user-facing message when the name is empty or taken. */
  async rename(id: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('그룹 이름을 입력하세요.');
    if (nameTaken(this.groups, trimmed, id)) throw new Error('이미 사용 중인 그룹 이름입니다.');
    await this.client.updateGroup(id, { name: trimmed });
    this.patchLocal(id, { name: trimmed });
  }

  /** Tabs that would leave the group if it changed to `layout`. */
  displacedBy(id: string, layout: GroupLayout) {
    const g = this.group(id);
    return g ? shrinkDisplaced(this.arrangement, g, layout) : [];
  }

  /** Change the split. Tabs past the new split go to 미배치 first. */
  async setLayout(id: string, layout: GroupLayout): Promise<void> {
    const out = this.displacedBy(id, layout);
    if (out.length > 0) await this.applyMoves(out.flatMap((s) => unassignMoves(s.id)));
    await this.client.updateGroup(id, { layout });
    this.patchLocal(id, { layout });
    // Both are of the group on screen, which may be another one.
    if (this.screen?.kind !== 'group' || this.screen.id !== id) return;
    if (this.maximizedSlot !== null && this.maximizedSlot >= (layout === 'two' ? 2 : 4)) this.maximizedSlot = null;
    if (this.focusedSlot !== null && this.focusedSlot >= (layout === 'two' ? 2 : 4)) this.focusedSlot = 0;
  }

  /** Set (or clear, with null) a group's colour; shown at once, undone on failure. */
  async setColor(id: string, color: GroupColor | null): Promise<void> {
    const g = this.group(id);
    if (!g || (g.color ?? null) === color) return;
    const prev = g.color ?? null;
    this.patchLocal(id, { color });
    try { await this.client.updateGroup(id, { color }); }
    catch (err) { this.patchLocal(id, { color: prev }); throw err; }
  }

  async toggleCollapsed(id: string): Promise<void> {
    const g = this.group(id);
    if (!g) return;
    const collapsed = !g.collapsed;
    this.patchLocal(id, { collapsed });
    try { await this.client.updateGroup(id, { collapsed }); }
    catch (err) { this.patchLocal(id, { collapsed: !collapsed }); throw err; }
  }

  /** The group's tabs whose CLI is running (whatever slot they hold). */
  runningTabs(id: string): SessionRow[] {
    return sessionsStore.sessions.filter((s) => s.groupId === id && s.status === 'running');
  }

  /** 그룹 닫기: hide the group. Its tabs and slots stay as they are (only the
   *  closing time is stored); 최근 그룹 opens it again. The caller ends the
   *  running sessions first (suspendTab) — a running tab would keep it open. */
  async closeGroup(id: string): Promise<void> {
    if (!this.group(id)) return;
    if (this.runningTabs(id).length > 0) throw new Error('실행 중인 세션이 남아 있어 그룹을 닫지 못했습니다.');
    const wasShown = this.screen?.kind === 'group' && this.screen.id === id;
    const closedAt = Date.now();
    await this.client.updateGroup(id, { closedAt });
    this.patchLocal(id, { closedAt });
    // Leave the closed screen for good: a saved "g:<id>" would pull the view
    // back whenever the group opens again, e.g. when a schedule restarts a tab.
    if (wasShown) { this.maximizedSlot = null; this.focusedSlot = 0; }
    if (wasShown || this.savedScreen === `g:${id}`) this.savedScreen = this.screen ? screenKey(this.screen) : null;
  }

  /** 최근 그룹 열기: show a closed group again. Its tabs return as they were
   *  (closed sessions waiting for 다시 열기); nothing is started. */
  async reopen(id: string): Promise<void> {
    const g = this.group(id);
    if (!g) return;
    if (g.closedAt != null) {
      await this.client.updateGroup(id, { closedAt: null });
      this.patchLocal(id, { closedAt: null });
    }
    this.show({ kind: 'group', id });
  }

  /** Move a group one step up (-1) or down (+1) in the 세로탭. */
  async moveGroup(id: string, dir: -1 | 1): Promise<void> {
    const ids = this.sorted.map((g) => g.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    await this.reorder(reorderIds(ids, id, ids[j]!, dir > 0));
  }

  /** Put the groups in `order` (세로탭 top to bottom). */
  async reorder(order: readonly string[]): Promise<void> {
    // Renumber the whole list so equal/old sort orders can't make a move a no-op.
    const changes = order
      .map((gid, k) => ({ gid, sortOrder: k + 1 }))
      .filter(({ gid, sortOrder }) => this.group(gid) !== undefined && this.group(gid)!.sortOrder !== sortOrder);
    for (const c of changes) this.patchLocal(c.gid, { sortOrder: c.sortOrder });
    try {
      await Promise.all(changes.map((c) => this.client.updateGroup(c.gid, { sortOrder: c.sortOrder })));
    } catch (err) {
      // Some writes may have landed: take the daemon's order as the truth.
      this.groups = (await this.client.listGroups().catch(() => null))?.groups ?? this.groups;
      throw err;
    }
  }

  /** 그룹 해제/삭제: the group goes, its tabs stay open in 미배치. */
  async dissolve(id: string): Promise<void> {
    const members = sessionsStore.sessions.filter((s) => s.groupId === id).map((s) => s.id);
    await this.withParked(members, async () => {
      await this.client.deleteGroup(id);
      this.groups = this.groups.filter((g) => g.id !== id);
      for (const s of sessionsStore.sessions) {
        if (s.groupId === id) { s.groupId = null; s.groupSlot = null; }
      }
    });
  }

  async place(sid: string, groupId: string, slot: number): Promise<void> {
    await this.applyMoves(placeMoves(this.arrangement, sid, groupId, slot));
  }

  async unassign(sid: string): Promise<void> {
    await this.applyMoves(unassignMoves(sid));
  }

  async applyMoves(moves: GroupMove[]): Promise<void> {
    if (moves.length === 0) return;
    await this.withParked(moves.map((m) => m.id), async () => {
      await this.client.applyGroupMoves(moves);
      // Mirror locally right away (in place — reassigning the sessions array
      // remounts every terminal); the daemon's sessions-changed refresh agrees.
      for (const m of moves) {
        const row = sessionsStore.sessions.find((s) => s.id === m.id);
        if (row) { row.groupId = m.groupId; row.groupSlot = m.groupId === null ? null : m.slot; }
      }
    });
  }

  private async withParked(ids: readonly string[], fn: () => Promise<void>): Promise<void> {
    if (ids.length === 0) { await fn(); return; }
    this.parked = new Set(ids);
    await tick(); // old terminal views unmount (and detach) now
    try { await fn(); }
    finally {
      // The sessions-changed refresh can land after fn; it carries the same
      // values, so un-parking here is safe either way.
      this.parked = new Set();
    }
  }

  /** Groups marked closed here that have a running tab are open again (see
   *  the constructor). No request: the daemon cleared its own mark when the tab
   *  was created. */
  private clearRevived(): void {
    const alive = new Set<string>();
    for (const s of sessionsStore.sessions) if (s.status === 'running' && s.groupId != null) alive.add(s.groupId);
    if (!this.groups.some((g) => g.closedAt != null && alive.has(g.id))) return;
    untrack(() => {
      this.groups = this.groups.map((g) => (g.closedAt != null && alive.has(g.id) ? { ...g, closedAt: null } : g));
    });
  }

  private patchLocal(id: string, patch: Partial<TabGroup>): void {
    this.groups = this.groups.map((g) => (g.id === id ? { ...g, ...patch } : g));
  }
}

export const groupsStore = new GroupsStore();
