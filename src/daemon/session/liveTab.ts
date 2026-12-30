import type { EventLog } from '../store/EventLog.js';
import type { BatchJobInterceptor } from './BatchJobInterceptor.js';

/** The CLI inside a claude/codex tab: not yet shown its own title, up, or
 *  exited back to the cmd prompt (the PTY — cmd.exe — lives on). */
export type CliState = 'starting' | 'up' | 'gone';

/**
 * Everything the daemon remembers about ONE running tab, in memory only. One
 * object per tab, so that a tab's end (tabTeardown.ts) has one thing to drop
 * and nothing to forget by name.
 *
 * What must outlive the PTY is NOT kept here: an exit the database could not
 * record yet lives in ExitHandling, the replaced-row memory in TabRestorer,
 * and the people listening to a tab's events in TabEvents (keyed by id).
 * Per-tab state of the shared trackers (work state, output activity, agy
 * task count, log warning, signal marks) stays with them; TabTeardown tells
 * each to forget the tab.
 *
 * What tab schedules read (the nonce, start and output times, paste mode,
 * keys, draft, waits) is memory only too; see
 * docs/superpowers/specs/2026-12-07-tab-schedule-design.md.
 */
export class LiveTab {
  /** The PTY the tab runs on; set when it is registered. */
  ptyId = '';
  /** True from registration until the tab starts ending (TabRegistry). */
  live = false;
  /** Its event log; null once the tab has closed it. */
  log: EventLog | null;
  /** Answers "Terminate batch job (Y/N)?" for the tab. */
  interceptor: BatchJobInterceptor | null = null;

  /** The random value the tab's skill requests must carry (claude/codex tabs
   *  started with a request folder). */
  nonce: string | undefined;
  /** When the PTY started, when the tab last printed anything, and when
   *  last_seen_at was last persisted (or tried, see LastSeenWriter). */
  startedAt: number | undefined;
  lastOutputAt: number | undefined;
  lastSeenWrittenAt = 0;
  /** The last write of last_seen_at failed (reported once per tab). */
  lastSeenFailed = false;

  /** Bracketed paste mode the CLI set (ESC[?2004h/l); undefined until it set
   *  one. */
  pasteMode: boolean | undefined;
  /** The end of the last output chunk, to catch a sequence split across two. */
  private pasteTail = '';

  /** The user's last key (not terminal replies, focus or mouse), a counter
   *  bumped by each. */
  keyedAt: number | undefined;
  inputGen = 0;
  /** Characters probably in the composer: 0, a count, or UNKNOWN
   *  (inputDraft.ts), and when that guess last changed while above 0. */
  draft = 0;
  draftAt: number | undefined;
  /** When the user last typed into the tab (or a schedule sent its prompt);
   *  read only by 유휴 탭 자동 종료 (lastTypedAt). */
  typedAt: number | undefined;
  /** deliverPrompt's pending waits; null until the first one. Cancelled when
   *  the tab ends. */
  waits: Set<() => void> | null = null;

  /** The tab's processes (pid → name) when it first worked in this run: null
   *  when they couldn't be read, undefined when not taken yet (see
   *  processWatch.ts). */
  baseline: Map<number, string> | null | undefined;
  /** Its first run counted as work (done, input, or long enough and stopped
   *  with Esc), not a start-up blink: the baseline stays. */
  worked = false;

  /** The conversation id last taken from a signal. */
  signalConv: string | undefined;
  /** agy tabs: the context window as its last signal said. */
  agyContext: { used: number; window: number; at: number } | null = null;

  /** `tool` is what the request asked for. agy is not in the daemon's Tool
   *  type, but its tabs carry it (the column is plain text; see
   *  routes/panes.ts), so it is kept as a string. */
  constructor(readonly id: string, readonly tool: string, log: EventLog) {
    this.log = log;
  }

  /** Bracketed paste on/off as the CLI last set it. The previous chunk's last
   *  7 characters are kept: never a whole sequence (8), but its start. */
  notePasteMode(data: string): void {
    const prev = this.pasteTail;
    const escNearEnd = data.lastIndexOf('\x1b') >= Math.max(0, data.length - 7);
    if (prev === '' && !escNearEnd && !data.includes('2004')) return;
    const text = prev + data;
    const on = text.lastIndexOf('\x1b[?2004h');
    const off = text.lastIndexOf('\x1b[?2004l');
    if (on >= 0 || off >= 0) this.pasteMode = on > off;
    const tail = text.slice(-7);
    const esc = tail.lastIndexOf('\x1b');
    this.pasteTail = esc >= 0 ? tail.slice(esc) : '';
  }

  /** Whether the tab ever had a delivery wait: a mark of past use that the
   *  quit path goes by (see TabTeardown). */
  hadWaits(): boolean {
    return this.waits !== null;
  }

  /** Resolves every pending delivery wait with false (the tab ended). */
  cancelWaits(): void {
    const waits = this.waits;
    this.waits = null;
    if (waits) for (const cancel of [...waits]) cancel();
  }
}

/**
 * The tabs that run on a PTY now, by session id and by PTY id.
 *
 * A tab ends in two steps so that listeners told of it halfway see what they
 * always saw: `unmap` (no PTY, not live: the tab can no longer be written to,
 * resized or found by its PTY) and, once everything has been forgotten,
 * `drop` (gone for every reading). Between the two, `held` still finds the
 * tab's own readings (its tool, draft, keys…) while `live` does not.
 */
export class TabRegistry {
  private readonly bySid = new Map<string, LiveTab>();
  private readonly byPty = new Map<string, string>();

  /** The tab if its PTY is running (the "bySessionId has it" of old). */
  live(sid: string): LiveTab | undefined {
    const tab = this.bySid.get(sid);
    return tab?.live ? tab : undefined;
  }

  /** The tab's state while it exists at all, also while it is ending. */
  held(sid: string): LiveTab | undefined {
    return this.bySid.get(sid);
  }

  /** The live tab a PTY belongs to. */
  sidOfPty(ptyId: string): string | undefined {
    return this.byPty.get(ptyId);
  }

  /** Every live tab, in the order they started. */
  liveTabs(): LiveTab[] {
    return [...this.bySid.values()].filter((t) => t.live);
  }

  get size(): number {
    return this.bySid.size;
  }

  /** The PTY is running: from now on the tab is live. */
  add(tab: LiveTab): void {
    tab.live = true;
    this.bySid.set(tab.id, tab);
    this.byPty.set(tab.ptyId, tab.id);
  }

  /** The tab starts ending: no longer live, its PTY no longer maps to it. */
  unmap(tab: LiveTab): void {
    tab.live = false;
    this.byPty.delete(tab.ptyId);
  }

  /** The tab has been forgotten. */
  drop(tab: LiveTab): void {
    if (this.bySid.get(tab.id) === tab) this.bySid.delete(tab.id);
  }

  clear(): void {
    for (const tab of this.bySid.values()) tab.live = false;
    this.bySid.clear();
    this.byPty.clear();
  }
}
