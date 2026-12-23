import type { SpawnArgs } from '../types/session.js';
import { withFreshPath } from '../util/freshPath.js';
import type { ProcessJob } from './processJob.js';

export interface FakePty {
  pid: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (result: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  /** Free what the PTY library keeps per terminal after it ended (node-pty's
   *  conout worker thread). Called once the tab is killed or exits. */
  release?(): void;
}

export type PtyFactory = (
  shell: string,
  args: string[],
  options: {
    cwd: string; cols: number; rows: number; env: Record<string, string>; name: string;
    bundledConpty?: boolean;
    /** Pass `args` joined by spaces as the command line, as written. */
    rawCommandLine?: boolean;
  },
) => FakePty;

export interface PtyManagerHooks {
  onData: (id: string, data: string) => void;
  onExit: (id: string, exitCode: number) => void;
}

/** The tab-schedule skill's per-tab variables and the CLI signals' pipe and
 *  chain (SessionManager.startPty). */
const TAB_ENV_KEYS = new Set(['AIE_TAB_ID', 'AIE_TAB_NONCE', 'AIE_REQUEST_DIR', 'AIE_SIGNAL_PIPE', 'AIE_SIGNAL_CHAIN', 'AIE_SIGNAL_CMD']);

const BATCH_MS = 8;
/**
 * Cap per-flush size at ~64KB. Without this cap, a single 5MB-in-8ms burst
 * (e.g. an AI CLI dumping a large diff or context payload) becomes one
 * monstrous output event: a single 5MB NDJSON line, a single 5MB WS frame,
 * and a single 5MB synchronous `term.write` call. xterm.js's parser is
 * robust to partial sequences across chunks, but enormous single writes
 * have historically destabilized the parser state — symptoms are
 * box-drawing chars and CJK glyphs rendering as mosaics or stray control
 * codes leaking through as visible characters.
 *
 * 64_000 matches the Electron build's MAX_BATCH_CHARS. xterm.js buffers
 * partial CSI sequences between writes, so chunk boundaries are safe.
 */
const MAX_BATCH_CHARS = 64_000;
const FOCUS_IN_OUT = /\x1b\[[IO]/g;

/**
 * Compute how many chars from `value` we can safely take into a chunk of at
 * most `maxLength` chars, without splitting a UTF-16 surrogate pair. JS
 * strings store non-BMP code points as two code units (e.g. emoji); cutting
 * between them yields two lone surrogates that render as � on xterm.
 */
function safeChunkLength(value: string, maxLength: number): number {
  if (value.length <= maxLength) return value.length;
  if (maxLength <= 0) return 0;
  const last = value.charCodeAt(maxLength - 1);
  // High surrogate at the boundary — back off so the low surrogate stays with it.
  if (last >= 0xd800 && last <= 0xdbff) {
    // maxLength === 1 means we can't even take one code point safely; signal
    // "no progress" so the caller flushes the current buffer and tries again
    // with a fresh full-size buffer.
    return maxLength === 1 ? 0 : maxLength - 1;
  }
  return maxLength;
}

interface Entry {
  pty: FakePty;
  buffer: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** Everything this tab's shell started (see processJob.ts). */
  job: ProcessJob | null;
}

/** Makes the per-tab job; returns null where unsupported. */
export type ProcessJobFactory = () => ProcessJob | null;

export class PtyManager {
  private idCounter = 0;
  private entries = new Map<string, Entry>();

  constructor(
    private readonly factory: PtyFactory,
    private readonly hooks: PtyManagerHooks,
    private readonly makeJob: ProcessJobFactory = () => null,
  ) {}

  spawn(args: SpawnArgs): string {
    const id = `pty-${this.idCounter++}`;
    // Inherit parent env so PATH (and anything else the user has set in their
    // shell, like API keys) is available inside the PTY. Without this the child
    // cmd.exe runs with an empty env and even built-in commands like chcp
    // can't be resolved.
    //
    // withFreshPath merges the registry PATH (periodically re-read, see
    // freshPath.ts) ahead of this daemon's own stale process.env snapshot
    // — otherwise a CLI installed after the app started (e.g. via winget)
    // spawns as "'codex' is not recognized" until the whole app is restarted.
    const env = withFreshPath(process.env);
    // A daemon started from inside an AI Explorer tab (a dev build run from a
    // tab) inherits that tab's skill variables. Never pass them on: only the
    // tab they were made for may carry them (SessionManager sets each tab's).
    for (const k of Object.keys(env)) if (TAB_ENV_KEYS.has(k.toUpperCase())) delete env[k];
    Object.assign(env, args.env ?? {}, {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    });
    const pty = this.factory(args.shell, args.args, {
      cwd: args.cwd,
      cols: args.cols,
      rows: args.rows,
      env,
      name: 'xterm-256color',
      ...(args.bundledConpty ? { bundledConpty: true } : {}),
      ...(args.rawCommandLine ? { rawCommandLine: true } : {}),
    });
    // Join the job right away, before the shell gets to launch the CLI —
    // children inherit job membership only from the moment of assignment.
    let job = this.makeJob();
    if (job && !job.assign(pty.pid)) { job.close(); job = null; }
    const entry: Entry = { pty, buffer: '', timer: null, job };
    this.entries.set(id, entry);
    pty.onData((data) => this.enqueue(id, entry, data));
    pty.onExit(({ exitCode }) => {
      this.flush(id, entry);
      this.entries.delete(id);
      // The tab's shell ended on its own (`exit` typed, console closed):
      // what it started ends with it, as on closing the tab — a dev server a
      // CLI launched is part of that CLI's work. Something meant to outlive
      // the tab is started outside it. After kill() the job is already
      // closed, so this finds no members.
      if (entry.job) {
        try {
          const n = entry.job.killConsoleMembers();
          if (n > 0) console.error(`[ai-explorer] ${id}: shell exited; ended ${n} leftover process(es)`);
        } catch { /* best effort */ }
      }
      entry.job?.close();
      try { pty.release?.(); } catch { /* best effort */ }
      this.hooks.onExit(id, exitCode);
    });
    return id;
  }

  write(id: string, data: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const filtered = data.replace(FOCUS_IN_OUT, '');
    if (filtered) entry.pty.write(filtered);
  }

  resize(id: string, cols: number, rows: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    try { entry.pty.resize(cols, rows); } catch { /* dead PTY */ }
  }

  kill(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    try { entry.pty.kill(); } catch { /* already dead */ }
    try { entry.pty.release?.(); } catch { /* best effort */ }
    if (entry.job) {
      try {
        const n = entry.job.killConsoleMembers();
        if (n > 0) console.error(`[ai-explorer] ${id}: ended ${n} leftover process(es)`);
      } catch { /* best effort */ }
      entry.job.close();
    }
    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  killAll(): void {
    for (const id of [...this.entries.keys()]) this.kill(id);
  }

  /** The tab's shell process (the PTY's root), or null. */
  shellPid(id: string): number | null {
    return this.entries.get(id)?.pty.pid ?? null;
  }

  /** Live processes this tab started: its job's members, or just the shell
   *  (`tracked` false) when the job is missing or unreadable. */
  processIds(id: string): { pids: number[]; tracked: boolean } | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.job) {
      try {
        const pids = entry.job.memberPids();
        if (pids.length > 0) return { pids, tracked: true };
      } catch { /* fall back to the shell alone */ }
    }
    return { pids: [entry.pty.pid], tracked: false };
  }

  private enqueue(id: string, entry: Entry, data: string): void {
    let remaining = data;
    while (remaining.length > 0) {
      const space = MAX_BATCH_CHARS - entry.buffer.length;
      if (space <= 0) {
        // Buffer is already full — flush it out and loop to drop the rest
        // into a fresh buffer.
        this.flush(id, entry);
        continue;
      }
      const takeLength = safeChunkLength(remaining, space);
      if (takeLength === 0) {
        // Boundary hits a lone high surrogate and we only have 1 slot left.
        // Flush so the next iteration starts with a fresh 64K buffer that
        // can hold the full surrogate pair.
        this.flush(id, entry);
        continue;
      }
      entry.buffer += remaining.slice(0, takeLength);
      remaining = remaining.slice(takeLength);
      if (entry.buffer.length >= MAX_BATCH_CHARS) {
        // Hit the cap — flush immediately so downstream sees the chunk and
        // doesn't have to wait the full BATCH_MS just because more bytes
        // arrived in the same tick.
        this.flush(id, entry);
      }
    }

    if (entry.buffer.length > 0 && entry.timer === null) {
      entry.timer = setTimeout(() => this.flush(id, entry), BATCH_MS);
    }
  }

  private flush(id: string, entry: Entry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.buffer.length === 0) return;
    const data = entry.buffer;
    entry.buffer = '';
    this.hooks.onData(id, data);
  }
}
