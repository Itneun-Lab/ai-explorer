import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { LaunchArgs } from '../../shared/launchArgs';
import { system32, windowsPowerShell } from '../../../daemon/util/systemRoot';

/**
 * 설정 › 관리자 권한으로 실행. Windows can't raise a running process's
 * integrity level, so an elevated app means relaunching through UAC
 * (ShellExecute "runas") and exiting the unelevated copy before the daemon
 * starts, so the elevated copy owns the lock and the daemon.
 */

/** Marks a copy we launched through UAC — never relaunch it again, even if
 *  elevation somehow didn't stick (prevents a UAC loop). */
const RELAUNCHED_FLAG = '--elevated-relaunch';
/** `--wait-pid=<pid>`: the copy that asked for the relaunch is still shutting
 *  down; wait for it before taking the single-instance lock. */
const WAIT_PID_PREFIX = '--wait-pid=';

let elevatedCache: boolean | null = null;

/** True when this process runs with a High (admin) or System integrity level. */
export function isElevated(): boolean {
  if (elevatedCache !== null) return elevatedCache;
  if (process.platform !== 'win32') return (elevatedCache = process.getuid?.() === 0);
  // Full path: a PATH lookup can hit Git's coreutils whoami, which rejects /groups.
  const whoami = join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'whoami.exe');
  const r = spawnSync(whoami, ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  // S-1-16-12288 = High Mandatory Level, S-1-16-16384 = System.
  elevatedCache = r.status === 0 && /S-1-16-(12288|16384)\b/.test(r.stdout);
  return elevatedCache;
}

/** The app's config root (config.json, launch relay). */
export function appRoot(): string {
  const appData = process.env['APPDATA'];
  return process.env['AI_EXPLORER_ROOT']
    ?? (appData ? join(appData, 'ai-explorer') : join(homedir(), '.config', 'ai-explorer'));
}

/** Elevation and the launch relay apply only to the installed app on
 *  Windows — never to dev, test or sandbox runs (AI_EXPLORER_USERDATA). */
export function elevationApplies(packaged: boolean): boolean {
  return process.platform === 'win32' && packaged && !process.env['AI_EXPLORER_USERDATA'];
}

/** Reads one on/off setting straight from config.json — the daemon (which owns
 *  the config) hasn't started yet when these decisions are made. A damaged
 *  config.json is answered from config.json.bak, the copy the daemon restores
 *  it from moments later (config/Config.ts). null: not set, or not readable. */
export function readConfigFlag(key: string, root: string = appRoot()): boolean | null {
  const text = (file: string): string | null => {
    try { return readFileSync(join(root, file), 'utf8'); } catch { return null; }
  };
  // undefined: read, but not a config (cut short, broken by hand, not an object).
  const parse = (raw: string): boolean | null | undefined => {
    try {
      const cfg: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return undefined;
      const v = (cfg as Record<string, unknown>)[key];
      return typeof v === 'boolean' ? v : null;
    } catch {
      return undefined;
    }
  };
  const main = text('config.json');
  // Missing, or unreadable right now (locked): unknown. The backup is
  // the save before the last one and may predate changing the option;
  // Config.bootstrap doesn't use it for a read error either.
  if (main === null) return null;
  const answer = parse(main);
  if (answer !== undefined) return answer;
  const bak = text('config.json.bak');
  return (bak === null ? null : parse(bak)) ?? null;
}

/** 설정 › 관리자 권한으로 실행. */
export function readRunAsAdmin(root: string = appRoot()): boolean {
  return readConfigFlag('runAsAdmin', root) === true;
}

/** Windows command-line quoting for one argument (CommandLineToArgvW rules). */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/** The fixed script {@link launchElevated} runs. The program, its argument
 *  line and the verb arrive in environment variables, never inside the
 *  script: a folder name can hold any quote PowerShell ends a string at
 *  (' and the typographic ‘ ’ ‚ ‛), which would cut a quoted value short. */
const ELEVATE_SCRIPT = "$ProgressPreference = 'SilentlyContinue'; "
  // -ErrorAction Stop: a declined UAC prompt must exit non-zero.
  + "$a = @{ FilePath = $env:AIE_ELEVATE_EXE; Verb = $env:AIE_ELEVATE_VERB; ErrorAction = 'Stop' }; "
  + 'if ($env:AIE_ELEVATE_ARGS) { $a.ArgumentList = $env:AIE_ELEVATE_ARGS }; '
  + 'Start-Process @a';

/**
 * Starts `exe args` elevated via UAC. Returns false when the user declined
 * the prompt (or it failed) — the caller then just carries on unelevated.
 * Blocks until the prompt is answered. `verb` is for tests ('Open' starts
 * without UAC).
 */
export function launchElevated(exe: string, args: string[], verb = 'RunAs'): boolean {
  if (process.platform !== 'win32') return false;
  const r = spawnSync(windowsPowerShell(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(ELEVATE_SCRIPT, 'utf16le').toString('base64'),
  ], {
    windowsHide: true,
    env: { ...process.env, AIE_ELEVATE_EXE: exe, AIE_ELEVATE_ARGS: args.map(quoteArg).join(' '), AIE_ELEVATE_VERB: verb },
  });
  return r.status === 0;
}

/** The desktop's own Explorer runs with the user's normal rights; what it is
 *  asked to start does too. Fixed text, values in environment variables, as
 *  in {@link ELEVATE_SCRIPT}. */
const UNELEVATE_SCRIPT = "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; "
  + '$h = 0; $w = (New-Object -ComObject Shell.Application).Windows().FindWindowSW(0, $null, 8, [ref]$h, 1); '
  + "$w.Document.Application.ShellExecute($env:AIE_ELEVATE_EXE, $env:AIE_ELEVATE_ARGS, $env:USERPROFILE, 'open', 1)";

/** Starts `exe args` without this process's admin rights. False when
 *  Explorer could not be asked (it isn't running). With UAC off there are no
 *  lower rights, and the copy starts with the same ones. */
export function launchUnelevated(exe: string, args: string[]): boolean {
  if (process.platform !== 'win32') return false;
  const env: NodeJS.ProcessEnv = { ...process.env, AIE_ELEVATE_EXE: exe, AIE_ELEVATE_ARGS: args.map(quoteArg).join(' ') };
  const r = spawnSync(windowsPowerShell(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(UNELEVATE_SCRIPT, 'utf16le').toString('base64'),
  ], { windowsHide: true, env, timeout: 30_000 });
  return r.status === 0;
}

/** The opposite of {@link relaunchElevatedNow}: a copy with normal rights that
 *  waits for this one to exit. Caller quits on true. */
export function relaunchUnelevatedNow(exe: string): boolean {
  return launchUnelevated(exe, [`${WAIT_PID_PREFIX}${process.pid}`]);
}

/** A copy started through UAC by an earlier one. */
export function isElevatedRelaunch(argv: string[]): boolean {
  return argv.includes(RELAUNCHED_FLAG);
}

/** What the elevated copy is told: the folder and tool this launch asked
 *  for, and nothing else. Passing the whole command line on would also
 *  pass Chromium switches (--remote-debugging-port, ...) to a process that
 *  now runs as admin. A relative folder is made absolute here: the elevated
 *  copy does not start in this one's folder. */
export function forwardedArgs(launch: LaunchArgs): string[] {
  return [
    ...(launch.cwd ? ['--cwd', resolve(launch.cwd)] : []),
    ...(launch.tool ? ['--tool', launch.tool] : []),
  ];
}

/**
 * Startup gate, called only once this copy holds the single-instance lock
 * (no other instance is running — so an external launch into an already
 * running admin app never prompts; see launchRelay.ts). Returns true when an
 * elevated copy was launched and this process must exit now; that copy waits
 * for this pid so it can take the lock. A declined prompt returns false and
 * this copy stays the instance. Skipped for dev/sandbox runs, the
 * installer's `--quit`, and copies we already relaunched.
 */
export function relaunchElevatedIfConfigured(opts: {
  argv: string[]; launch: LaunchArgs; exe: string; packaged: boolean; quitFlag: boolean;
}): boolean {
  if (!elevationApplies(opts.packaged)) return false;
  if (opts.quitFlag || opts.argv.includes(RELAUNCHED_FLAG)) return false;
  if (!readRunAsAdmin() || isElevated()) return false;
  const ok = launchElevated(opts.exe, [
    ...forwardedArgs(opts.launch), RELAUNCHED_FLAG, `${WAIT_PID_PREFIX}${process.pid}`,
  ]);
  if (!ok) console.log('[elevation] UAC declined or failed — continuing unelevated');
  return ok;
}

/** Restart-now path (settings button): launch an elevated copy that waits
 *  for this process to exit. Caller quits on true. */
export function relaunchElevatedNow(exe: string, packaged: boolean): boolean {
  if (!packaged) return false;
  return launchElevated(exe, [RELAUNCHED_FLAG, `${WAIT_PID_PREFIX}${process.pid}`]);
}

/** Whether Windows lists the process as running; true when it can't tell. */
export function isListed(pid: number): boolean {
  const r = spawnSync(system32('tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
    { encoding: 'latin1', windowsHide: true, timeout: 5000 });
  return r.status !== 0 || r.stdout.includes(`"${pid}"`);
}

/** If launched with `--wait-pid`, block (bounded) until that process exits so
 *  the single-instance lock is free. Runs before any window exists. */
export function waitForPredecessor(argv: string[], timeoutMs = 40000): void {
  const arg = argv.find((a) => a.startsWith(WAIT_PID_PREFIX));
  const pid = arg ? Number(arg.slice(WAIT_PID_PREFIX.length)) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (err) {
      // EPERM: an admin copy this one may not open. Windows says the same of
      // one that has exited while another program still holds its handle.
      if ((err as NodeJS.ErrnoException).code !== 'EPERM' || !isListed(pid)) return; // gone
    }
    Atomics.wait(sleeper, 0, 0, 200);
  }
}
