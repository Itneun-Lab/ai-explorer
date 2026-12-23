/**
 * Where a tab's CLI lives, so cmd.exe can start it by full path.
 *
 * cmd.exe looks for a bare command name in its current folder before PATH.
 * A tab's current folder is the user's project, which may be a downloaded
 * repository: a `claude.cmd` or `chcp.bat` in it would run in place of the
 * real one. The lookup here walks PATH as cmd.exe does, minus the current
 * folder and minus PATH entries that are not absolute (also resolved against
 * the current folder).
 *
 * PTY start is synchronous and runs in the app's main process, where a stat
 * on a dead network share in PATH would freeze the window. So the walk is
 * asynchronous and time-limited, and runs in the routes that start a tab
 * ({@link warmCliPath}); the start itself only reads the result
 * ({@link cachedCliPath}). No result (not found, too slow, an unusual name)
 * means the tab starts the bare name as before.
 */
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathKeyIn, withFreshPath } from './freshPath.js';

/** A command the lookup handles: a plain program name. Anything else (a
 *  path, arguments, quotes) is started as written. */
const BARE_NAME = /^[A-Za-z0-9._-]+$/;
/** A drive-absolute (`C:\`) or UNC (`\\server\share`) folder. `\dir` and
 *  `C:dir` depend on the current folder, like a relative entry. */
const ABSOLUTE_DIR = /^(?:[A-Za-z]:[\\/]|\\\\)/;
/** What cmd.exe still acts on inside double quotes: `%` always expands and
 *  `!` does with delayed expansion turned on. A path holding either is left
 *  to the bare name. */
const CMD_EXPANDS = /[%!"]/;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** Past this the walk gives up and the bare name is used. */
export const LOOKUP_TIMEOUT_MS = 3000;
/** A looked-up path is used for this long: the routes look up right before
 *  each start, so this only has to cover the gap to the start. */
export const CACHE_MS = 60_000;

export interface CliPathDeps {
  /** true: a file. false: nothing runnable there. null: can't tell. */
  isFile: (path: string) => Promise<boolean | null>;
  now: () => number;
}

const missing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Exported for tests. */
export async function realIsFile(p: string): Promise<boolean | null> {
  try { return (await stat(p)).isFile(); } catch (err) {
    if (missing(err)) return false;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') return null;
    // stat can't open an app execution alias (WindowsApps\x.exe) or a file
    // it may not read, but cmd.exe still takes whatever is there (and runs
    // an alias by full path too): something that isn't a folder is the one.
    try { return !(await lstat(p)).isDirectory(); } catch (e) { return missing(e) ? false : null; }
  }
}

const realDeps: CliPathDeps = {
  isFile: realIsFile,
  now: () => Date.now(),
};

function envValue(env: Record<string, string | undefined>, name: string): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return (key !== undefined ? env[key] : undefined) ?? '';
}

/** The files cmd.exe would try for `name`, in its order (current folder and
 *  relative entries left out): each PATH folder in turn, and in each folder
 *  the name as written when it already ends in a runnable extension, then
 *  the name plus each PATHEXT extension. A PATHEXT entry with a space in it
 *  (`.EXE ;.CMD`) is skipped, not trimmed: cmd.exe doesn't use it either. */
export function candidatePaths(name: string, env: Record<string, string | undefined>): string[] {
  const exts = (envValue(env, 'PATHEXT') || DEFAULT_PATHEXT)
    .split(';').filter((e) => /^\.[A-Za-z0-9]+$/.test(e));
  const lower = name.toLowerCase();
  const hasExt = exts.some((e) => lower.endsWith(e.toLowerCase()));
  const out: string[] = [];
  for (const raw of envValue(env, 'PATH').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!ABSOLUTE_DIR.test(dir)) continue;
    if (hasExt) out.push(join(dir, name));
    for (const e of exts) out.push(join(dir, name + e));
  }
  return out;
}

/** The first of {@link candidatePaths} that is a file, or null when none is
 *  or when one before it can't be told apart (cmd.exe might run it).
 *
 *  One check at a time: each stat holds a thread of Node's small shared
 *  file-I/O pool, and one stuck on a dead network share holds it until
 *  Windows gives up. Past `timeoutMs` no further check starts, so a walk
 *  its callers stopped waiting for ends at the stuck one. Not time-limited
 *  itself; see {@link findOnPath}. */
function walkPath(
  name: string, env: Record<string, string | undefined>, deps: CliPathDeps, timeoutMs: number,
): Promise<string | null> {
  const list = candidatePaths(name, env);
  const started = deps.now();
  return (async () => {
    for (const p of list) {
      if (deps.now() - started > timeoutMs) return null;
      const r = await deps.isFile(p).catch(() => null);
      if (r === true) return p;
      if (r === null) return null; // unsure: leave the choice to cmd.exe
    }
    return null;
  })();
}

/** `work`, or null once `timeoutMs` passes. */
async function withinTime<T>(work: Promise<T | null>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** {@link walkPath}, or null when it takes longer than `timeoutMs`. A slow
 *  early folder makes the walk wait for it (and time out) rather than skip
 *  it: cmd.exe would look there first. */
export function findOnPath(
  name: string, env: Record<string, string | undefined>,
  deps: CliPathDeps = realDeps, timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<string | null> {
  return withinTime(walkPath(name, env, deps, timeoutMs), timeoutMs);
}

/** The full path to start `command` by, or null to start it as written. */
export async function locateCli(
  command: string, env: Record<string, string | undefined>,
  deps: CliPathDeps = realDeps, timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<string | null> {
  if (!BARE_NAME.test(command)) return null;
  const found = await findOnPath(command, env, deps, timeoutMs);
  return found && !CMD_EXPANDS.test(found) ? found : null;
}

interface Entry { path: string | null; at: number; pathVar: string }
const cache = new Map<string, Entry>();
/** Walks still running, by name and PATH. A tab start that comes while one
 *  is still stuck on a dead share waits on that walk instead of starting
 *  another, so repeated starts don't pile up stuck checks. */
const inflight = new Map<string, Promise<string | null>>();

/** Whether `command` is one a tab would look up (not the plain shell tab). */
function lookedUp(command: string | null | undefined): command is string {
  return !!command && command.toLowerCase() !== 'shell' && BARE_NAME.test(command);
}

/** Look `command` up now on the PATH a tab gets, for {@link cachedCliPath}.
 *  Never throws. */
export async function warmCliPath(
  command: string | null | undefined, deps: CliPathDeps = realDeps, timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<void> {
  if (!lookedUp(command)) return;
  const name = command.toLowerCase();
  try {
    const env = withFreshPath(process.env);
    const pathVar = env[pathKeyIn(env)] ?? '';
    const key = `${name}\n${pathVar}`;
    let walk = inflight.get(key);
    if (!walk) {
      const started: Promise<string | null> = walkPath(command, env, deps, timeoutMs).finally(() => {
        if (inflight.get(key) === started) inflight.delete(key);
      });
      inflight.set(key, started);
      walk = started;
    }
    const found = await withinTime(walk, timeoutMs);
    cache.set(name, { path: found && !CMD_EXPANDS.test(found) ? found : null, at: deps.now(), pathVar });
  } catch {
    cache.delete(name);
  }
}

/** The path {@link warmCliPath} found for `command`, or null when it found
 *  none, is older than {@link CACHE_MS}, or PATH changed since. */
export function cachedCliPath(command: string, deps: Pick<CliPathDeps, 'now'> = realDeps): string | null {
  if (!lookedUp(command)) return null;
  const e = cache.get(command.toLowerCase());
  if (!e || deps.now() - e.at > CACHE_MS) return null;
  const env = withFreshPath(process.env);
  return (env[pathKeyIn(env)] ?? '') === e.pathVar ? e.path : null;
}

/** Test-only. */
export function _resetForTests(): void {
  cache.clear();
  inflight.clear();
}
