import type { Tool } from '../types/session.js';
import type { RecordState } from './conversations.js';

/** Types and constants the SessionManager and the parts split out of it
 *  (conversationPlan, tabRestore, exitHandling) share. SessionManager
 *  re-exports the types, so importers keep their paths. */

/** Who reopened or restarted a tab (its row id changes): the client that
 *  asked over HTTP knows the new id already; a tab schedule's reopen is
 *  announced to clients (gateway `session-replaced`). */
export type ReplaceOrigin = 'client' | 'schedule';

export interface CreateRequest {
  tool: Tool;
  cwd: string;
  cols: number;
  rows: number;
  paneId?: string;
  tabLabel?: string;
  profile?: string;
  yoloMode?: boolean;
  /** Shell command override; defaults to `tool` itself. */
  command?: string;
  /**
   * If true, spawn the CLI with its "resume last conversation in cwd" flag
   * (claude --continue, codex resume --last). Used by acceptRestore so
   * orphaned tabs wake up with prior context. Brand-new tabs leave this off
   * — codex behaviour on a fresh cwd is undefined.
   */
  resume?: boolean;
  /** 세로탭 그룹: open straight into this group's slot. */
  groupId?: string | null;
  groupSlot?: number | null;
  /** The CLI conversation the tab had (its row's cli_session_id): a restart
   *  starts that one instead of the folder's newest (see planConversation). */
  conversationId?: string | null;
  /** A tab schedule's reopen: resume `conversationId` or don't start — no
   *  fallback to a fresh CLI or a new conversation (the prompt would land in
   *  a conversation that isn't the tab's). Throws before anything starts. */
  strictConversation?: boolean;
  /** The model and effort to start on (shared/tabModel.ts); absent or null =
   *  the CLI's own default. Kept on the row, so a restore starts the same. */
  model?: string | null;
  effort?: string | null;
}

/** Conversation ids for claude and codex tabs (session/conversations.ts).
 *  Omitted in tests and by older callers: every start as before. */
export interface ConversationDeps {
  /** The installed claude takes `--session-id`. */
  claudeCanName: () => boolean;
  claudeRecord: (id: string, cwd: string) => RecordState;
  newId: () => string;
}

/** Tabs whose title says when the CLI works (see workState.ts). */
export const WORK_TOOLS: ReadonlySet<string> = new Set(['claude', 'codex']);
