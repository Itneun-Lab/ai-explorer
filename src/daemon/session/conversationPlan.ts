import { CONVERSATION_ID, type ConversationStart } from './shellResolver.js';
import { managesOwnSession } from './conversations.js';
import type { ConversationDeps, CreateRequest } from './sessionTypes.js';

/** How a tab starts as far as its conversation goes (planConversation). */
export interface ConversationPlan {
  start: ConversationStart | null;
  /** The resume directive (`--continue`, `resume --last`) for the old start. */
  resume: boolean | undefined;
  /** Stored as the row's cli_session_id. */
  id: string | null;
}

/**
 * The conversation a claude or codex tab starts on (유휴 탭 자동 종료), by the
 * CLI's own id, so a restart can't land in another tab's conversation:
 *  - restart with an id (conversationId): codex `resume U`; claude
 *    `--resume U`, or `--session-id U` when claude surely has no record of
 *    U (nothing was ever sent), or a fresh claude when it can't take ids.
 *  - new claude tab: a new id by `--session-id`, if claude takes it.
 *  - otherwise, or when the user's extra flags choose the conversation
 *    themselves: the old start (resume directive or a fresh CLI).
 */
export function planConversation(
  req: Pick<CreateRequest, 'tool' | 'resume' | 'conversationId'>,
  command: string,
  cwd: string,
  extraFlags: string,
  conv: ConversationDeps | undefined,
): ConversationPlan {
  const old: ConversationPlan = { start: null, resume: req.resume, id: null };
  const cmd: string = command.toLowerCase();
  if (!conv || cmd !== (req.tool as string) || (cmd !== 'claude' && cmd !== 'codex' && cmd !== 'agy')) return old;
  if ((cmd === 'claude' || cmd === 'agy') && managesOwnSession(extraFlags)) return old;
  const given = req.conversationId && CONVERSATION_ID.test(req.conversationId) ? req.conversationId : null;
  if (!given && req.resume) return old;
  // agy: a known conversation is resumed by id (`--conversation`), a new tab
  // starts as ever; its id comes with the first signal that has one.
  if (cmd === 'agy') {
    return given ? { start: { id: given, mode: 'resume', named: false }, resume: true, id: given } : old;
  }
  if (cmd === 'codex') {
    return given ? { start: { id: given, mode: 'resume', named: false }, resume: true, id: given } : old;
  }
  try {
    const named = conv.claudeCanName();
    if (given) {
      if (conv.claudeRecord(given, cwd) !== 'absent') {
        return { start: { id: given, mode: 'resume', named }, resume: true, id: given };
      }
      // No record: nothing was ever sent in it, so there is nothing to
      // resume. Not `--continue` either: that could be another tab's.
      if (named) return { start: { id: given, mode: 'new', named }, resume: false, id: given };
      return { start: null, resume: false, id: null };
    }
    if (!named) return old;
    const fresh = conv.newId();
    return { start: { id: fresh, mode: 'new', named }, resume: false, id: fresh };
  } catch (err) {
    console.error('[SessionManager] conversation id skipped:', (err as Error).message);
    return old;
  }
}
