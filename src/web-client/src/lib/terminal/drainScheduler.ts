/**
 * Time-budget drain scheduler.
 *
 * Replay-end and visibility-flush paths used to call xterm.write() in tight
 * chained loops, blocking the main thread for hundreds of ms (occasionally
 * 2+ seconds for large buffers). Browser long-task observer captured the
 * symptom — clicks and keystrokes queued, UI froze, then flushed at once.
 *
 * drainWithBudget keeps the same "drain to completion" guarantee but yields
 * to the host scheduler whenever a slice exceeds a wall-time budget, so
 * input/paint events can interleave. The dependency seams (take/write/
 * yieldOnce/now) keep the algorithm pure-async and testable without xterm.
 */

export interface DrainDeps {
  /** Pop up to `max` chars from the source. Return null when no more data. */
  take: (max: number) => string | null;
  /** Hand a chunk to the consumer. Resolves when the consumer acknowledges
   *  (e.g. xterm's parser has processed it). */
  write: (chunk: string) => Promise<void>;
  /** Release the main thread for one host scheduler tick. Typically wraps
   *  `requestAnimationFrame` so the next paint and any queued input events
   *  can run before the next slice. */
  yieldOnce: () => Promise<void>;
  /** Current wall time in ms. Injected for testability — production passes
   *  `performance.now`. */
  now?: () => number;
}

export interface DrainOptions {
  /** Max wall-clock ms a synchronous slice may run before we must yield. */
  budgetMs: number;
  /** Hard cap on chars per chunk passed to `take`. */
  maxChunkChars: number;
  /** Hook fired after each successful write, before any following yield.
   *  Lets the caller schedule refresh/cursor updates per chunk. */
  onChunkWritten?: () => void;
}

export async function drainWithBudget(deps: DrainDeps, opts: DrainOptions): Promise<void> {
  const now = deps.now ?? ((): number => performance.now());
  let sliceStart = now();
  while (true) {
    const chunk = deps.take(opts.maxChunkChars);
    if (chunk === null) return;
    await deps.write(chunk);
    opts.onChunkWritten?.();
    if (now() - sliceStart >= opts.budgetMs) {
      await deps.yieldOnce();
      sliceStart = now();
    }
  }
}

/** One host tick between drain slices: the next animation frame, or
 *  `fallbackMs` where frames have stopped (a hidden or occluded window). A
 *  replay drain waiting on frames alone stalled there until the window was
 *  shown again. */
export function yieldFrame(
  fallbackMs: number,
  raf: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
  caf: (id: number) => void = (id) => cancelAnimationFrame(id),
): Promise<void> {
  return new Promise<void>((resolve) => {
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = (): void => {
      caf(frame);
      clearTimeout(timer);
      resolve();
    };
    frame = raf(go);
    timer = setTimeout(go, fallbackMs);
  });
}
