/**
 * agy's own count of the commands it has running, read from its footer.
 * Measured in the session logs (2026-12-08, 7 of 28 agy sessions, counts
 * 1–2): agy lists a command there once it has run for about 10 s, without the
 * user pressing Ctrl+B, and draws the footer without the segment when the
 * count drops back to 0. agy sets no terminal title, so this is the only
 * thing it says about running commands.
 *
 * The footer as drawn (raw):
 *   `auto ESC[…m · Gemini 3 Neon · medium · 1 task(s) · /tasks ESC[?…`
 *   `Gemini 3 Argon · medium ESC[…H`
 * — model, effort, the count with `/tasks`, then an escape sequence at once.
 * Only that shape counts: "Completed 2 task(s)" or "priority · high" in a
 * command's output or an answer must not set or clear the count.
 */

/** A footer draw: model (a capitalized word and 1–4 more), effort, the count
 *  if any, then an escape sequence right away. */
// eslint-disable-next-line no-control-regex
const FOOTER = /[A-Z][\w.-]*(?: [\w.()-]+){1,4} · (?:minimal|low|medium|high|xhigh|max)(?: · (\d+) task\(s\) · \/tasks)?(?=\x1b)/g;
/** Raw output kept to read a footer split across chunks… */
const TAIL = 240;
/** …when the next chunk follows this soon. */
const TAIL_MS = 500;

interface Track {
  tasks: number;
  tail: string;
  tailAt: number;
}

export class AgyTaskTracker {
  private readonly tracks = new Map<string, Track>();

  /** Feed one output chunk of an agy tab. */
  note(sid: string, data: string, now: number): void {
    let t = this.tracks.get(sid);
    if (!t) { t = { tasks: 0, tail: '', tailAt: -Infinity }; this.tracks.set(sid, t); }
    // The recent output of chunks that came close together (a footer may
    // arrive in several pieces), bounded.
    const joined = now - t.tailAt <= TAIL_MS ? t.tail + data : data;
    t.tail = joined.slice(-TAIL);
    t.tailAt = now;
    if (!joined.includes('·')) return;
    // The last footer drawn wins (one already read in the kept tail reads
    // the same again).
    let last: number | null = null;
    for (const m of joined.matchAll(FOOTER)) last = m[1] ? Number(m[1]) : 0;
    if (last !== null) t.tasks = last;
  }

  /** Commands agy last said it has running (0 when none or not an agy tab). */
  get(sid: string): number {
    return this.tracks.get(sid)?.tasks ?? 0;
  }

  forget(sid: string): void {
    this.tracks.delete(sid);
  }
}
