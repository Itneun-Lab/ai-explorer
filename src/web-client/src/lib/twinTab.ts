import type { SessionRow, Tool } from './api/types';
import { hasModelChoice } from './modelChoice';
import { trackedConversationId } from './tabInfoText';
import type { TabModel } from '../../../shared/tabModel';

/**
 * 새 탭 on a folder that already has a tab of the same CLI (the 새 탭 menu's
 * 기존 폴더 열기 and 최근 폴더, in TabBar and in TabLauncher): what to do.
 */

/** Windows paths: case-insensitive, either slash, no trailing separator. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** The tab open on `cwd` with `tool`: running, or a closed / 대기 one that
 *  restores on a click. A row that ended (exited) is not a tab to go to. */
export function findTwin(sessions: readonly SessionRow[], tool: Tool, cwd: string): SessionRow | undefined {
  return sessions.find((s) =>
    s.tool === tool && samePath(s.cwd, cwd) && (s.status === 'running' || s.status === 'orphaned'));
}

export type TwinDecision =
  /** Make the tab, with this `resume` (false when a twin exists: it must not pick up the twin's conversation). */
  | { kind: 'create'; resume: boolean }
  /** Move to the twin (and tell so): no window. */
  | { kind: 'go'; twin: SessionRow }
  /** Ask first: the twin, or a new conversation in a tab of its own. */
  | { kind: 'ask'; twin: SessionRow };

/**
 * - no twin: make the tab as asked.
 * - a model or effort was picked: that asks for a tab of its own, on a new
 *   conversation (never --continue: that is the twin's).
 * - claude: ask. Only claude can open a second tab safely — the app names
 *   each claude conversation (`--session-id`), so a restart of either tab
 *   lands in its own. codex and agy start without an id and are restored by
 *   the folder's newest conversation, which may be the other tab's: for them
 *   it stays a move to the twin.
 */
export function decideTwin(
  sessions: readonly SessionRow[], tool: Tool, cwd: string, resume: boolean, choice: Partial<TabModel> | null | undefined,
): TwinDecision {
  const twin = findTwin(sessions, tool, cwd);
  if (!twin) return { kind: 'create', resume };
  if (hasModelChoice(choice)) return { kind: 'create', resume: false };
  return tool === 'claude' ? { kind: 'ask', twin } : { kind: 'go', twin };
}

/** What the window names: the tab's name as the toast does. */
export const twinName = (s: Pick<SessionRow, 'tabLabel' | 'tool'>): string => s.tabLabel ?? s.tool;

/**
 * Ctrl+Shift+T: the tab already open that a closed tab would start a second
 * process on (move there instead). Running, or closed / 대기 (restores on a click).
 * - the entry has a conversation id: the tab on that very id — and a tab on the
 *   same CLI and folder with no id the app tracks (it may be on the same
 *   conversation, which the id cannot tell).
 * - the entry has none (it is from before ids, or a CLI without them): any tab
 *   on the same CLI and folder — the reopen would resume the folder's newest
 *   conversation, which that tab may be in.
 */
export function findOpenForReopen(
  sessions: readonly SessionRow[], closed: { tool: Tool; cwd: string; cliSessionId?: string | undefined },
): SessionRow | undefined {
  const live = (s: SessionRow): boolean => s.status === 'running' || s.status === 'orphaned';
  const id = trackedConversationId(closed.cliSessionId);
  if (id) {
    const same = sessions.find((s) => live(s) && s.tool === closed.tool && s.cliSessionId === id);
    if (same) return same;
    return sessions.find((s) =>
      live(s) && s.tool === closed.tool && samePath(s.cwd, closed.cwd) && trackedConversationId(s.cliSessionId) === null);
  }
  return findTwin(sessions, closed.tool, closed.cwd);
}
