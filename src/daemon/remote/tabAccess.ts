import type { RemoteKey, RemoteTab, RemoteTabState } from '../../shared/remote.js';
import { basename } from 'node:path';
import type { SessionRow, TabGroupRow } from '../types/session.js';
import type { CliState } from '../session/SessionManager.js';
import type { WorkInfo } from '../session/workState.js';
import { WIN32_ESCAPE } from '../session/win32Input.js';
import { KEYED_QUIET_MS } from '../schedule/constants.js';
export type { RemoteKey, RemoteTab, RemoteTabState } from '../../shared/remote.js';

/** What the phone sees of each tab, and when it may instruct or press keys. */

export const REMOTE_KEYS: readonly RemoteKey[] = ['1', '2', '3', 'enter', 'esc'];

export function keyBytes(key: RemoteKey, win32: boolean): string {
  if (key === 'enter') return '\r';
  if (key === 'esc') return win32 ? WIN32_ESCAPE : '\x1b';
  return key;
}

/**
 * What an answer typed on the phone puts into a tab that waits for an approval
 * or a question: one printable ASCII character (a menu choice such as 1), sent
 * as that key with no Enter (a menu takes it at once; an Enter after it would
 * land on the next prompt). Anything else is null: longer text would go in as
 * key events on codex (a later character could pick another option), and an
 * instruction written while the tab worked must not go out as an answer.
 */
export function answerBytes(text: string): string | null {
  const t = text.trim();
  return t.length === 1 && t >= '!' && t <= '~' ? t : null;
}

export interface TabAccessDeps {
  rows(): SessionRow[];
  /** `closedAt` is set on a closed group (그룹 닫기); absent = open. */
  groups(): (Pick<TabGroupRow, 'id' | 'name' | 'layout' | 'sortOrder'> & Partial<Pick<TabGroupRow, 'closedAt'>>)[];
  workInfo(id: string): Pick<WorkInfo, 'state' | 'since' | 'runMs' | 'unfinished'> | null;
  /** The latest work time kept after the tracker forgot the tab (standby). */
  lastWorkAt?(id: string): number | null;
  cliState(id: string): CliState | null;
  lastKeyedAt(id: string): number | null;
  hasDraft(id: string): boolean;
  /** The remote web pressed a key over a draft the PC typed, and that draft is
   *  still there: it stays the PC's even though the last key was ours. */
  pcDraft(id: string): boolean;
  outsideBlock(id: string, ownKeysAt: number | null): string | null;
  /** A schedule holds the tab: putting a prompt in ('using') or only
   *  following the work it started ('watching'). */
  holdOf(id: string): 'using' | 'watching' | null;
  /** When the remote web itself last typed into the tab. */
  ownKeysAt(id: string): number | null;
  now(): number;
}

const isAi = (r: SessionRow): boolean => r.tool === 'claude' || r.tool === 'codex';

/** The tab's name as the phone shows it (and as a schedule names it). */
export function tabName(r: Pick<SessionRow, 'tabLabel' | 'cwd'>): string {
  return r.tabLabel ?? basename(r.cwd);
}

function stateOf(deps: TabAccessDeps, r: SessionRow): RemoteTabState {
  if (r.status === 'running') {
    const cli = deps.cliState(r.id);
    if (cli === 'starting') return 'starting';
    if (cli === 'gone') return 'exited';
    const w = deps.workInfo(r.id);
    return w?.unfinished ? 'background' : w?.state ?? 'idle';
  }
  if (r.status === 'orphaned') return r.standbyAt != null ? 'standby' : 'closed';
  return 'exited';
}

/** The work time a tracker state stands for: when work started (working) or
 *  stopped (done, input, idle after a run too short to be work). A fresh
 *  idle tab has none. */
export function workAtOf(w: Pick<WorkInfo, 'state' | 'since' | 'runMs'>): number | null {
  if (w.state === 'idle' && w.runMs === undefined) return null;
  return Number.isFinite(w.since) ? w.since : null;
}

/** The tab's latest work time: from the tracker, or — once the tracker has
 *  forgotten the tab (standby, closed) — the last one remembered. */
function tabWorkAt(deps: TabAccessDeps, r: SessionRow): number | null {
  const w = deps.workInfo(r.id);
  if (w) return workAtOf(w);
  return deps.lastWorkAt?.(r.id) ?? null;
}

/** The PC wrote after the remote web did (or the remote never wrote). */
function pcKeyedAfterOwn(keyedAt: number | null, ownAt: number | null): boolean {
  if (keyedAt === null) return false;
  return !(ownAt !== null && keyedAt <= ownAt);
}

/** A draft counts as the remote web's when the last key in the tab was ours
 *  (no key record at all: cannot tell, so it is the PC's). */
export function draftIsOwn(keyedAt: number | null, ownAt: number | null): boolean {
  return keyedAt !== null && !pcKeyedAfterOwn(keyedAt, ownAt);
}

/** Approval-key rules, in order; null = `key` may be sent (no key given: the
 *  rules for 1·2·3·Enter). Esc may also go while the tab works, or while a
 *  schedule only follows the work it started, so the phone can stop that work;
 *  the closed, PC-typing and draft rules still hold for it. */
export function keyBlock(deps: TabAccessDeps, id: string, key?: RemoteKey): string | null {
  const row = deps.rows().find((r) => r.id === id);
  if (!row) return '탭을 찾을 수 없습니다';
  if (!isAi(row)) return '지시는 Claude·Codex 탭만 됩니다';
  const cli = deps.cliState(id);
  if (row.status !== 'running' || cli === 'gone') return '대기 중이거나 닫힌 탭은 원격에서 지시할 수 없습니다';
  if (cli === 'starting') return 'CLI 준비 중';
  const esc = key === 'esc';
  const hold = deps.holdOf(id);
  if (hold === 'using' || (hold === 'watching' && !esc)) return '예약이 이 탭을 쓰는 중입니다';
  const state = deps.workInfo(id)?.state;
  if (state === 'working' && !esc) return '작업 중입니다. 끝난 뒤 보낼 수 있습니다';
  const keyedAt = deps.lastKeyedAt(id);
  const ownAt = deps.ownKeysAt(id);
  const pcKeys = pcKeyedAfterOwn(keyedAt, ownAt);
  if (pcKeys && keyedAt !== null && deps.now() - keyedAt < KEYED_QUIET_MS) return 'PC에서 방금 입력한 내용이 있습니다';
  // A draft counts as the PC's unless the last key in the tab was ours, and
  // stays the PC's when our key went in on top of it.
  const ownDraft = draftIsOwn(keyedAt, ownAt) && !deps.pcDraft(id);
  if (state !== 'input' && deps.hasDraft(id) && !ownDraft) return 'PC 입력창에 쓰다 만 글이 있습니다';
  return null;
}

/**
 * Same order as the desktop. Mirrors src/web-client/src/lib/groups/groupModel.ts:
 * sortGroups (sortOrder, then id), arrange (a slot clash goes to a running tab,
 * then the most recently seen; losers, bad slots and unknown groups become
 * ungrouped; a closed group (closedAt) and its tabs are left out, never
 * spilled into ungrouped — unless a tab of it is running, which opens it),
 * screenOrder (groups first, then ungrouped by tabOrder, rows without one
 * last, list order kept), and its live filter (exited rows are not shown).
 * Tabs inside a group follow slot order.
 */
function ordered(deps: TabAccessDeps): { row: SessionRow; group: { id: string; name: string } | null }[] {
  const rows = deps.rows();
  const runningIn = new Set<string>();
  for (const r of rows) if (r.status === 'running' && r.groupId != null) runningIn.add(r.groupId);
  const all = [...deps.groups()].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const isOpen = (g: { id: string; closedAt?: number | null }): boolean => g.closedAt == null || runningIn.has(g.id);
  const groups = all.filter(isOpen);
  const closedIds = new Set(all.filter((g) => !isOpen(g)).map((g) => g.id));
  const slotsOf = new Map<string, (SessionRow | null)[]>();
  for (const g of groups) slotsOf.set(g.id, new Array<SessionRow | null>(g.layout === 'two' ? 2 : 4).fill(null));
  const live = rows.filter((r) => r.status === 'running' || r.status === 'orphaned');
  const claimants = live
    .filter((r) => r.groupId != null && r.groupSlot != null && slotsOf.has(r.groupId))
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.lastSeenAt - a.lastSeenAt);
  const placed = new Set<string>();
  for (const r of claimants) {
    const slots = slotsOf.get(r.groupId!)!;
    const slot = r.groupSlot!;
    if (Number.isInteger(slot) && slot >= 0 && slot < slots.length && slots[slot] === null) {
      slots[slot] = r;
      placed.add(r.id);
    }
  }
  const out: { row: SessionRow; group: { id: string; name: string } | null }[] = [];
  for (const g of groups) {
    for (const r of slotsOf.get(g.id)!) if (r) out.push({ row: r, group: { id: g.id, name: g.name } });
  }
  const ungrouped = live.filter((r) => !placed.has(r.id) && !(r.groupId != null && closedIds.has(r.groupId))).sort((a, b) => {
    const x = a.tabOrder;
    const y = b.tabOrder;
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return x - y;
  });
  for (const r of ungrouped) out.push({ row: r, group: null });
  return out;
}

export function listTabs(deps: TabAccessDeps): RemoteTab[] {
  return ordered(deps).map(({ row, group }) => {
    const ai = isAi(row);
    const state = stateOf(deps, row);
    const keysBlock = ai ? keyBlock(deps, row.id) : null;
    // Waiting for an approval or a question: what the phone sends is the
    // answer (answerBytes), under the key rules, not a new instruction.
    const instructBlock = !ai ? null
      : state === 'input' ? keysBlock
        : deps.outsideBlock(row.id, deps.ownKeysAt(row.id));
    const escBlock = ai ? keyBlock(deps, row.id, 'esc') : null;
    return {
      id: row.id,
      name: tabName(row),
      tool: row.tool,
      ai,
      group,
      state,
      canInstruct: ai && instructBlock === null,
      canKeys: ai && keysBlock === null,
      canEsc: ai && escBlock === null,
      reason: !ai ? '보기만 하는 탭입니다' : instructBlock ?? keysBlock,
      workAt: tabWorkAt(deps, row),
    };
  });
}
