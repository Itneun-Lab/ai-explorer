/**
 * "Did the AI CLI finish?" for claude and codex tabs, read from the terminal
 * title the CLI sets itself (OSC 0/2). Measured in the session logs
 * (docs/superpowers/specs/2026-12-07-work-done-standby-design.md):
 *  - claude: title starts with ◐/◑ (alternating about once a second) while it
 *    works, with ✳ while it rests;
 *  - codex: a braille spinner glyph (U+2800–28FF, ~10 frames a second) leads
 *    the title while it works and is dropped when it stops.
 * Neither rings the bell or sends a notification sequence, so this is the
 * only reliable signal.
 *
 * A stop is settled for SETTLE_MS before it counts: a spinner that comes back
 * within it was the same piece of work. A run shorter than MIN_RUN_MS (codex
 * blinks its spinner at start-up) is not work. A stop is "this reply ended",
 * not "everything ended": claude also stops while a permission prompt or a
 * question waits (→ 'input'), and may start again by itself when a background
 * shell or sub-agent returns — the state then goes back to 'working'.
 *
 * CLI signals (signalHub.ts, docs/superpowers/specs/2026-12-15-cli-signals-design.md)
 * refine this where they come. The title spinner stays the clock of "work
 * started / stopped"; what the stop was comes from the CLI:
 *  - claude: `Stop` = the turn ended, `PermissionRequest` = it asks; a stop with
 *    neither was an Esc (no hook fires): idle, no notification. `Stop` carries
 *    the background shells and agents. A tab that signals reads no screen text.
 *  - codex: `notify` = the turn ended; marks the tab. A stop without one (Esc, a
 *    failed turn) is idle, as with claude. Its prompts are still read from the
 *    screen.
 *  - agy: no title at all, so `agent_state` working/idle makes the runs and
 *    `tool_confirmation_pending` the prompts.
 * A tab that has never signalled is judged exactly as before.
 *
 * A claude stop with shells or agents still running is `unfinished` (servers
 * aside, see the `shellsRun` dep): claude takes the work up again when they
 * return, and its next stop is the finish, however short that run was. When
 * they end without that, BackgroundMonitor calls finish().
 *
 * Memory only. The daemon broadcasts changes (gateway) and, later, the mobile
 * link and the standby timer listen to the same onChange.
 */

import type { WorkInfo } from '../../shared/api.js';
export type { WorkState, WorkInfo } from '../../shared/api.js';

import type { CliSignal } from './signalHub.js';

export interface WorkStateDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** claude reported `shells` background shells at its stop: does one of them
   *  still do work (not a server, which never ends by itself)? */
  shellsRun: (sid: string, shells: number) => boolean;
}

export const SETTLE_MS = 2000;
export const MIN_RUN_MS = 3000;
/** How far before the stop a prompt/background line still belongs to it. */
export const CUE_BEFORE_MS = 2000;
/** A prompt drawn this long after the stop still turns done into input. */
export const LATE_INPUT_MS = 10_000;
/** A claude `Stop` that comes this long after the stop was settled as an
 *  interruption still makes it done (the hook is async and starts a process). */
export const LATE_STOP_MS = 10_000;
/** Longest unterminated title sequence kept across output chunks. */
const CARRY_MAX = 1024;
/** Raw output kept to find a cue split across two chunks… */
const CUE_TAIL = 160;
/** …when the next chunk follows this soon (a split frame arrives at once). */
const CUE_TAIL_MS = 500;

// Title sequences only, body without ESC/BEL (a bounded class — see the
// cursorGuard note on OSC regexes that froze the app).
// eslint-disable-next-line no-control-regex
const TITLE = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const OSC_ANY = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const OTHER_ESC = /\x1b[ -/]*[0-~]/g;

/** Cheap pre-check before the text is cleaned: single words of the cues
 *  below (the CLI may draw the spaces between words as cursor moves). */
const CUE_WORDS = /proceed|edit|create|navigate|following|shell|agent/;
/** The CLI is waiting for the user (permission prompt, question, plan). */
const INPUT_CUES = [
  /Do you want to proceed\?/,
  /Do you want to make this edit/,
  /Do you want to create /,
  /Would you like to proceed\?/,
  /Enter to select · ↑\/↓ to navigate/,
  /Would you like to run the following command\?/,
  /Would you like to make the following edits\?/,
];
/** claude: "· 1 shell still running" at the end of a turn, "· 2 shells ·" in its footer. */
const BACKGROUND_CUE = /(\d+) shells? (?:still running|·)/;
/** claude, at the end of a turn whose background agents still run (seen at
 *  49 of 1,192 stops in the session logs, 2026-12-08). */
const AGENTS_CUE = /(\d+) background agents? to finish/;

/** cmd.exe's own title, as ConPTY reports it (measured 2026-12-07):
 *  `C:\Windows\System32\cmd.exe`, `… cmd.exe - <command line>` while a command
 *  runs, `Administrator: C:\…\cmd.exe`. Anchored, so a CLI title that merely
 *  mentions cmd.exe (claude's title is the conversation topic) is not it. */
// eslint-disable-next-line no-control-regex
const SHELL_TITLE = /^(?:[^:\\]{1,40}:\s)?[a-z]:\\[^\x07]*\\cmd\.exe(?:$|\s-\s)/i;

/** What the titles so far say about the CLI itself (tab schedules): has it
 *  shown its own title yet, is the latest title cmd's (the CLI may have
 *  exited back to the prompt), is it resting (claude ✳, codex's plain title). */
export interface TitleState {
  cliSeen: boolean;
  shellTitle: boolean;
  resting: boolean;
}

/** True when a title says the CLI is working: claude ◐◑ (◒◓ too), codex braille. */
export function isSpinnerTitle(title: string): boolean {
  const cp = title.codePointAt(0);
  if (cp === undefined) return false;
  return (cp >= 0x25d0 && cp <= 0x25d3) || (cp >= 0x2800 && cp <= 0x28ff);
}

/** Printed text of a chunk: escapes become spaces, runs of space collapse. */
export function cleanText(data: string): string {
  return data.replace(OSC_ANY, ' ').replace(CSI, ' ').replace(OTHER_ESC, ' ').replace(/\s+/g, ' ');
}

export type WorkTool = 'claude' | 'codex' | 'agy';

interface Track {
  info: WorkInfo;
  tool: WorkTool | undefined;
  title: TitleState;
  /** Unterminated title sequence at the end of the last chunk. */
  carry: string;
  /** The last title had a spinner. */
  spinning: boolean;
  /** Start of the current run (kept across a stop that resumes in time). */
  runStart: number | null;
  /** When the spinner stopped, while that stop is being settled. */
  stopAt: number | null;
  timer: unknown;
  inputCueAt: number;
  backgroundAt: number;
  backgroundCount: number;
  agentsAt: number;
  agentsCount: number;
  /** End of the last chunk scanned for cues, and when it came. */
  cueTail: string;
  cueTailAt: number;
  /** The CLI has signalled (and not exited since): see the header. */
  signalled: boolean;
  /** claude: when the last `PermissionRequest` / `Stop` came. codex: `notify`. */
  permissionAt: number;
  stopSigAt: number;
  notifyAt: number;
  /** When the user last pressed Esc or Ctrl+C in the tab (noteInterrupt). */
  interruptAt: number;
  /** agy: commands running (`task_count`, absent = none). */
  agyTasks: number;
  /** An unfinished stop was reported and its finish not yet: the next stop
   *  is news even when its run was short. Kept through an Esc: the shell it
   *  waits for still runs then. */
  owed: boolean;
}

export class WorkStateTracker {
  private readonly tracks = new Map<string, Track>();
  private readonly listeners = new Set<(sid: string, info: WorkInfo | null) => void>();

  private readonly deps: WorkStateDeps;

  /** Missing deps fall back to the wall clock and real (unref'd) timers. */
  constructor(deps: Partial<WorkStateDeps> = {}) {
    this.deps = { ...realDeps, ...deps };
  }

  /** Start watching `sid` (claude/codex tabs only; callers filter; agy tabs
   *  once they signal). Emits 'idle' so listeners know the tab is watched
   *  before it first works. */
  track(sid: string, tool?: WorkTool): void {
    if (this.tracks.has(sid)) return;
    const info: WorkInfo = { state: 'idle', since: this.deps.now() };
    this.tracks.set(sid, {
      info, tool, title: { cliSeen: false, shellTitle: false, resting: false },
      carry: '', spinning: false, runStart: null, stopAt: null, timer: null,
      inputCueAt: -Infinity, backgroundAt: -Infinity, backgroundCount: 0, agentsAt: -Infinity, agentsCount: 0,
      cueTail: '', cueTailAt: -Infinity,
      signalled: false, permissionAt: -Infinity, stopSigAt: -Infinity, notifyAt: -Infinity, interruptAt: -Infinity, agyTasks: 0,
      owed: false,
    });
    this.emit(sid, { ...info });
  }

  isTracked(sid: string): boolean {
    return this.tracks.has(sid);
  }

  /** The tab's CLI has signalled (and has not exited since). */
  /** The user pressed Esc or Ctrl+C in the tab. A run of a signalling CLI
   *  that then stops without its own end signal was interrupted (idle, no
   *  완료 알림); one that stops without it and without such a key ended some
   *  other way (an API error…) and still counts as done. */
  noteInterrupt(sid: string): void {
    const t = this.tracks.get(sid);
    if (t) t.interruptAt = this.deps.now();
  }

  isSignalled(sid: string): boolean {
    return this.tracks.get(sid)?.signalled === true;
  }

  /** The CLI in the tab exited: what it told is over; a CLI started by hand
   *  in the same tab has no signals, so the tab is judged by its screen again. */
  clearSignalled(sid: string): void {
    const t = this.tracks.get(sid);
    if (t) { t.signalled = false; t.agyTasks = 0; }
  }

  /** agy: the commands it said it has running (0 when none or not signalled). */
  agyTaskCount(sid: string): number {
    const t = this.tracks.get(sid);
    return t?.tool === 'agy' ? t.agyTasks : 0;
  }

  /** What an unfinished stop waited for is over (`left`: servers still run):
   *  it is the finish now. Nothing when the tab has moved on since. */
  finish(sid: string, since: number, left: boolean): void {
    const t = this.tracks.get(sid);
    if (!t || t.spinning || t.info.state !== 'done' || t.info.since !== since || !t.info.unfinished) return;
    const { unfinished: _u, background, agents: _a, ...rest } = t.info;
    t.owed = false;
    this.set(sid, t, { ...rest, ...(left && background ? { background } : {}) });
  }

  /** A stop that ended a reply: marked unfinished while its shells or agents
   *  run. codex isn't: it doesn't say so at its stop. */
  private setDone(sid: string, t: Track, info: WorkInfo): void {
    const runs = t.tool === 'claude' && ((info.agents ?? 0) > 0 || this.shellsRun(sid, info.background ?? 0));
    t.owed = runs;
    this.set(sid, t, runs ? { ...info, unfinished: true } : info);
  }

  /** Reading processes may fail; the stop must be told all the same. */
  private shellsRun(sid: string, shells: number): boolean {
    if (shells === 0) return false;
    try { return this.deps.shellsRun(sid, shells); } catch (err) {
      console.error(`[WorkState] sid=${sid} background shells unread:`, err);
      return false;
    }
  }

  /** Feed one output chunk. */
  note(sid: string, data: string): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    const now = this.deps.now();
    // Cues only matter around a stop: while working (the line just before it),
    // while settling, and shortly after done.
    const lateDone = t.info.state === 'done' && now - t.info.since <= LATE_INPUT_MS;
    // A claude tab that signals says what it asks and runs itself: screen
    // text would only add false hits (a quoted prompt in the output).
    if ((t.spinning || t.stopAt !== null || lateDone) && t.tool !== 'agy' && !(t.signalled && t.tool === 'claude')) {
      this.scanCues(sid, t, data, now);
    }
    if (t.carry === '' && !data.includes('\x1b')) return;
    const text = t.carry + data;
    t.carry = '';
    if (!text.includes('\x1b]')) {
      if (text.endsWith('\x1b')) t.carry = '\x1b';
      return;
    }
    let lastEnd = 0;
    TITLE.lastIndex = 0;
    for (let m = TITLE.exec(text); m !== null; m = TITLE.exec(text)) {
      lastEnd = m.index + m[0].length;
      this.onTitle(sid, t, m[1] ?? '', now);
    }
    // Keep an unterminated sequence for the next chunk…
    const open = text.lastIndexOf('\x1b]');
    if (open >= lastEnd) {
      const rest = text.slice(open);
      if (!/[\x07]|\x1b\\/.test(rest)) {
        if (rest.length <= CARRY_MAX) t.carry = rest;
        return;
      }
    }
    // …or a lone ESC at the very end (also after a finished non-title OSC).
    if (text.endsWith('\x1b')) t.carry = '\x1b';
  }

  get(sid: string): WorkInfo | null {
    const t = this.tracks.get(sid);
    return t ? { ...t.info } : null;
  }

  titleState(sid: string): TitleState | null {
    const t = this.tracks.get(sid);
    return t ? { ...t.title } : null;
  }

  snapshot(): Array<{ id: string } & WorkInfo> {
    return [...this.tracks].map(([id, t]) => ({ id, ...t.info }));
  }

  onChange(cb: (sid: string, info: WorkInfo | null) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** The tab ended (exit, kill, suspend, restart). */
  forget(sid: string): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    if (t.timer !== null) this.deps.clearTimer(t.timer);
    this.tracks.delete(sid);
    this.emit(sid, null);
  }

  clear(): void {
    for (const t of this.tracks.values()) if (t.timer !== null) this.deps.clearTimer(t.timer);
    this.tracks.clear();
  }

  /** The CLI's own marks first (spinner, ✳), then cmd's title: a claude title
   *  like "✳ PowerShell 스크립트 수정" is the CLI resting, not the shell. */
  private noteTitle(t: Track, title: string, spin: boolean): void {
    const s = t.title;
    if (spin) { s.cliSeen = true; s.resting = false; s.shellTitle = false; return; }
    if (title.startsWith('\u2733')) { s.cliSeen = true; s.resting = true; s.shellTitle = false; return; }
    if (SHELL_TITLE.test(title)) { s.shellTitle = true; s.resting = false; return; }
    // codex has no resting mark: any other title of its own means it rests.
    // claude's other titles (start-up, empty) change nothing.
    if (t.tool === 'codex' && title.trim() !== '') { s.cliSeen = true; s.resting = true; s.shellTitle = false; }
  }

  private onTitle(sid: string, t: Track, title: string, now: number): void {
    // agy sets no title of its own: a spinner glyph is not its work (its runs
    // come from its signals); cmd's title only tells that agy has exited.
    if (t.tool === 'agy') {
      if (SHELL_TITLE.test(title)) t.title.shellTitle = true;
      else if (title.trim() !== '') t.title.shellTitle = false;
      return;
    }
    const spin = isSpinnerTitle(title);
    this.noteTitle(t, title, spin);
    this.onSpin(sid, t, spin, now);
  }

  /** The work clock: the CLI is working (`spin`) or not, from its title
   *  spinner, or for agy from its state. */
  private onSpin(sid: string, t: Track, spin: boolean, now: number): void {
    if (spin) {
      if (t.spinning) return;
      t.spinning = true;
      if (t.stopAt !== null) {
        // Back within the settle window: the same run goes on.
        if (t.timer !== null) this.deps.clearTimer(t.timer);
        t.timer = null;
        t.stopAt = null;
        return;
      }
      t.runStart = now;
      this.set(sid, t, { state: 'working', since: now });
      return;
    }
    if (!t.spinning) return;
    t.spinning = false;
    if (t.runStart === null) return;
    t.stopAt = now;
    t.timer = this.deps.setTimer(() => this.settle(sid), SETTLE_MS);
  }

  private settle(sid: string): void {
    const t = this.tracks.get(sid);
    if (!t || t.stopAt === null || t.runStart === null) return;
    const stopAt = t.stopAt;
    const runStart = t.runStart;
    const runMs = stopAt - runStart;
    t.timer = null;
    t.stopAt = null;
    t.runStart = null;
    // Where the stop's background counts are looked for: a signalled claude's
    // Stop is in this run, however long before the title's stop it came.
    const signalled = t.signalled && t.tool === 'claude';
    const countsFrom = signalled ? runStart : stopAt - CUE_BEFORE_MS;
    if (signalled) {
      // What the stop was, as claude told it: the last thing in this run was
      // a question (input), a `Stop` (done), or nothing: Esc, no hook fires.
      if (t.permissionAt >= runStart && t.permissionAt > t.stopSigAt) {
        // Esc after it: the question was answered, and the work it let go on
        // was then interrupted.
        this.set(sid, t, { state: t.interruptAt > t.permissionAt ? 'idle' : 'input', since: stopAt, runMs });
        return;
      }
      if (t.stopSigAt < runStart && t.interruptAt >= runStart) {
        this.set(sid, t, { state: 'idle', since: stopAt, runMs });
        return;
      }
    } else if (t.inputCueAt >= stopAt - CUE_BEFORE_MS) {
      // A prompt counts however short the run was (a quick permission request).
      this.set(sid, t, { state: 'input', since: stopAt, runMs });
      return;
    } else if (t.signalled && t.tool === 'codex' && t.notifyAt < runStart && t.interruptAt >= runStart) {
      this.set(sid, t, { state: 'idle', since: stopAt, runMs });
      return;
    } else if (t.tool === 'agy' && t.interruptAt >= runStart) {
      // agy goes straight to idle on Esc, as on a finished answer.
      this.set(sid, t, { state: 'idle', since: stopAt, runMs });
      return;
    }
    const agents = this.agentsAtStop(t, countsFrom);
    if (runMs < MIN_RUN_MS && !t.owed) {
      // Not work, but the run is reported: a quick answer still writes the
      // conversation (the conversation tracker follows it). Agents still
      // running are kept (a short turn after one of them returned).
      this.set(sid, t, { state: 'idle', since: stopAt, runMs, ...(agents > 0 ? { agents } : {}) });
      return;
    }
    const info: WorkInfo = { state: 'done', since: stopAt, runMs };
    if (t.backgroundAt >= countsFrom && t.backgroundCount > 0) info.background = t.backgroundCount;
    if (agents > 0) info.agents = agents;
    this.setDone(sid, t, info);
  }

  /** claude's background agents said at this stop (none for codex). Whether
   *  claude has exited since is the background mark's to tell (cliState). */
  private agentsAtStop(t: Track, from: number): number {
    if (t.tool === 'codex') return 0;
    return t.agentsAt >= from ? t.agentsCount : 0;
  }

  /** One signal of the CLI in tab `sid` (SignalHub, filtered to this tab's
   *  CLI). The first one marks the tab: from then on it is judged by what
   *  the CLI says (see the header). */
  signal(sid: string, sig: CliSignal): void {
    const t = this.tracks.get(sid);
    if (!t || t.tool !== sig.cli) return;
    const now = this.deps.now();
    t.signalled = true;
    const data = typeof sig.data === 'object' && sig.data !== null ? sig.data : {};
    if (sig.cli === 'claude') this.claudeSignal(sid, t, sig.ev, data, now);
    else if (sig.cli === 'codex') this.codexSignal(sid, t, sig.ev, now);
    else this.agySignal(sid, t, data, now);
  }

  private codexSignal(sid: string, t: Track, ev: string, now: number): void {
    if (ev !== 'notify') return;
    t.notifyAt = now;
    // Came after a run that was settled as an interruption: it was a turn after all.
    const info = t.info;
    if (!t.spinning && t.stopAt === null && info.state === 'idle' && info.runMs !== undefined
      && info.runMs >= MIN_RUN_MS && now - info.since <= LATE_STOP_MS) {
      this.set(sid, t, { state: 'done', since: info.since, runMs: info.runMs });
    }
  }

  private claudeSignal(sid: string, t: Track, ev: string, data: Record<string, unknown>, now: number): void {
    const settled = !t.spinning && t.stopAt === null && t.info.runMs !== undefined;
    if (ev === 'PermissionRequest') {
      t.permissionAt = now;
      // Asked just after the stop was settled (the hook is async): input.
      if (settled && (t.info.state === 'done' || t.info.state === 'idle') && now - t.info.since <= LATE_INPUT_MS) {
        this.set(sid, t, { state: 'input', since: t.info.since, runMs: t.info.runMs! });
      }
      return;
    }
    if (ev !== 'Stop') return;
    t.stopSigAt = now;
    const bg = backgroundOf(data);
    t.backgroundAt = now;
    t.backgroundCount = bg.shells;
    t.agentsAt = now;
    t.agentsCount = bg.agents;
    // Came after a run that was settled as an Esc: it was a stop after all.
    if (settled && t.info.state === 'idle' && t.info.runMs! >= MIN_RUN_MS && now - t.info.since <= LATE_STOP_MS) {
      const info: WorkInfo = { state: 'done', since: t.info.since, runMs: t.info.runMs! };
      if (bg.shells > 0) info.background = bg.shells;
      if (bg.agents > 0) info.agents = bg.agents;
      this.setDone(sid, t, info);
    }
  }

  /** agy has no title: `agent_state` makes the runs (working → idle), a
   *  confirmation waiting makes the stop a question. */
  private agySignal(sid: string, t: Track, data: Record<string, unknown>, now: number): void {
    t.title.cliSeen = true;
    const state = typeof data['agent_state'] === 'string' ? data['agent_state'] : '';
    const pending = data['tool_confirmation_pending'] === true;
    const tasks = Number(data['task_count']);
    t.agyTasks = Number.isFinite(tasks) && tasks > 0 ? Math.floor(tasks) : 0;
    t.title.resting = state === 'idle' && !pending;
    if (pending) t.inputCueAt = now;
    // Measured (agy 1.5.31): authenticating → idle → working → idle; waiting
    // for the user to approve a command is `tool_use` with the pending flag.
    // A `tool_use` without it is a tool at work, still the run. A state not
    // seen so far changes nothing (it neither starts nor ends a run).
    if (pending || state === 'idle' || state === 'authenticating' || state === 'initializing') {
      this.onSpin(sid, t, false, now);
    } else if (state === 'working' || state === 'tool_use') {
      this.onSpin(sid, t, true, now);
    }
  }

  private scanCues(sid: string, t: Track, data: string, now: number): void {
    // A cue split across two chunks ("…want to pro" + "ceed?") is read whole.
    const joined = now - t.cueTailAt <= CUE_TAIL_MS ? t.cueTail + data : data;
    t.cueTail = data.length > CUE_TAIL ? data.slice(-CUE_TAIL) : data;
    t.cueTailAt = now;
    if (!CUE_WORDS.test(joined)) return;
    const text = cleanText(joined);
    // Where the cues read end: what follows is kept for the next chunk (it
    // may be the start of another cue), the cues themselves are not.
    let readTo = -1;
    const read = (m: RegExpExecArray | null): m is RegExpExecArray => {
      if (m) readTo = Math.max(readTo, m.index + m[0].length);
      return m !== null;
    };
    let prompt = false;
    for (const re of INPUT_CUES) if (read(re.exec(text))) prompt = true;
    if (prompt) {
      t.inputCueAt = now;
      // A prompt drawn just after the stop was settled: done → input.
      if (t.info.state === 'done' && now - t.info.since <= LATE_INPUT_MS) {
        const { background: _b, agents: _a, unfinished: _u, ...rest } = t.info;
        this.set(sid, t, { ...rest, state: 'input' });
      }
    }
    const bg = BACKGROUND_CUE.exec(text);
    if (read(bg)) {
      t.backgroundAt = now;
      t.backgroundCount = Number(bg[1]);
    }
    // claude's line only: a codex tab may print the words in its output.
    const agents = t.tool === 'codex' ? null : AGENTS_CUE.exec(text);
    if (read(agents)) {
      t.agentsAt = now;
      t.agentsCount = Number(agents[1]);
      // Drawn just after the stop was settled: that done gets it (listeners
      // are not told again; see set).
      if (t.info.state === 'done' && now - t.info.since <= LATE_INPUT_MS && t.info.agents !== t.agentsCount) {
        this.set(sid, t, { ...t.info, agents: t.agentsCount });
      }
    }
    if (readTo >= 0) t.cueTail = text.slice(readTo).slice(-CUE_TAIL);
  }

  private set(sid: string, t: Track, info: WorkInfo): void {
    const prev = t.info;
    t.info = info;
    // The agent count alone changing is no news: the client takes every
    // done as a new stop (✓ again, another notification). The background
    // mark reads the count by polling (BackgroundMonitor).
    if (prev.state === info.state && prev.since === info.since && prev.background === info.background
      && prev.unfinished === info.unfinished) return;
    this.emit(sid, { ...info });
  }

  private emit(sid: string, info: WorkInfo | null): void {
    for (const cb of this.listeners) {
      try { cb(sid, info); } catch (err) { console.error('[WorkStateTracker] listener threw:', err); }
    }
  }
}

/** claude's `Stop.background_tasks`: the shells and agents it says still run
 *  (`{type: 'shell', status: 'running', …}`). A Stop without the list says none. */
export function backgroundOf(data: Record<string, unknown>): { shells: number; agents: number } {
  const out = { shells: 0, agents: 0 };
  const list = data['background_tasks'];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const task = item as Record<string, unknown>;
    if (task['status'] !== undefined && task['status'] !== 'running') continue;
    const type = typeof task['type'] === 'string' ? task['type'].toLowerCase() : '';
    if (type === 'shell') out.shells++;
    else if (type.includes('agent')) out.agents++;
  }
  return out;
}

const realDeps: WorkStateDeps = {
  shellsRun: () => false,
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
