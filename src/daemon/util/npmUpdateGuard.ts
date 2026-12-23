import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { whenOutputDone } from './childOutput.js';
import { runNpmInstallGlobal } from './cliAutoUpdate.js';
import { withFreshPath } from './freshPath.js';
import { killProcessTree } from './killTree.js';
import { psLiteral } from './psQuote.js';
import { helperCwd, system32, windowsPowerShell } from './systemRoot.js';

/**
 * `npm install -g` that cannot leave a CLI half-written.
 *
 * Windows locks a running .exe. npm overwriting codex.exe while a codex was
 * still running (in another app, or a tab that had not exited yet) left a
 * file with the right size but the wrong bytes: "spawn EFTYPE" on every
 * launch until a manual reinstall (2026-11-13). So: never install while the
 * package's own executables are running, and check the installed .exe
 * signatures afterwards, reinstalling once if one is damaged.
 */

export interface GuardDeps {
  /** npm's global node_modules folder, or null if unknown. */
  globalRoot: () => Promise<string | null>;
  /** Paths of running executables located under `dir`. Rejects when the
   *  process list can't be read. */
  runningUnder: (dir: string) => Promise<string[]>;
  /** Whether `dir` (the installed package) exists. */
  exists: (dir: string) => Promise<boolean>;
  /** .exe files under `dir` whose signature no longer matches their bytes. */
  damagedUnder: (dir: string) => Promise<string[]>;
  install: (pkg: string, force: boolean) => Promise<{ ok: boolean; detail?: string }>;
  sleep: (ms: number) => Promise<void>;
}

export type GuardedResult =
  | { ok: true }
  | { ok: false; reason: 'in-use'; detail: string }
  /** Installed, and whether it runs couldn't be checked: not installed over. */
  | { ok: false; reason: 'unverified'; detail: string }
  /** npm's global folder (`npm root -g`) couldn't be read: without it
   *  neither the running check nor the check afterwards can be made, so
   *  nothing is installed. */
  | { ok: false; reason: 'no-npm-root'; detail: string }
  | { ok: false; reason: 'failed'; detail: string };

/** What the guard is doing now — for a progress display. */
export type UpdatePhase = 'install' | 'verify' | 'reinstall';

/** How long to wait for just-closed tabs' processes to go away. */
const IN_USE_WAIT_MS = 5000;
const POLL_MS = 500;

export async function guardedNpmUpdate(
  pkg: string, deps: GuardDeps = realDeps, onPhase?: (phase: UpdatePhase) => void,
): Promise<GuardedResult> {
  const phase = (p: UpdatePhase): void => { try { onPhase?.(p); } catch { /* display only */ } };
  // Without npm's global folder there is nothing to check: not which copy
  // runs, not the files afterwards. Up to 3.5.42 the install went ahead
  // unchecked; it is refused now, like a process list that can't be read.
  let rootError: unknown = null;
  const root = await deps.globalRoot().catch((err: unknown) => { rootError = err; return null; });
  if (!root) {
    const why = rootError instanceof Error ? rootError.message : rootError !== null ? String(rootError) : 'no output';
    return { ok: false, reason: 'no-npm-root', detail: `npm root -g: ${why}` };
  }
  const dir = join(root, ...pkg.split('/'));

  // A process list that can't be read is not an empty one: installing
  // over a CLI that may be running is what corrupts it. Only a first
  // install (nothing there to lock) goes ahead without the check.
  let readError: unknown = null;
  const running = async (): Promise<string[]> => {
    try { return await deps.runningUnder(dir); } catch (err) { readError = err; return []; }
  };
  let now = await running();
  for (let waited = 0; now.length > 0 && !readError && waited < IN_USE_WAIT_MS; waited += POLL_MS) {
    await deps.sleep(POLL_MS);
    now = await running();
  }
  if (now.length > 0) {
    return { ok: false, reason: 'in-use', detail: `running: ${now.join(', ')}` };
  }
  if (readError && await deps.exists(dir).catch(() => true)) {
    const why = readError instanceof Error ? readError.message : String(readError);
    return { ok: false, reason: 'unverified', detail: `could not list running processes: ${why}` };
  }

  phase('install');
  const r = await deps.install(pkg, false);
  if (!r.ok) return { ok: false, reason: 'failed', detail: r.detail ?? 'npm install failed' };

  phase('verify');
  let damaged = await deps.damagedUnder(dir).catch(() => []);
  if (damaged.length === 0) return { ok: true };
  console.error(`[ai-explorer] ${pkg}: damaged after install (${damaged.join(', ')}) — reinstalling`);
  phase('reinstall');
  const again = await deps.install(pkg, true);
  if (!again.ok) return { ok: false, reason: 'failed', detail: again.detail ?? 'npm reinstall failed' };
  damaged = await deps.damagedUnder(dir).catch(() => []);
  return damaged.length === 0
    ? { ok: true }
    : { ok: false, reason: 'failed', detail: `damaged after reinstall: ${damaged.join(', ')}` };
}

// ── real implementations ────────────────────────────────────────────────

function capture(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    // stderr is not read: left as a pipe, a chatty error stream could fill
    // it and stall the child until the timeout.
    const child = spawn(cmd, args, {
      windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd(), stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child).then(() => reject(new Error('timeout')));
    }, timeoutMs);
    // Decoded across reads: a character split between two (a long process
    // list) would garble the path it is in.
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => { out += text; });
    child.on('error', (e) => { clearTimeout(timer); if (!timedOut) reject(e); });
    // Not at 'exit': the tail of a long process list could still be unread,
    // and a CLI running from npm's folder listed there would be missed.
    whenOutputDone(child, (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code === 0) resolve(out); else reject(new Error(`exit ${code}`));
    });
  });
}

/** UTF-8 output: paths under a Korean user name would otherwise come back in
 *  the console code page, garbled, and never match the folder compared.
 *  Exported for tests. */
export function powershell(script: string, timeoutMs?: number): Promise<string> {
  const utf8 = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ';
  return capture(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', utf8 + script], timeoutMs);
}

const psQuote = psLiteral;

const lines = (s: string): string[] => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** Paths of the running executables. WMI first; where WMI is blocked,
 *  Get-Process (the same user's processes). A failed WMI query prints an
 *  error and still exits 0, which read as "nothing running": errors stop the
 *  script here, and it fails only when neither list can be read. The list
 *  always holds the PowerShell that made it, so an empty one is a failure
 *  too. `wmiClass` is a test seam. */
export async function listRunningExecutables(wmiClass = 'Win32_Process'): Promise<string[]> {
  const out = await powershell(
    `$ErrorActionPreference = 'Stop'; ` +
    `try { (Get-CimInstance -ClassName ${wmiClass}).ExecutablePath } ` +
    `catch { Get-Process | ForEach-Object { try { $_.Path } catch { } } }`,
  );
  const all = lines(out);
  if (all.length === 0) throw new Error('the process list came back empty');
  return all;
}

export const realDeps: GuardDeps = {
  // Read for every update, not kept: npm installs where its prefix points
  // now, and a prefix changed while the app runs (or npm broken since)
  // must show up here too, or the checks look at the wrong folder.
  async globalRoot() {
    const isWin = process.platform === 'win32';
    const out = await capture(isWin ? system32('cmd.exe') : '/bin/sh', isWin ? ['/c', 'npm root -g'] : ['-c', 'npm root -g']);
    return lines(out)[0] ?? null;
  },
  async runningUnder(dir) {
    if (process.platform !== 'win32') return [];
    const prefix = dir.toLowerCase().replace(/[\\/]+$/, '') + '\\';
    const all = await listRunningExecutables();
    return [...new Set(all.filter((p) => p.toLowerCase().startsWith(prefix)))];
  },
  async damagedUnder(dir) {
    if (process.platform !== 'win32') return [];
    // Healthy CLI installs show only Valid or NotSigned (codex ships an
    // unsigned rg.exe). HashMismatch / NotSupportedFileFormat is damage.
    // Anything else (UnknownError) can be transient — a freshly written exe
    // still being scanned by antivirus — so recheck a few times first.
    const out = await powershell(
      `Get-ChildItem -LiteralPath ${psQuote(dir)} -Recurse -Filter *.exe -ErrorAction SilentlyContinue | ` +
      `ForEach-Object { $f = $_.FullName; ` +
      `for ($i = 0; $i -lt 3; $i++) { $s = (Get-AuthenticodeSignature -LiteralPath $f).Status.ToString(); ` +
      `if ($s -in 'Valid','NotSigned','HashMismatch','NotSupportedFileFormat') { break }; Start-Sleep -Seconds 2 }; ` +
      `if ($s -notin 'Valid','NotSigned') { $f } }`,
      120_000,
    );
    return lines(out);
  },
  async exists(dir) {
    try { await stat(dir); return true; } catch (err) {
      // Only "not there" is a first install; anything else (access denied)
      // could be an installed package that can't be looked at.
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  },
  install: (pkg, force) => runNpmInstallGlobal(force ? `${pkg} --force` : pkg),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
