import { spawn } from 'node:child_process';
import { withFreshPath } from './freshPath.js';
import { guardedNpmUpdate, type GuardedResult, type UpdatePhase } from './npmUpdateGuard.js';
import {
  detectVersions, invalidate as invalidateVersions,
  NPM_PACKAGES, type ToolVersionInfo, type VersionedTool,
} from './toolVersions.js';
import { killProcessTree } from './killTree.js';
import { helperCwd, system32 } from './systemRoot.js';

/** How long the startup check (installed versions + npm registry) may hold
 *  up launch. It normally takes ~1 s; offline or on a stalled network the
 *  update is skipped for this launch instead of delaying the window. */
export const STARTUP_CHECK_TIMEOUT_MS = 5_000;
/** A version whose install failed is not retried at startup for this long. */
export const FAILED_RETRY_MS = 24 * 60 * 60 * 1000;

/** Per CLI: the version whose last startup install didn't go through. */
export type HeldUpdates = Record<string, { version: string; at: number }>;

export interface AutoUpdateResult {
  ran: boolean;
  updated: string[];
  failed: string[];
  /** Left alone because the CLI was running (its binary is locked). */
  skipped: string[];
  /** Left alone because this same version failed within FAILED_RETRY_MS. */
  held: string[];
  /** Matched `leaveAlone`: not updated this start, whatever their version
   *  (the one-time notice lists them). */
  leftAlone: string[];
  /** The new held-back record to persist (failures added, successes cleared). */
  heldNext: HeldUpdates;
}

/** Where the startup update is — drives the "updating…" splash. */
export interface CliUpdateProgress {
  tool: string;
  from: string | null;
  to: string | null;
  /** 1-based position among the CLIs being updated this start, and their count. */
  index: number;
  total: number;
  phase: UpdatePhase;
}

export interface AutoUpdateOptions {
  /** Called as each CLI's install starts and moves to its next phase. */
  onInstall?: (u: CliUpdateProgress) => void;
  checkTimeoutMs?: number;
  /** CLIs not to update this start (util/cliUpdateNotice.ts). */
  leaveAlone?: (v: ToolVersionInfo) => boolean;
  /** Check versions only — installs are blocked (AIE_NO_CLI_AUTOUPDATE) and
   *  the check is for the notice alone. */
  checkOnly?: boolean;
  /** Versions that failed recently (persisted by the caller), and the time. */
  heldBack?: HeldUpdates;
  now?: number;
  /** Test seams. */
  detect?: () => Promise<ToolVersionInfo[]>;
  update?: (pkg: string, onPhase: (p: UpdatePhase) => void) => Promise<GuardedResult>;
}

/** `npm install -g <pkg>` with the freshly-read PATH. Resolves ok/detail;
 *  never throws. Shared by the /api/tools/update route and the startup
 *  auto-updater so both install the same way. */
export function runNpmInstallGlobal(pkg: string): Promise<{ ok: boolean; detail?: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? system32('cmd.exe') : '/bin/sh';
    const args = isWin ? ['/c', `npm install -g ${pkg}`] : ['-c', `npm install -g ${pkg}`];
    const child = spawn(cmd, args, { windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd() });
    let err = '';
    let settled = false;
    let timedOut = false;
    const finish = (ok: boolean, detail?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) { resolve({ ok: true }); } else { resolve(detail !== undefined ? { ok: false, detail } : { ok: false }); }
    };
    const timer = setTimeout(() => {
      // The whole tree: npm under cmd.exe would otherwise keep installing.
      // Report only once it is gone, so nothing starts the CLI mid-install.
      timedOut = true;
      void killProcessTree(child).then(() => finish(false, 'timed out after 10 minutes'));
    }, 10 * 60 * 1000);
    child.stderr?.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-500); });
    child.on('exit', (code) => { if (!timedOut) finish(code === 0, err || `npm exited ${code}`); });
    child.on('error', (e) => { if (!timedOut) finish(false, e.message); });
  });
}

/**
 * Update every outdated AI CLI that was installed with npm. Called at every app
 * start, BEFORE any session PTY spawns — that's the only safe window to
 * update a CLI, whose binary is locked while it runs (tabs restore right
 * after). Best-effort: a slow check is abandoned after `checkTimeoutMs`, and
 * any detect/install failure is swallowed so startup is never blocked.
 */
export async function autoUpdateOutdatedClis(opts: AutoUpdateOptions = {}): Promise<AutoUpdateResult> {
  const detect = opts.detect ?? detectVersions;
  const update = opts.update ?? ((pkg: string, onPhase: (p: UpdatePhase) => void) => guardedNpmUpdate(pkg, undefined, onPhase));
  const now = opts.now ?? Date.now();
  const updated: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  const held: string[] = [];
  const leftAlone: string[] = [];
  const heldNext: HeldUpdates = { ...(opts.heldBack ?? {}) };
  const result = (ran: boolean): AutoUpdateResult => ({ ran, updated, failed, skipped, held, leftAlone, heldNext });
  try {
    // Fresh detect (bypass the 30-min cache) so we compare against the current
    // registry, then invalidate again afterward so post-update versions re-read.
    invalidateVersions();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), opts.checkTimeoutMs ?? STARTUP_CHECK_TIMEOUT_MS);
    });
    const versions = await Promise.race([detect(), timedOut]).finally(() => clearTimeout(timer));
    if (versions === null) return result(false);
    const todo: { v: ToolVersionInfo; pkg: string }[] = [];
    for (const v of versions) {
      // First, so its held-back record stays as it is too.
      if (opts.leaveAlone?.(v)) { leftAlone.push(v.tool); continue; }
      const pkg = NPM_PACKAGES[v.tool as VersionedTool];
      // Only the npm copy is ours to update. A CLI from its own installer
      // updates itself; `npm install -g` would add a second copy that may
      // shadow (or be shadowed by) the one the user runs in their terminal.
      if (!pkg || !v.updateAvailable || v.managed !== 'npm') {
        // Forget a held-back version only when it's known to be moot: the
        // CLI is current against a registry answer, or not npm's to update.
        // Offline (no latest) or unreadable says nothing — keep holding, or
        // the first start back online retries a version that just failed.
        const settled = !pkg || v.managed === 'other' || (v.current !== null && v.latest !== null);
        if (settled) delete heldNext[v.tool];
        continue;
      }
      const prev = heldNext[v.tool];
      if (prev && prev.version === v.latest && now - prev.at < FAILED_RETRY_MS) { held.push(v.tool); continue; }
      todo.push({ v, pkg });
    }
    if (opts.checkOnly) return result(true);
    for (const [i, { v, pkg }] of todo.entries()) {
      const show = (phase: UpdatePhase): void => {
        try {
          opts.onInstall?.({ tool: v.tool, from: v.current, to: v.latest, index: i + 1, total: todo.length, phase });
        } catch { /* UI only */ }
      };
      show('install');
      // The guard reports 'install' again once in-use waiting is over; the
      // splash already says so — pass only the later phases through.
      const r = await update(pkg, (p) => { if (p !== 'install') show(p); });
      if (r.ok) { updated.push(v.tool); delete heldNext[v.tool]; continue; }
      // in-use: running elsewhere. unverified / no-npm-root: whether it runs
      // couldn't be checked — not a failed install either way.
      (r.reason === 'in-use' || r.reason === 'unverified' || r.reason === 'no-npm-root' ? skipped : failed).push(v.tool);
      if (v.latest) heldNext[v.tool] = { version: v.latest, at: now };
    }
    invalidateVersions();
  } catch {
    // Detect failed entirely (offline, etc.) — treat as a no-op sweep.
  }
  return result(true);
}

/** True when this process must not `npm install -g` anything: under vitest
 *  or with AIE_NO_CLI_AUTOUPDATE=1 (tests, the sandboxes, a build). A test
 *  daemon once updated the real global codex while it ran and corrupted it
 *  (2026-11-13). Covers both the startup update and the 설정/설치 buttons. */
export function cliInstallsBlocked(): boolean {
  return !!process.env['VITEST'] || process.env['AIE_NO_CLI_AUTOUPDATE'] === '1';
}

/** Whether the startup update runs (default ON when undefined). */
export function isAutoUpdateEnabled(enabled: boolean | undefined): boolean {
  return enabled !== false;
}
