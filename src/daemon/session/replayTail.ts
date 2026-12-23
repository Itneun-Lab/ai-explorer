import type { SessionEvent } from '../types/session.js';

/**
 * Initial-attach replay keeps only the end of a session's log.
 *
 * Every (re)mount of a tab used to replay the whole log from seq 1 — 15 MB
 * for a busy tab today, 65 MB for old ones — built and sent in one
 * synchronous burst through the main process to a terminal that keeps only
 * ~500 lines of scrollback. Almost all of it was thrown away, after spiking
 * memory in the main process and the renderer.
 *
 * Now only the end is replayed: at least the last `softChars` of output,
 * starting at the latest point where the screen was drawn from scratch (a
 * resize — the CLI redraws — or a screen clear / alternate-screen switch),
 * as long as that point is within `hardChars` of the end. TUIs redraw only
 * the cells that change, so a cut anywhere else can leave e.g. a status bar
 * drawn hours ago half-missing. With no such point in reach, the plain
 * `softChars` tail is used.
 *
 * What the skipped part left switched on (alternate screen, mouse reporting,
 * bracketed paste, cursor keys mode, keypad mode, scroll region) is replayed
 * first as a short prefix, and the last size before the cut is sent first, so
 * the terminal ends up as if it had seen everything.
 */

/** Output characters always kept when the log has them: far more than 500
 *  lines of a heavily coloured full-width TUI. */
export const REPLAY_SOFT_CHARS = 2 * 1024 * 1024;
/** How far back a clean redraw point is looked for — also the most output
 *  ever replayed (and held in memory) at once, ~16 MB as UTF-16. */
export const REPLAY_HARD_CHARS = 8 * 1024 * 1024;

const PRIVATE_MODE = /\x1b\[\?([0-9;]+)([hl])/g;
const KEYPAD = /\x1b([=>])/g;
const SCROLL_REGION = /\x1b\[(\d*(?:;\d*)?)r/g;
/** Clear screen, full reset, or entering the alternate screen. */
const FULL_REDRAW = /\x1b\[2J|\x1bc|\x1b\[\?(?:1049|1047|47)h/;
/** Longest sequence we track, so one split across two output chunks is
 *  still seen (rescanning a sequence already applied is harmless — the
 *  state is "last one wins" and order is preserved). */
const CARRY = 48;

/** Terminal modes left behind by output we skip. */
export class TerminalModeTracker {
  private readonly modes = new Map<string, 'h' | 'l'>();
  private keypad: '=' | '>' | null = null;
  private region: string | null = null;
  private carry = '';

  feed(data: string): void {
    const s = this.carry + data;
    for (const m of s.matchAll(PRIVATE_MODE)) {
      const set = m[2] as 'h' | 'l';
      for (const n of m[1]!.split(';')) {
        if (!n) continue;
        this.modes.delete(n); // keep the order modes were last changed in
        this.modes.set(n, set);
      }
    }
    for (const m of s.matchAll(KEYPAD)) this.keypad = m[1] as '=' | '>';
    for (const m of s.matchAll(SCROLL_REGION)) this.region = m[1]!;
    this.carry = s.slice(-CARRY);
  }

  /** Sequences that put a fresh terminal into the tracked state. Modes first
   *  (1049 picks the buffer), then the scroll region of that buffer. */
  prefix(): string {
    let out = '';
    for (const [n, set] of this.modes) out += `\x1b[?${n}${set}`;
    if (this.keypad) out += `\x1b${this.keypad}`;
    if (this.region !== null) out += `\x1b[${this.region}r`;
    return out;
  }
}

/** The output text an event carries, or null when it is not output. */
export const outputOf = (ev: SessionEvent): string | null =>
  ev.kind === 'output' && typeof ev.payload['data'] === 'string' ? (ev.payload['data'] as string) : null;

const isRedrawPoint = (ev: SessionEvent): boolean => {
  if (ev.kind === 'resize' || ev.kind === 'spawn') return true;
  const d = outputOf(ev);
  return d !== null && FULL_REDRAW.test(d);
};

/**
 * The events to replay for an initial attach: all of them when the log's
 * output fits in `softChars`, else a tail (see the module comment). Memory
 * stays bounded by `hardChars` however long the log is. Seqs stay strictly
 * increasing, so the client's lastSeq bookkeeping is unchanged.
 */
export function replayTail(
  events: Iterable<SessionEvent>,
  softChars = REPLAY_SOFT_CHARS,
  hardChars = Math.max(softChars, REPLAY_HARD_CHARS),
): SessionEvent[] {
  const modes = new TerminalModeTracker();
  let lastSize: SessionEvent | null = null;
  let dropped = false;
  const drop = (old: SessionEvent): void => {
    dropped = true;
    const od = outputOf(old);
    if (od !== null) modes.feed(od);
    else if (old.kind === 'spawn' || old.kind === 'resize') lastSize = old;
  };

  // Pass 1: hold the last `hardChars` of output (never fewer than the
  // newest event); everything older is certainly skipped.
  const ring: SessionEvent[] = [];
  let head = 0;
  let chars = 0;
  for (const ev of events) {
    ring.push(ev);
    const d = outputOf(ev);
    if (d === null) continue;
    chars += d.length;
    while (chars > hardChars && head < ring.length - 1) {
      const old = ring[head]!;
      ring[head++] = undefined as unknown as SessionEvent;
      const od = outputOf(old);
      if (od !== null) chars -= od.length;
      drop(old);
    }
    if (head > 4096 && head * 2 > ring.length) { ring.splice(0, head); head = 0; }
  }
  const held = ring.slice(head);
  if (!dropped && chars <= softChars) return held;

  // Pass 2: the soft cut — the first event of the last `softChars` of output.
  let soft = held.length - 1;
  let tail = 0;
  for (let i = held.length - 1; i >= 0; i--) {
    const d = outputOf(held[i]!);
    if (d !== null) {
      if (tail + d.length > softChars && i < held.length - 1) break;
      tail += d.length;
    }
    soft = i;
  }
  // Move it back to the latest clean redraw point at or before it, if any.
  let cut = soft;
  for (let i = soft; i >= 0; i--) {
    if (isRedrawPoint(held[i]!)) { cut = i; break; }
  }
  const clean = isRedrawPoint(held[cut]!);
  if (cut === 0 && !dropped) return held;

  for (let i = 0; i < cut; i++) drop(held[i]!);
  const kept = held.slice(cut);

  // Put the skipped modes in front of the first output. A cut that isn't a
  // clean point can fall inside an escape sequence split across two PTY
  // reads; start at the first escape so its tail isn't printed as text.
  const first = kept.findIndex((e) => outputOf(e) !== null);
  if (first >= 0) {
    const ev = kept[first]!;
    let data = outputOf(ev)!;
    if (!clean) {
      const esc = data.indexOf('\x1b');
      if (esc > 0) data = data.slice(esc);
    }
    kept[first] = { ...ev, payload: { ...ev.payload, data: modes.prefix() + data } };
  }
  // The size history was written at — unless the cut is itself a resize.
  const size = lastSize as SessionEvent | null;
  return size && kept[0]?.kind !== 'resize' && kept[0]?.kind !== 'spawn' ? [size, ...kept] : kept;
}
