import { drainWithBudget, yieldFrame } from './drainScheduler';

/** Wall-clock budget (ms) the replay drain may hold the main thread for in a
 *  single uninterrupted slice. ~2 frames at 60Hz. Lets clicks/keystrokes
 *  interleave during a multi-MB drain without inflating end-to-end time. */
const DRAIN_BUDGET_MS = 40;

/**
 * Cap each `term.write` call at ~64KB. The server already caps WS messages
 * at the same size (see PtyManager.MAX_BATCH_CHARS), but the RAF-aligned
 * coalesce path below can join many WS messages received in one frame into
 * a single bigger buffer. Without this cap, that joined buffer would be a
 * single huge synchronous write — xterm.js's parser starts misbehaving on
 * multi-MB writes (mosaic glyphs, leaked CSI codes).
 */
const MAX_WRITE_CHARS = 64_000;

/** Fallback drain interval when rAF isn't firing. Chromium pauses rAF for
 *  windows it believes are occluded — misdetected under RDP — so a drain
 *  gated on rAF alone froze all output until a resize forced a recomposite.
 *  setTimeout keeps firing in that state (throttled to ≥1s at worst), so
 *  bytes keep reaching xterm's buffer and the next real paint is current. */
const DRAIN_FALLBACK_MS = 250;

/** How long to wait for the server's `replay-end` before treating what has
 *  arrived as the whole history. Long enough that legitimate large sessions
 *  finish replay first. */
const REPLAY_WATCHDOG_MS = 10_000;

/** A write xterm hasn't finished after this long (and STALL_CONFIRM_MS more),
 *  with the window visible and nothing else finishing meanwhile, never will:
 *  64KB takes milliseconds. */
const STALL_MS = 15_000;
const STALL_CONFIRM_MS = 5_000;
/** The same once the page reported an error: likely the parser's. */
const STALL_AFTER_ERROR_MS = 2_000;
const STALL_AFTER_ERROR_CONFIRM_MS = 1_000;

/** Same surrogate-pair-safe slice helper as PtyManager.safeChunkLength. */
export function safeChunkLength(value: string, maxLength: number): number {
  if (value.length <= maxLength) return value.length;
  if (maxLength <= 0) return 0;
  const last = value.charCodeAt(maxLength - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return maxLength === 1 ? 0 : maxLength - 1;
  }
  return maxLength;
}

/** What the queue needs from the terminal it feeds. */
export interface WriteQueueHost {
  /** xterm's `write`: `done` runs once the parser has processed `data`. */
  write(data: string, done?: () => void): void;
  /** Before each chunk handed to the terminal (ImeGuard: composition-during-
   *  output desync detection wants to know when bytes arrive). */
  beforeWrite(): void;
  /** Repaint every row. */
  refresh(): void;
  scrollToBottom(): void;
  /** A tail the cursor guard is still holding back, taken at the end of the
   *  replay (it is history too). */
  takeHeldTail(): string;
  /** Hidden documents (real or occlusion-misdetected) get no rAF. */
  isHidden(): boolean;
  /** The replayed history has been parsed (reported once). */
  onReplayDone(): void;
  /** The terminal stopped taking writes for good (reported once). An
   *  exception inside xterm's parser leaves its buffer stuck: no later write
   *  is drawn or called back, and reset() doesn't help. */
  onStalled?(): void;
}

/**
 * The path from PTY output to `term.write`: RAF-aligned coalescing, 64KB
 * back-pressure, the one-shot replay of the attach backfill, and the
 * synchronous path for hidden windows.
 *
 * Without the queue, each incoming WS output event called term.write directly,
 * and a heavy stream (initial replay, CLI start-up dumping a wall of text)
 * produced N synchronous calls per RAF — cursor flickers hard because it
 * re-positions on every call, and the UI thread stalls because xterm's
 * parser runs unbroken. We coalesce on RAF, then drain in 64KB chunks
 * with the next chunk gated on the previous term.write callback so the
 * browser gets a paint window between chunks.
 *
 * Initial-attach replay: the server sends a `replay-end` sentinel after the
 * attach backfill and before live subscription. Until that arrives we hold
 * incoming output in `pending` *without* scheduling RAF drains, then flush all
 * of it via tight, back-to-back `term.write` callbacks and snap the viewport
 * to the bottom. The visual difference is night-and-day for big sessions: the
 * user sees the full screen at once instead of watching text scroll in from
 * the top over 1–2 seconds, and the final scrollback position is the latest
 * output rather than the start of the session. After the first replay-end this
 * stays false forever — WS reconnect catch-ups are tiny and reusing the live
 * path keeps the viewport from jumping if the user had scrolled up.
 */
export class WriteQueue {
  private pending = '';
  private writeInProgress = false;
  private writeRafId: number | null = null;
  /** setTimeout racing the rAF in scheduleDrain — see DRAIN_FALLBACK_MS. */
  private drainFallbackId: ReturnType<typeof setTimeout> | null = null;
  private refreshRafId: number | null = null;
  /** Watchdog for replay-end: fires the same flush path if the server never
   *  sends the sentinel (old daemon, dropped frame). */
  private replayWatchdogId: ReturnType<typeof setTimeout> | null = null;
  private replaying = true;
  private historyParsing = true;
  /** Set by dispose(): an end-of-replay drain still running stops writing
   *  and never reports done (a reused view would hide its next tab's
   *  loading overlay early). */
  private disposed = false;
  /** Writes xterm hasn't called back yet. */
  private outstanding = 0;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private stallSuspected = false;

  constructor(private readonly host: WriteQueueHost, private readonly label: string) {}

  /** Still before `replay-end`: what arrives is (part of) the history. */
  get inReplay(): boolean { return this.replaying; }

  /** True until the replayed history has gone through xterm's parser. That
   *  happens after inReplay turns false (endReplay writes the buffer), so the
   *  OSC 52 and bell handlers check this instead: a copy or a bell in
   *  history is not a new one — without it, opening the app or reloading
   *  put an old copied text back on the clipboard and rang old bells.
   *  While it is true only history is written to xterm; live output waits
   *  in `pending` (enqueue, drainAllForHidden), so the parser finishes
   *  history exactly when the last history write calls back. */
  get historyPending(): boolean { return this.historyParsing; }

  /** Start the replay-end watchdog (see REPLAY_WATCHDOG_MS). */
  startReplayWatchdog(): void {
    this.replayWatchdogId = setTimeout(() => {
      this.replayWatchdogId = null;
      if (this.replaying) {
        try {
          console.warn(`[terminal ${this.label}] replay-end watchdog fired (no signal in 10s)`);
        } catch { /* */ }
        this.endReplay();
      }
    }, REPLAY_WATCHDOG_MS);
  }

  /** Append already-filtered PTY output and schedule its delivery.
   *  During the initial attach replay we just buffer — the RAF/back-pressure
   *  path is for live streaming where back-to-back chunks would flicker. The
   *  replay-end signal triggers a single tight drain via `endReplay()`. */
  enqueue(data: string): void {
    if (data.length === 0) return;
    this.pending += data;
    // History first: live output waits until it has been parsed.
    if (this.historyParsing) return;
    // Hidden documents (real or occlusion-misdetected) get no rAF at all —
    // write synchronously so output keeps reaching xterm's buffer instead of
    // piling up until the window becomes visible again.
    if (this.host.isHidden()) {
      this.drainAllForHidden();
      return;
    }
    this.scheduleDrain();
  }

  /** End-of-replay: dump everything we buffered into xterm in tight chained
   *  chunks (no RAF between, no UI paint pause), then snap to the bottom and
   *  flip to live mode. The chunks are still 64KB-capped to keep xterm's
   *  parser within its sweet spot, and chained via `term.write` callbacks
   *  rather than a single huge buffer so the parser yields control between
   *  chunks (otherwise multi-MB sessions choke the main thread).
   *
   *  Crucially, `host.onReplayDone` is invoked only AFTER xterm acknowledges
   *  the last chunk (i.e. the parser has actually processed every byte). For
   *  big sessions the parse pass alone is 1–2s; firing the callback earlier
   *  would hide the "불러오는 중…" overlay while the pane is still blank.
   *  Does nothing after the first time. */
  endReplay(): void {
    if (!this.replaying) return;
    this.replaying = false;
    if (this.replayWatchdogId !== null) {
      clearTimeout(this.replayWatchdogId);
      this.replayWatchdogId = null;
    }
    // Cancel any drain that scheduleDrain might have queued before us (it
    // shouldn't have, since enqueue skips it during replay, but be safe).
    this.cancelScheduledDrain();
    // Everything up to replay-end is history. It goes to xterm on its own;
    // output arriving meanwhile is live and waits behind it (enqueue), so
    // a new copy or bell isn't muted as history, nor an old one replayed.
    // A tail the cursor guard is still holding back is history too: let out
    // by its timer it would be parsed as live (an old OSC 52 copy in it
    // would reach the clipboard).
    const history = this.pending + this.host.takeHeldTail();
    this.pending = '';
    this.drainAllSync(history, () => {
      this.historyParsing = false;
      this.host.onReplayDone();
      if (this.pending.length === 0) return;
      if (this.host.isHidden()) this.drainAllForHidden();
      else this.scheduleDrain();
    });
  }

  /** Tab is hidden — RAF is throttled, so just dump everything synchronously.
   *  xterm's parser still runs (it's microtask-based), DOM updates queue and
   *  apply on the next paint when the tab becomes visible again. */
  drainAllForHidden(): void {
    // Not while history is going in: this write has no callback to tell
    // when the parser is past it (endReplay lets live output through).
    if (this.historyParsing) return;
    this.cancelScheduledDrain();
    if (this.pending.length === 0) return;
    const all = this.pending;
    this.pending = '';
    this.host.beforeWrite();
    this.put(all, () => { /* only to know it was taken */ });
  }

  /** The page reported an uncaught error: look at a pending write soon. */
  pageError(): void {
    if (this.outstanding === 0 || this.stallSuspected) return;
    this.watch(STALL_AFTER_ERROR_MS, STALL_AFTER_ERROR_CONFIRM_MS);
  }

  private put(data: string, done: () => void): void {
    this.outstanding++;
    if (this.stallTimer === null) this.watch(STALL_MS);
    this.host.write(data, () => {
      this.outstanding--;
      this.stallSuspected = false;
      if (this.outstanding === 0) this.unwatch();
      else this.watch(STALL_MS);
      done();
    });
  }

  private watch(ms: number, confirmMs = STALL_CONFIRM_MS): void {
    this.unwatch();
    if (this.disposed) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      // A hidden window's timers (xterm's too) run once a minute at worst.
      if (this.host.isHidden()) { this.stallSuspected = false; this.watch(STALL_MS); return; }
      // Twice: after a sleep or a long block, this timer may run before
      // xterm's own.
      if (!this.stallSuspected) { this.stallSuspected = true; this.watch(confirmMs); return; }
      this.host.onStalled?.();
    }, ms);
  }

  private unwatch(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  dispose(): void {
    this.disposed = true;
    this.unwatch();
    this.cancelScheduledDrain();
    if (this.refreshRafId !== null) {
      cancelAnimationFrame(this.refreshRafId);
      this.refreshRafId = null;
    }
    if (this.replayWatchdogId !== null) {
      clearTimeout(this.replayWatchdogId);
      this.replayWatchdogId = null;
    }
    this.pending = '';
  }

  /** Cancel both legs of the scheduleDrain race. */
  private cancelScheduledDrain(): void {
    if (this.writeRafId !== null) {
      cancelAnimationFrame(this.writeRafId);
      this.writeRafId = null;
    }
    if (this.drainFallbackId !== null) {
      clearTimeout(this.drainFallbackId);
      this.drainFallbackId = null;
    }
  }

  /** End-of-replay drain. Routes through drainWithBudget so a multi-MB
   *  flush can't monopolise the main thread for seconds at a time — the
   *  scheduler yields to rAF whenever a slice exceeds DRAIN_BUDGET_MS.
   *  Caller passes a callback; we run it after `text` has been parsed and
   *  the cursor lands at the bottom. */
  private drainAllSync(text: string, onComplete: () => void): void {
    let rest = text;
    void drainWithBudget(
      {
        take: (max) => {
          if (this.disposed || rest.length === 0) return null;
          const n = safeChunkLength(rest, max);
          if (n === 0) return null;
          const chunk = rest.slice(0, n);
          rest = rest.slice(n);
          this.host.beforeWrite();
          return chunk;
        },
        write: (chunk) => new Promise<void>((resolve) => {
          this.put(chunk, () => resolve());
        }),
        // Frames stop in a hidden window; the timeout keeps history going
        // there (copies and bells stayed muted until it was shown).
        yieldOnce: () => yieldFrame(DRAIN_FALLBACK_MS),
      },
      { budgetMs: DRAIN_BUDGET_MS, maxChunkChars: MAX_WRITE_CHARS },
    ).then(() => {
      if (this.disposed) return;
      this.scheduleRendererRefresh();
      try { this.host.scrollToBottom(); } catch { /* not mounted */ }
      onComplete();
    });
  }

  private scheduleDrain(): void {
    if (this.writeInProgress || this.writeRafId !== null || this.drainFallbackId !== null) return;
    if (this.pending.length === 0) return;
    // rAF + timeout race: rAF gives paint-aligned batching in the normal
    // case; the timeout keeps the queue moving when Chromium has paused rAF
    // for a window it (mis)believes is occluded — see DRAIN_FALLBACK_MS.
    const fire = (): void => {
      this.cancelScheduledDrain();
      this.drainNext();
    };
    this.writeRafId = requestAnimationFrame(fire);
    this.drainFallbackId = setTimeout(fire, DRAIN_FALLBACK_MS);
  }

  /** Take one safe ≤64KB chunk, write it, and only schedule the next chunk
   *  once xterm acks the current one. This gives the browser a paint window
   *  between chunks so the UI (cursor blink, scrollbar position) stays calm
   *  under heavy output. */
  private drainNext(): void {
    if (this.writeInProgress || this.pending.length === 0) return;
    const takeLength = safeChunkLength(this.pending, MAX_WRITE_CHARS);
    if (takeLength === 0) {
      // Should not normally happen — pending starting with a lone high
      // surrogate would mean upstream split a pair, which the server's
      // safeChunkLength already prevents. Bail rather than spin.
      return;
    }
    const chunk = this.pending.slice(0, takeLength);
    this.pending = this.pending.slice(takeLength);
    this.writeInProgress = true;
    // Notify the IME guard before each chunk — composition-during-output
    // desync detection wants to know when bytes arrive, not just once per
    // RAF batch.
    this.host.beforeWrite();
    this.put(chunk, () => {
      this.writeInProgress = false;
      // Force xterm to repaint at the end of each chunk, in one batched pass
      // per RAF. Without this, xterm's incremental renderer can leave the
      // cursor blinking erratically and rows looking smeared during the
      // initial replay of a long-running session — the user-visible "심한
      // 깜빡임" symptom. Matches the Electron build's behavior.
      this.scheduleRendererRefresh();
      if (this.pending.length > 0) this.scheduleDrain();
    });
  }

  private scheduleRendererRefresh(): void {
    if (this.refreshRafId !== null) return;
    this.refreshRafId = requestAnimationFrame(() => {
      this.refreshRafId = null;
      try { this.host.refresh(); } catch { /* not mounted */ }
    });
  }
}
