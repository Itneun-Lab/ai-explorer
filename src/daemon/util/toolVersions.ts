// src/daemon/util/toolVersions.ts
/**
 * Detect installed + latest-available versions for the AI CLIs so Settings
 * can offer one-click updates. Mirrors toolAvailability.ts: deps seam for
 * tests, module-level cache, invalidate().
 *
 * `latest` comes from the npm registry. agy has no npm distribution, so its
 * latest is always null and the UI shows "확인 불가".
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { VERSIONED_TOOLS, type ToolManager, type ToolVersionInfo, type VersionedTool } from '../../shared/api.js';
import { whenOutputDone } from './childOutput.js';
import { findOnPath, realIsFile } from './cliPath.js';
import { withFreshPath } from './freshPath.js';
import { killProcessTree } from './killTree.js';
import { helperCwd, system32 } from './systemRoot.js';

export { VERSIONED_TOOLS };
export type { ToolVersionInfo, VersionedTool };

export const NPM_PACKAGES: Partial<Record<VersionedTool, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  opencode: 'opencode-ai',
};

export const CACHE_TTL_MS = 30 * 60 * 1000;

export interface ToolVersionsDeps {
  execVersion: (tool: string) => Promise<string | null>;
  fetchLatestVersion: (pkg: string) => Promise<string | null>;
  /** First executable PATH resolves `tool` to, as cmd.exe would pick it. */
  resolveExecutable: (tool: string) => Promise<string | null>;
  /** Whether `pkg` is installed as the npm global package that owns `exe`. */
  isNpmShim: (exe: string, pkg: string) => boolean;
  now: () => number;
}

let cache: { at: number; value: ToolVersionInfo[] } | null = null;
/** The newest result, kept through invalidate() (see versionsWithoutProbing). */
let last: ToolVersionInfo[] | null = null;
/** The probe a detectVersions() call would share, if one is running. */
let inflight: Promise<ToolVersionInfo[]> | null = null;
/** Every probe still running, invalidated ones included (probesSettled). */
const running = new Set<Promise<unknown>>();
/** CLIs this install doesn't have (config retiredTools): never run or looked
 *  up, so the startup update never touches them either. */
let leftOut: ReadonlySet<string> = new Set();

/** Set once at start, from the config. */
export function leaveOutVersions(tools: readonly string[]): void {
  leftOut = new Set(tools);
  cache = null; last = null; inflight = null;
}

const SEMVER_RE = /\d+\.\d+\.\d+(?:[-+][\w.]+)?/;

const realExecVersion = (tool: string): Promise<string | null> => new Promise((resolve) => {
  const isWin = process.platform === 'win32';
  // npm CLI shims are .cmd files on Windows; spawn them through cmd.exe.
  const cmd = isWin ? system32('cmd.exe') : '/bin/sh';
  const args = isWin ? ['/c', `${tool} --version`] : ['-c', `${tool} --version`];
  // withFreshPath: a CLI installed after daemon start must be probeable
  // without an app restart — same env treatment as toolAvailability.
  const child = spawn(cmd, args, { windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd() });
  let out = '';
  let settled = false;
  const finish = (value: string | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  // The whole tree, and done only once it is gone: under cmd.exe the CLI is
  // a grandchild that child.kill() would leave running (probesSettled).
  const timer = setTimeout(() => { void killProcessTree(child).then(() => finish(null)); }, 10_000);
  child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
  child.on('exit', (code) => finish(code === 0 ? out : (out || null)));
  child.on('error', () => finish(null));
});

const realFetchLatest = async (pkg: string): Promise<string | null> => {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = await res.json() as { version?: unknown };
    return typeof body.version === 'string' ? body.version : null;
  } catch {
    return null;
  }
};

/** Extensions cmd.exe runs by name. `where` also lists npm's extensionless
 *  POSIX shim (`claude` next to `claude.cmd`); cmd never runs that one. */
const RUNNABLE = /\.(exe|cmd|bat|com)$/i;

/** The first runnable match `where` (or `command -v`) lists. where.exe
 *  prints it in the console code page (cp949 on Korean Windows), though. */
const whereFirst = (tool: string): Promise<string | null> => new Promise((resolve) => {
  const isWin = process.platform === 'win32';
  const opts: SpawnOptions = { windowsHide: true, env: withFreshPath(process.env), stdio: ['ignore', 'pipe', 'ignore'] };
  const child = isWin
    ? spawn(system32('where.exe'), [tool], { ...opts, cwd: helperCwd() })
    : spawn('/bin/sh', ['-c', `command -v ${tool}`], opts);
  let out = '';
  let settled = false;
  const finish = (value: string | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null); }, 10_000);
  child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
  whenOutputDone(child, (code) => {
    if (code !== 0) { finish(null); return; }
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    finish((isWin ? lines.find((l) => RUNNABLE.test(l)) : lines[0]) ?? null);
  });
  child.on('error', () => finish(null));
});

/** `env` with PATHEXT cut to the extensions {@link RUNNABLE} takes, in the
 *  user's order, so a walk over PATH picks what where.exe's first runnable
 *  line would (not a `claude.js` or `.ps1` PATHEXT may also list). */
function runnableOnly(env: Record<string, string>): Record<string, string> {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATHEXT') ?? 'PATHEXT';
  const exts = (env[key] ?? '').split(';').filter((e) => RUNNABLE.test(`x${e}`) && /^\.[A-Za-z]+$/.test(e));
  return { ...env, [key]: exts.length > 0 ? exts.join(';') : '.COM;.EXE;.BAT;.CMD' };
}

/** Read as UTF-8, where.exe's answer for a folder with Korean in it (npm's,
 *  under a Korean user name) came back garbled and named no file, so an npm
 *  install read as one the app may not update. Such an answer (one with a
 *  character that didn't decode, or nothing there) is looked up again by
 *  walking PATH in Node, as a tab start does (cliPath.ts), which keeps the
 *  name intact. One that names a file, an app execution alias (stat can't
 *  open one) or a file that can't be looked at is used as before, and so is
 *  the old answer when the walk finds nothing (never worse than before). */
const realResolveExecutable = async (tool: string): Promise<string | null> => {
  const listed = await whereFirst(tool);
  if (!listed || process.platform !== 'win32') return listed;
  if (!listed.includes('�') && await realIsFile(listed).catch(() => null) !== false) return listed;
  const found = await findOnPath(tool, runnableOnly(withFreshPath(process.env))).catch(() => null);
  return found ?? listed;
};

/** npm puts a global package's shims in its prefix folder on Windows
 *  (`<prefix>\claude.cmd` beside `<prefix>\node_modules\<pkg>`) and in
 *  `<prefix>/bin` elsewhere (`<prefix>/lib/node_modules/<pkg>`). Checking the
 *  package folder next to the shim needs no npm call and follows a custom
 *  prefix. */
const realIsNpmShim = (exe: string, pkg: string): boolean => {
  const dir = dirname(exe);
  return existsSync(join(dir, 'node_modules', ...pkg.split('/')))
    || existsSync(join(dir, '..', 'lib', 'node_modules', ...pkg.split('/')));
};

export const realDeps: ToolVersionsDeps = {
  execVersion: realExecVersion,
  fetchLatestVersion: realFetchLatest,
  resolveExecutable: realResolveExecutable,
  isNpmShim: realIsNpmShim,
  now: () => Date.now(),
};

/** Numeric-segment semver compare on the release triple. Prerelease tags are
 *  ignored — npm `latest` is always a release, and "2.2.0-beta vs 2.2.0"
 *  precision isn't needed for an update hint. */
function isNewer(latest: string, current: string): boolean {
  const l = latest.split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10));
  const c = current.split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const a = l[i] ?? 0;
    const b = c[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

/** `version` is `min` or newer (release triple, as isNewer). */
export function versionAtLeast(version: string, min: string): boolean {
  return !isNewer(min, version);
}

function extractSemver(text: string | null): string | null {
  if (!text) return null;
  return text.match(SEMVER_RE)?.[0] ?? null;
}

export function detectVersions(deps: ToolVersionsDeps = realDeps): Promise<ToolVersionInfo[]> {
  if (cache && deps.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache.value);
  // Callers at the same time share one probe instead of each starting every
  // CLI again.
  if (inflight) return inflight;
  const p: Promise<ToolVersionInfo[]> = probe(deps).then((value) => {
    // invalidate() meanwhile: the result may predate what it was called for
    // (an install, a PATH change), so it doesn't become the cached answer.
    if (inflight === p) cache = { at: deps.now(), value };
    last = value;
    return value;
  });
  inflight = p;
  running.add(p);
  const done = (): void => { running.delete(p); if (inflight === p) inflight = null; };
  p.then(done, done);
  return p;
}

async function probe(deps: ToolVersionsDeps): Promise<ToolVersionInfo[]> {
  return Promise.all(VERSIONED_TOOLS.map(async (tool): Promise<ToolVersionInfo> => {
    if (leftOut.has(tool)) return { tool, current: null, latest: null, updateAvailable: false, managed: null, path: null };
    const pkg = NPM_PACKAGES[tool];
    // All three probes in parallel: the startup auto-update gives the whole
    // detect a few seconds, and a slow sequential probe would make it skip.
    const [rawVersion, latest, path] = await Promise.all([
      deps.execVersion(tool).catch(() => null),
      pkg ? deps.fetchLatestVersion(pkg).catch(() => null) : Promise.resolve(null),
      deps.resolveExecutable(tool).catch(() => null),
    ]);
    const current = extractSemver(rawVersion);
    const updateAvailable = !!(current && latest && isNewer(latest, current));
    let managed: ToolManager = null;
    if (current && path) {
      let npm = false;
      try { npm = !!pkg && deps.isNpmShim(path, pkg); } catch { /* unreadable → not npm */ }
      managed = npm ? 'npm' : 'other';
    }
    return { tool, current, latest, updateAvailable, managed, path: current ? path : null };
  }));
}

/** The version the last probe found for `tool`, null if none has run or it
 *  wasn't installed then. Never starts a probe. */
export function lastKnownVersion(tool: VersionedTool): string | null {
  return last?.find((v) => v.tool === tool)?.current ?? null;
}

/** One CLI's `--version` alone, without the registry. Counted in
 *  probesSettled() like a full probe, so an install waits for it too. */
export function probeOneVersion(tool: VersionedTool, deps: ToolVersionsDeps = realDeps): Promise<string | null> {
  const p = deps.execVersion(tool).catch(() => null).then(extractSemver);
  running.add(p);
  const done = (): void => { running.delete(p); };
  p.then(done, done);
  return p;
}

/** The next detectVersions() reads afresh (a running probe isn't shared). */
export function invalidate(): void { cache = null; inflight = null; }

/** While a CLI is being installed nothing may start it, `--version` included
 *  (util/toolUpdateLock.ts): the probe already running if there is one (the
 *  update's own), else the last result, however old. Never a new probe. */
export function versionsWithoutProbing(): Promise<ToolVersionInfo[]> {
  return inflight ?? Promise.resolve(last ?? []);
}

/** Resolves once every probe started so far has ended, invalidated ones
 *  too: an install waits for this so no `--version` runs into it. */
export async function probesSettled(): Promise<void> {
  await Promise.allSettled([...running]);
}

export function _resetForTests(): void { cache = null; last = null; inflight = null; running.clear(); leftOut = new Set(); }
