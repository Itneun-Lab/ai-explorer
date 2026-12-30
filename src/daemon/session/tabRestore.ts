import { normalize } from 'node:path';
import type { TabModel } from '../../shared/tabModel.js';
import type { MetadataStore } from '../store/MetadataStore.js';
import type { Clock, SessionRow } from '../types/session.js';
import { planConversation } from './conversationPlan.js';
import { sameFolder } from './conversationTracker.js';
import {
  WORK_TOOLS, type ConversationDeps, type CreateRequest, type ReplaceOrigin,
} from './sessionTypes.js';
import { CONVERSATION_ID } from './shellResolver.js';

/** The size the replacement tab starts at (and the yolo choice of the caller). */
export interface TabDim { cols: number; rows: number; yoloMode?: boolean }

/** What TabRestorer needs of the SessionManager. */
export interface TabRestoreHost {
  store: Pick<
    MetadataStore,
    'getSession' | 'listSessions' | 'replacePaneActive' | 'updateLastSeen' | 'discardOrphan' | 'updatePinnedAt' | 'updateTabNote'
  >;
  now: Clock;
  conversations: ConversationDeps | undefined;
  /** The user's extra launch flags for a CLI (Settings › CLI 설정). */
  extraFlags(tool: string): string;
  create(req: CreateRequest, keep?: { tabOrder?: number | null }): string;
  suspend(id: string, reason: 'restart'): void;
  conversationOf(row: Pick<SessionRow, 'tool' | 'command' | 'cliSessionId'>): string | null;
  /** Runs `fn` with sessions-changed held back; `changed()` marks that one is
   *  due, sent after `fn` ends (however it ends). */
  holdMutations<T>(fn: (changed: () => void) => T): T;
  emitMutation(): void;
}

/**
 * Replacing a tab's row by a new one: restoring an orphaned tab, restarting a
 * running one, reopening a closed one. The replaced row → replacement memory
 * and the `replaced` listeners live here (memory only).
 */
export class TabRestorer {
  private readonly replacedListeners = new Set<(oldId: string, newId: string, origin: ReplaceOrigin) => void>();
  /** Replaced row → its replacement, so a second reopen of the same tab (the
   *  client and a schedule at once) gets the tab already made. Memory only. */
  private readonly replacedBy = new Map<string, string>();

  constructor(private readonly host: TabRestoreHost) {}

  /** A tab's row was replaced by a new one (reopen, restart): announced
   *  before the sessions-changed that shows it. */
  onReplaced(cb: (oldId: string, newId: string, origin: ReplaceOrigin) => void): () => void {
    this.replacedListeners.add(cb);
    return () => { this.replacedListeners.delete(cb); };
  }

  /**
   * Runs a replacement of tab `oldId` (fn returns the new row id or null)
   * with sessions-changed held back: when it succeeds, the panes that showed
   * the old row show the new one and `replaced` goes out first, then one
   * sessions-changed — a client then always knows where the new row belongs
   * before it sees it. The hold is released however fn ends.
   */
  private replaceTab(oldId: string, origin: ReplaceOrigin, fn: () => string | null): string | null {
    return this.host.holdMutations((changed) => {
      const newId = fn();
      if (newId !== null) {
        this.replacedBy.set(oldId, newId);
        if (this.replacedBy.size > 1000) {
          const first = this.replacedBy.keys().next().value;
          if (first !== undefined) this.replacedBy.delete(first);
        }
        try { this.host.store.replacePaneActive(oldId, newId); } catch (err) {
          console.error(`[SessionManager] pane update after replacing ${oldId} failed: ${(err as Error).message}`);
        }
        for (const cb of this.replacedListeners) {
          try { cb(oldId, newId, origin); } catch (err) { console.error('[SessionManager] replaced listener threw:', err); }
        }
        changed();
      }
      return newId;
    });
  }

  /** The running tab that already replaced `oldId` (following a chain of
   *  replacements), or null. A reopen asked twice — the client and a tab
   *  schedule at once — then lands on the same tab instead of failing or
   *  opening a second one. */
  liveReplacement(oldId: string): string | null {
    let id = oldId;
    for (let hops = 0; hops < 10; hops++) {
      const next = this.replacedBy.get(id);
      if (next === undefined) break;
      id = next;
    }
    if (id === oldId) return null;
    try {
      return this.host.store.getSession(id)?.status === 'running' ? id : null;
    } catch {
      return null;
    }
  }

  /** Whether the row `id` has this model and effort. */
  private runsOn(id: string, m: TabModel): boolean {
    try {
      const row = this.host.store.getSession(id);
      return row?.model === m.model && row?.effort === m.effort;
    } catch {
      return false;
    }
  }

  /** A tab schedule's reopen of `row` would resume the tab's own
   *  conversation (strictConversation can start). Checked before anything
   *  is ended or replaced. */
  private resumesOwn(row: SessionRow): boolean {
    const req: CreateRequest = { tool: row.tool, cwd: row.cwd, cols: 1, rows: 1, resume: true, conversationId: row.cliSessionId };
    const command = row.command ?? row.tool;
    const plan = planConversation(req, command, normalize(row.cwd), this.host.extraFlags(row.tool), this.host.conversations);
    return plan.start?.mode === 'resume';
  }

  /** Whether "the newest conversation of the folder" (codex resume --last,
   *  agy --continue), which `old` falls back to with no id of its own, may be
   *  the one another open tab of the folder is known to be in. `old` then
   *  starts a new one: two CLIs on one conversation overwrite each other. */
  private newestIsAnothers(old: SessionRow): boolean {
    const plain = (r: SessionRow): boolean => (r.command ?? r.tool).toLowerCase() === r.tool;
    if ((old.tool !== 'codex' && old.tool !== 'agy') || !plain(old)) return false;
    if (old.cliSessionId && CONVERSATION_ID.test(old.cliSessionId)) return false;
    try {
      return [...this.host.store.listSessions('running'), ...this.host.store.listSessions('orphaned')].some((r) =>
        r.id !== old.id && r.tool === old.tool && plain(r) && sameFolder(r.cwd, old.cwd)
        && r.cliSessionId !== null && CONVERSATION_ID.test(r.cliSessionId));
    } catch {
      return false;
    }
  }

  acceptRestore(oldId: string, dim: TabDim, origin: ReplaceOrigin = 'client'): string | null {
    const live = this.liveReplacement(oldId);
    if (live) return live;
    const old = this.host.store.getSession(oldId);
    if (!old || old.status !== 'orphaned') return null;
    const strict = origin === 'schedule';
    if (strict && !this.resumesOwn(old)) return null;
    return this.replaceTab(oldId, origin, () => this.restoreRow(old, dim, strict));
  }

  private restoreRow(old: SessionRow, dim: TabDim, strict: boolean): string {
    const oldId = old.id;
    // Resume the tab's own conversation when its id is known (planConversation),
    // else the newest one in this cwd — claude --continue, codex resume --last
    // (unless that is another tab's: newestIsAnothers).
    // The restored tab is the same tab to the user — same 세로탭 slot.
    const req = this.replacementRequest(old, dim, { conversationId: old.cliSessionId, sameSlot: true, strict });
    // The same tab to the user: same place in the tab bar.
    const newId = this.host.create(req, { tabOrder: old.tabOrder });
    // Preserve the orphan's last_seen_at on the restored row. Without this,
    // the fresh now() timestamp would put it first among the most recently
    // active (listSessions ORDER BY last_seen_at), which the client's "most
    // recent tab" fallbacks follow.
    this.afterCreate(`last-seen of ${newId}`, () => this.host.store.updateLastSeen(newId, old.lastSeenAt));
    // The restored tab is the same tab to the user — keep its pin and note.
    this.carryTabMarks(old, newId);
    // The old orphan has been consumed; mark it exited so it stops being offered.
    this.afterCreate(`discarding ${oldId}`, () => this.host.store.discardOrphan(oldId, this.host.now()));
    return newId;
  }

  /** `override`: the model and effort the NEW tab starts with (이 CLI 기본모델 변경);
   *  the old row keeps its own, so a restart that is refused or fails leaves
   *  the tab as it was. Null also when `oldId` was already replaced by a tab
   *  that runs other values than `override`: that answer would say the values
   *  were applied (the caller tells it apart by liveReplacement). */
  restart(oldId: string, dim: TabDim, origin: ReplaceOrigin = 'client', override?: TabModel): string | null {
    const live = this.liveReplacement(oldId);
    if (live) return !override || this.runsOn(live, override) ? live : null;
    const old = this.host.store.getSession(oldId);
    if (!old || old.status !== 'running') return null;
    // Before the old tab is ended: a schedule's restart that can't resume the
    // tab's own conversation leaves the tab (and its shell) as it is.
    const strict = origin === 'schedule';
    if (strict && !this.resumesOwn(old)) return null;
    return this.replaceTab(oldId, origin, () => this.restartRow(old, dim, strict, override));
  }

  private restartRow(old: SessionRow, dim: TabDim, strict: boolean, override: TabModel | undefined): string {
    const oldId = old.id;
    const req = this.replacementRequest(old, dim, { conversationId: old.cliSessionId, sameSlot: true, strict, ...(override ? { model: override } : {}) });
    // End the old PTY as a restorable placeholder first (the new CLI resumes
    // the same conversation, so both must not run at once). Only once the new
    // tab is up is the old one retired; if the start fails, the user keeps
    // the tab — label, pin, group slot — and can click it to try again.
    this.host.suspend(oldId, 'restart');
    const newId = this.host.create(req, { tabOrder: old.tabOrder });
    this.carryTabMarks(old, newId);
    this.afterCreate(`discarding ${oldId}`, () => this.host.store.discardOrphan(oldId, this.host.now()));
    this.afterCreate('sessions-changed', () => this.host.emitMutation());
    return newId;
  }

  reopenExited(oldId: string, dim: { cols: number; rows: number }, origin: ReplaceOrigin = 'schedule'): string | null {
    const live = this.liveReplacement(oldId);
    if (live) return live;
    const old = this.host.store.getSession(oldId);
    if (!old || old.status !== 'exited' || !WORK_TOOLS.has(old.tool)) return null;
    const conversationId = this.host.conversationOf(old);
    if (!conversationId) return null;
    const strict = origin === 'schedule';
    if (strict && !this.resumesOwn(old)) return null;
    return this.replaceTab(oldId, origin, () => {
      const req = this.replacementRequest(old, dim, { conversationId, sameSlot: false, strict });
      const newId = this.host.create(req);
      this.carryTabMarks(old, newId);
      return newId;
    });
  }

  /**
   * The request that opens `old` again: its folder, CLI, name, command, profile,
   * and the model and effort it runs on (`opts.model` instead, for 이 CLI 기본모델 변경:
   * a null there means the CLI's default, so it is not `??`). The three
   * ways to replace a tab differ only in the conversation id and whether the
   * 세로탭 slot is kept (a reopened closed tab goes where the client puts it:
   * the old slot may be taken).
   */
  private replacementRequest(
    old: SessionRow, dim: TabDim,
    opts: { conversationId: string | null; sameSlot: boolean; strict: boolean; model?: TabModel },
  ): CreateRequest {
    const req: CreateRequest = {
      tool: old.tool, cwd: old.cwd, cols: dim.cols, rows: dim.rows, conversationId: opts.conversationId,
      resume: opts.strict || !this.newestIsAnothers(old),
    };
    if (opts.sameSlot) { req.groupId = old.groupId; req.groupSlot = old.groupSlot; }
    if (opts.strict) req.strictConversation = true;
    if (old.paneId !== null) req.paneId = old.paneId;
    if (old.tabLabel !== null) req.tabLabel = old.tabLabel;
    if (old.command !== null) req.command = old.command;
    if (old.profile !== null) req.profile = old.profile;
    if (dim.yoloMode !== undefined) req.yoloMode = dim.yoloMode;
    const m = opts.model ?? { model: old.model, effort: old.effort };
    req.model = m.model;
    req.effort = m.effort;
    return req;
  }

  /** What makes a replacement row the same tab to the user beyond its
   *  launch fields: its pin (same pin order) and its note. */
  private carryTabMarks(old: SessionRow, newId: string): void {
    if (old.pinnedAt !== null) {
      this.afterCreate(`pin of ${newId}`, () => this.host.store.updatePinnedAt(newId, old.pinnedAt as number));
    }
    if (old.tabNote) this.afterCreate(`note of ${newId}`, () => this.host.store.updateTabNote(newId, old.tabNote as string));
  }

  /** One step after the new tab is up. The tab is running by now, so a step
   *  that fails (a database error) must not make the caller think the whole
   *  replacement failed (it would open the same conversation again): log it,
   *  and let the other steps and the new id through. */
  private afterCreate(what: string, step: () => void): void {
    try { step(); } catch (err) {
      console.error(`[TabRestorer] ${what} failed: ${(err as Error).message}`);
    }
  }
}
