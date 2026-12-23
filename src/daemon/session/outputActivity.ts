/**
 * "출력 중" for the 실행 중인 세션 panel: is the CLI actually producing work
 * right now? Any PTY output used to count, and much of it is not work:
 *  - claude answers every mouse move over its tab (?1003h) with a mode-reset
 *    burst (ESC(B SI ESC[?2004h ?1000h …) that prints nothing;
 *  - an idle codex repaints a digit or two of its status line about once a minute;
 * so idle tabs read "출력 중" for 10 s at a time (seen in the session logs).
 * Work is output with visible text, repeatedly: 3 such chunks within 3 s.
 *
 * Visible text is not enough either: an idle CLI redraws when the terminal
 * nudges it — a wheel scroll, a mouse drag, a resize when its screen is shown
 * again — and that read as work too, so the panel said "방금" for tabs that
 * had finished long before. Output within REACTION_MS of such a poke is the
 * CLI answering it, not work. Typed keys are not pokes: Enter starts real work.
 *
 * Kept in memory only — last_seen_at (tab order, idle-suspend, log
 * retention) is untouched.
 */

/** How long a CLI's answer to a poke may take. Measured on idle tabs in the
 *  session logs: mouse replies within 50 ms, resize repaints within 300 ms
 *  for ~97 % (500 ms: 97–99 %). */
export const REACTION_MS = 500;

// SGR (?1006) and X10 mouse reports, focus in/out: input the terminal sends
// on its own, never typed.
// eslint-disable-next-line no-control-regex
const POKE_INPUT = /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\x20-\xff]{3}|\x1b\[[IO])+$/;

/** True when `data` is only mouse/focus reports. */
export function isPokeInput(data: string): boolean {
  return POKE_INPUT.test(data);
}

// CSI, OSC (BEL or ST), DCS/SOS/PM/APC strings, then any other ESC sequence.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]/g;
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\x00-\x1f\x7f\s]/g;

/** True when the chunk prints something besides escapes, controls and spaces. */
export function hasVisibleText(data: string): boolean {
  return data.replace(ESCAPES, '').replace(INVISIBLE, '').length > 0;
}

export const BUSY_WINDOW_MS = 3000;
export const BUSY_MIN_CHUNKS = 3;

export class OutputActivity {
  private readonly recent = new Map<string, number[]>();
  private readonly busyAt = new Map<string, number>();
  private readonly pokedAt = new Map<string, number>();

  /** The terminal nudged `sid` (mouse/focus report, resize): what it prints
   *  in the next REACTION_MS is its answer, not work. */
  poke(sid: string, now: number): void {
    this.pokedAt.set(sid, now);
  }

  /** Feed one output chunk of `sid` at time `now`. */
  note(sid: string, data: string, now: number): void {
    if (!hasVisibleText(data)) return;
    const poked = this.pokedAt.get(sid);
    if (poked !== undefined && now - poked < REACTION_MS) return;
    const times = (this.recent.get(sid) ?? []).filter((t) => now - t < BUSY_WINDOW_MS);
    times.push(now);
    this.recent.set(sid, times.slice(-BUSY_MIN_CHUNKS));
    if (times.length >= BUSY_MIN_CHUNKS) this.busyAt.set(sid, now);
  }

  /** Last time `sid` was producing work, or null if never (since launch). */
  lastBusyAt(sid: string): number | null {
    return this.busyAt.get(sid) ?? null;
  }

  forget(sid: string): void {
    this.recent.delete(sid);
    this.busyAt.delete(sid);
    this.pokedAt.delete(sid);
  }

  clear(): void {
    this.recent.clear();
    this.busyAt.clear();
    this.pokedAt.clear();
  }
}
