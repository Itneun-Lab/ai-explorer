/**
 * Lightweight module-level lookup from session id → live TerminalInstance.
 *
 * Used by Pane.svelte's ResizeObserver to ask the active instance for its
 * actual measured cell dimensions (via xterm's FitAddon.proposeDimensions),
 * rather than using a static CELL_W/CELL_H estimate that drifts by ~6% from
 * the real cell size and accumulates 2–3 rows of blank space at the bottom
 * of every terminal.
 *
 * Type erased to break a circular import (TerminalInstance ⇄ Pane).
 */
export interface ResizeMeasurer {
  proposeDimensions(): { cols: number; rows: number } | null;
  /** The PTY's cols/rows as last confirmed by the daemon (spawn/resize
   *  events) — NOT the xterm grid, which Pane resizes first. Used to avoid a
   *  redundant resize request (and thus an avoidable TUI redraw) when the
   *  container size hasn't actually changed, and to detect a PTY that missed
   *  a resize. */
  currentDimensions(): { cols: number; rows: number };
  /** Changes each time the daemon confirms a PTY size for this terminal, and
   *  is never the same for two terminals: see `resizePending`. */
  confirmedAt(): number;
  /** Resize the xterm grid immediately, ahead of the PTY. There is exactly
   *  one viewer, so the screen no longer waits for the daemon's echo. */
  resizeLocal(cols: number, rows: number): void;
  /** Snap the xterm viewport to the bottom of its buffer. Used after a PTY
   *  resize so the TUI's redraw is what the user sees, even if they had
   *  scrolled up into scrollback before the resize. */
  scrollToBottom(): void;
  /** Move browser focus into this terminal, routed through the IME-isolating
   *  proxy textarea (never xterm's own helper textarea). Idempotent — see
   *  Pane.svelte's pane-focused effect for why that matters. */
  focus(): void;
}

const instances = new Map<string, ResizeMeasurer>();

export function registerInstance(sid: string, inst: ResizeMeasurer): void {
  instances.set(sid, inst);
}

export function unregisterInstance(sid: string): void {
  instances.delete(sid);
}

export function getInstance(sid: string): ResizeMeasurer | undefined {
  return instances.get(sid);
}

/** A PTY resize a pane or slot asked for, and the terminal's `confirmedAt` then. */
export interface SentResize { sid: string; cols: number; rows: number; confirmedAt: number }

/** What `resizePending` needs to remember about a request being sent now. */
export function sentResize(sid: string, cols: number, rows: number): SentResize {
  return { sid, cols, rows, confirmedAt: instances.get(sid)?.confirmedAt() ?? 0 };
}

/**
 * True while `last` asked for this same size and the daemon has confirmed no
 * PTY size for the terminal since: the echo is still on its way, so asking
 * again would only redraw the CLI twice. Once any size is confirmed, a PTY
 * that is not at the wanted size needs asking again, even for a size asked for
 * before: the tab was shown in another pane or slot meanwhile, which sized its
 * PTY there (2026-12-22: 4-split → 2-split → back kept 49 rows in a 23-row slot).
 */
export function resizePending(last: SentResize | null, sid: string, cols: number, rows: number): boolean {
  return !!last && last.sid === sid && last.cols === cols && last.rows === rows
    && last.confirmedAt === (instances.get(sid)?.confirmedAt() ?? 0);
}

/**
 * A terminal switched renderer (WebGL → DOM after a lost GPU context). The two
 * renderers measure a cell differently (the WebGL one floors it to whole device
 * pixels), so the cols that fitted before may overflow the host now, and no
 * container resize happens to trigger a re-fit. Whoever sizes PTYs listens and
 * re-measures. Plain window event: TerminalInstance ⇄ Pane stay decoupled.
 */
const RENDERER_CHANGED = 'aie:terminal-renderer-changed';

export function announceRendererChange(sid: string): void {
  window.dispatchEvent(new CustomEvent<string>(RENDERER_CHANGED, { detail: sid }));
}

/** Calls `fn(sid)` on every renderer change; returns the unsubscribe function. */
export function onRendererChange(fn: (sid: string) => void): () => void {
  const handler = (e: Event): void => fn((e as CustomEvent<string>).detail);
  window.addEventListener(RENDERER_CHANGED, handler);
  return () => window.removeEventListener(RENDERER_CHANGED, handler);
}
