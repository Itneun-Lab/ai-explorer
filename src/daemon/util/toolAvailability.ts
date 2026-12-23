/**
 * Detect whether the four AI CLIs (claude, codex, agy, opencode) are
 * actually installed and on PATH so the UI can show a sensible "(설치 필요)"
 * indicator instead of spawning a doomed PTY and showing a cmd error.
 *
 * Detection uses `where.exe <name>` on Windows (returns 0 if found, 1
 * otherwise). Results are cached for {@link CACHE_TTL_MS} so the
 * happy-path UI flow doesn't pay the ~30ms spawn cost on every tab
 * creation. Cache can be invalidated with {@link invalidate}.
 *
 * The `where` executable is shipped with Windows, so no extra dependency
 * is required. On non-Windows hosts the function falls back to `command
 * -v` via /bin/sh — best effort.
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { withFreshPath } from './freshPath.js';
import { helperCwd, system32 } from './systemRoot.js';

export const SUPPORTED_AVAILABILITY_TOOLS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type AvailabilityTool = (typeof SUPPORTED_AVAILABILITY_TOOLS)[number];

export type ToolAvailability = Record<AvailabilityTool, boolean>;

/** 5 minutes — long enough to avoid hot-path spawn costs, short enough that
 *  a user who runs `winget install` and presses "Refresh" gets a fresh read. */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** Dependency seam — production uses the global child_process, tests mock. */
export interface ToolAvailabilityDeps {
  /** Returns true if `name` resolves to an executable on the host's PATH. */
  exists: (name: string) => Promise<boolean>;
  now: () => number;
}

let cache: { at: number; value: ToolAvailability } | null = null;
/** CLIs this install doesn't have (config retiredTools): answered "not
 *  installed" without a lookup — a stuck where.exe on one would hold up the
 *  rest — so nothing offers them either. */
let leftOut: ReadonlySet<string> = new Set();

/** Set once at start, from the config. */
export function leaveOutAvailability(tools: readonly string[]): void {
  leftOut = new Set(tools);
  cache = null;
}

/** where.exe walks every PATH entry; one on a dead network share can make it
 *  wait for minutes. Past this the probe is ended. */
export const PROBE_TIMEOUT_MS = 10_000;

/** Run a lookup command and answer from its exit code (0 = found). A lookup
 *  that does not finish in time is ended and answers "available": it hung on
 *  the PATH, not on the CLI, and saying "not installed" would refuse a tab
 *  that may well start (cmd.exe stops at the first match). */
export function probeExists(
  cmd: string, args: string[], opts: SpawnOptions, timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawn(cmd, args, opts);
    const timer = setTimeout(() => {
      console.error(`[ai-explorer] ${cmd} ${args.join(' ')} did not finish in ${timeoutMs} ms; not blocking on it`);
      try { child.kill(); } catch { /* already gone */ }
      done(true);
    }, timeoutMs);
    child.on('exit', (code) => done(code === 0));
    child.on('error', () => done(false));
  });
}

/** Default `exists` implementation using `where.exe` (Windows) or
 *  `command -v` (POSIX). Resolves to true iff exit code is 0. */
const realExists = (name: string): Promise<boolean> => {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? system32('where.exe') : '/bin/sh';
  const args = isWin ? [name] : ['-c', `command -v ${name}`];
  // Use the periodically-refreshed PATH (see freshPath.ts), not the stale
  // process.env snapshot from this daemon's own launch — otherwise a CLI
  // installed after startup (e.g. via winget) never shows as available
  // until the whole app is restarted. where.exe also looks in its current
  // folder, so that is never the app's (possibly a downloaded project).
  return probeExists(cmd, args, { stdio: 'ignore', windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd() });
};

export const realDeps: ToolAvailabilityDeps = {
  exists: realExists,
  now: () => Date.now(),
};

/** Detect availability of all four supported tools in parallel.
 *  Returns the cached value if it's younger than {@link CACHE_TTL_MS}. */
export async function detect(deps: ToolAvailabilityDeps = realDeps): Promise<ToolAvailability> {
  if (cache && deps.now() - cache.at < CACHE_TTL_MS) {
    return cache.value;
  }
  const entries = await Promise.all(
    SUPPORTED_AVAILABILITY_TOOLS.map(async (t): Promise<[AvailabilityTool, boolean]> => {
      if (leftOut.has(t)) return [t, false];
      const ok = await deps.exists(t).catch(() => false);
      return [t, ok];
    }),
  );
  const value = Object.fromEntries(entries) as ToolAvailability;
  cache = { at: deps.now(), value };
  return value;
}

/** Force the next {@link detect} call to re-probe the OS. The HTTP route
 *  exposes this as `?refresh=true` and the client invalidates after a
 *  spawn-time 409 (tool was un-/re-installed since last cache). */
export function invalidate(): void {
  cache = null;
}

/** Test-only: drop module-level cache between cases. */
export function _resetForTests(): void {
  cache = null;
  leftOut = new Set();
}
