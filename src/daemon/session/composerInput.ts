import type { Clock } from '../types/session.js';
import { composerAfter, isInterruptKey, userKeys, withoutReplies } from './inputDraft.js';
import type { LiveTab } from './liveTab.js';
import type { WorkInfo, WorkStateTracker } from './workState.js';

/** The parts of a tab the composer guess reads and writes. */
export type ComposerTab = Pick<LiveTab, 'keyedAt' | 'inputGen' | 'draft' | 'draftAt' | 'typedAt'>;

/** What ComposerInput needs of the SessionManager. */
export interface ComposerInputHost {
  now: Clock;
  work: Pick<WorkStateTracker, 'isTracked' | 'noteInterrupt' | 'get'>;
  /** The tab's state while it exists at all, also while it is ending. */
  held(id: string): ComposerTab | undefined;
}

/**
 * What the user's input to a claude/codex tab says (inputDraft.ts): when they
 * last pressed a key, how many keys so far, when they last typed, and whether
 * unsent text is probably in the CLI's composer. Tab schedules and 유휴 탭 자동 종료 read it
 * to stay out of the user's way.
 */
export class ComposerInput {
  /** Told of each of the user's keys in a claude/codex tab (onUserKey). */
  private readonly keyListeners = new Set<(id: string) => void>();

  constructor(private readonly host: ComposerInputHost) {}

  /** The user probably left unsent text in the CLI's composer (inputDraft.ts). */
  hasDraft(id: string): boolean {
    return (this.host.held(id)?.draft ?? 0) > 0;
  }

  /** While hasDraft: when the composer was last touched — the user's last
   *  key, or when the guess last changed (a schedule's paste left there) —
   *  whichever is later. Null without a draft. Tab schedules restart a CLI
   *  whose draft has sat this long untouched (runStep.staleDraft). */
  draftSince(id: string): number | null {
    const tab = this.host.held(id);
    if (!tab || tab.draft <= 0) return null;
    return Math.max(tab.keyedAt ?? 0, tab.draftAt ?? 0);
  }

  /** When the user last pressed a key in this claude/codex tab (terminal
   *  replies, focus and mouse reports left out), or null. */
  lastKeyedAt(id: string): number | null {
    return this.host.held(id)?.keyedAt ?? null;
  }

  /** When the user last typed into this claude/codex tab (not mouse or
   *  focus reports), or a schedule pressed Enter, or null. A prompt being
   *  written, or one just sent, holds off 유휴 탭 자동 종료. */
  lastTypedAt(id: string): number | null {
    return this.host.held(id)?.typedAt ?? null;
  }

  /** Bumped by every key of the user's; a change means they typed. */
  inputGeneration(id: string): number {
    return this.host.held(id)?.inputGen ?? 0;
  }

  /** Each of the user's keys in a claude/codex tab, as lastKeyedAt counts
   *  them (확인 후 withdraws the offer to close the tab at once). */
  onUserKey(cb: (id: string) => void): () => void {
    this.keyListeners.add(cb);
    return () => { this.keyListeners.delete(cb); };
  }

  /** The guess of what is in the composer: 0, a count, or UNKNOWN. */
  setDraft(id: string, n: number): void {
    const tab = this.host.held(id);
    if (!tab) return;
    const prev = tab.draft;
    tab.draft = n;
    if (n === 0) tab.draftAt = undefined;
    else if (n !== prev) tab.draftAt = this.host.now();
  }

  /** A schedule pressed Enter: for 유휴 탭 자동 종료 only (not the user's last key). */
  markTyped(id: string): void {
    const tab = this.host.held(id);
    if (tab) tab.typedAt = this.host.now();
  }

  /** The client sent `data` to a live tab. `poked`: only mouse/focus reports,
   *  which make the CLI redraw but are not typing. */
  noteInput(id: string, data: string, poked: boolean): void {
    const { work, now } = this.host;
    const tab = this.host.held(id);
    if (!tab) return;
    if (!poked && work.isTracked(id)) tab.typedAt = now();
    if (!work.isTracked(id)) return;
    // Tab schedules: only the user's own keys count (not the terminal
    // answering the CLI, not focus or the mouse — clicking the tab while a
    // schedule's paste settles must not cancel its Enter).
    if (isInterruptKey(data)) work.noteInterrupt(id);
    if (userKeys(data) !== '') {
      tab.keyedAt = now();
      tab.inputGen += 1;
      for (const cb of this.keyListeners) {
        try { cb(id); } catch (err) { console.error('[SessionManager] key listener failed:', err); }
      }
    }
    // The composer guess also reads clicks (one may move its cursor).
    const typed = withoutReplies(data);
    if (typed !== '') {
      const working = work.get(id)?.state === 'working';
      this.setDraft(id, composerAfter(tab.draft, typed, { working }));
    }
  }

  /** A tab's work state changed (null: it ended). */
  onWork(sid: string, info: WorkInfo | null): void {
    const tab = this.host.held(sid);
    if (!tab) return;
    if (info === null) {
      tab.typedAt = undefined;
    } else if (info.state === 'working') {
      // Work started: whatever was in the composer went in (a prompt, or a
      // key that answered a question).
      this.setDraft(sid, 0);
    }
  }
}
