import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { system32, windowsPowerShell } from '../../../daemon/util/systemRoot';
import { quoteArg } from '../launch/elevation';
import { sha256File } from './download';
import { isNewer } from './release';
import type { InstallResult, PendingUpdate, UpdateState, UpdateStore } from './store';

/**
 * Installing a downloaded version. There is one way: at the app's start,
 * before the daemon and any tab exist, and before the hand-off to an admin
 * copy. 지금 업데이트 restarts the app to get there. This copy backs up the
 * install folder, starts resources/update/install-update.ps1 and quits; the
 * script runs the installer, restores the backup if it fails, and starts the
 * app again.
 */

/** The key Setup registers itself under (see installer/setup.iss on the odd
 *  closing braces). */
const UNINSTALL_KEY =
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{8A1E4F60-5C9A-4F0E-9E0A-3F6B1A2D9B71}}_is1';
/** Keys Setup removes when it fails half-way: they are marked for removal at
 *  uninstall, and a failed Setup undoes itself the same way. */
const BACKUP_KEYS = [
  UNINSTALL_KEY,
  'HKEY_CURRENT_USER\\Software\\Classes\\Directory\\Background\\shell\\AIExplorer',
  'HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\AIExplorer',
];

/** Given to the copy started after an install that could not begin: whatever
 *  went wrong (the state can't be saved, say), it must not begin again. */
export const SKIP_UPDATE_FLAG = '--skip-update';

/** Which version this start should install, or null. `elevated` is asked last
 *  (it starts a process). An admin copy installs only when the user asked for
 *  it and there was no unelevated copy to do it (UAC off): files and keys an
 *  admin copy writes belong in the user's own rights. */
export function updateToInstall(o: {
  state: UpdateState; appVersion: string; argv: string[]; autoInstall: boolean; elevated: () => boolean;
}): PendingUpdate | null {
  if (o.argv.includes(SKIP_UPDATE_FLAG)) return null;
  const p = o.state.pending;
  if (!p || !isNewer(p.version, o.appVersion)) return null;
  if (o.state.requested === p.version) return p;
  if (!o.autoInstall || o.state.attempted === p.version || o.elevated()) return null;
  return p;
}

/** The install script is at work: it holds this file open, unshared. */
export function installInProgress(dir: string): boolean {
  const file = join(dir, 'installing.lock');
  if (!existsSync(file)) return false;
  try {
    closeSync(openSync(file, 'r+'));
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

const LOCATION_SCRIPT = "$ProgressPreference = 'SilentlyContinue'; "
  + '$v = (Get-ItemProperty -LiteralPath "Registry::$env:AIE_KEY" -ErrorAction Stop).InstallLocation; '
  + '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$v")))';

function psEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Set by PowerShell 7 when the app was started from it: Windows PowerShell
  // would then load modules it can't use.
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return env;
}

/** Runs a program to its end; its exit code (-1: could not start). */
function run(file: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    let out = '';
    const p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
    p.stdout.on('data', (b: Buffer) => { if (out.length < 64_000) out += b.toString('latin1'); });
    p.on('error', () => done({ code: -1, out }));
    p.on('close', (code) => done({ code: code ?? -1, out }));
  });
}

/** Whether `exe` is the copy Setup installed for this user: only that one is
 *  replaced by running Setup again. A copied folder or a dev run is not. */
export async function isInstalledCopy(exe: string, key: string = UNINSTALL_KEY): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const r = await run(windowsPowerShell(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(LOCATION_SCRIPT, 'utf16le').toString('base64'),
  ], { env: psEnv({ AIE_KEY: key }) });
  if (r.code !== 0 || !r.out.trim()) return false;
  const place = Buffer.from(r.out.trim(), 'base64').toString('utf8');
  return place !== '' && resolve(place).toLowerCase() === resolve(dirname(exe)).toLowerCase();
}

/** The install folder as it is, into <dir>\backup\app. robocopy, not node's
 *  fs: Electron's fs takes app.asar for a folder. */
export async function backupInstall(appDir: string, dir: string): Promise<boolean> {
  const to = join(dir, 'backup', 'app');
  mkdirSync(to, { recursive: true });
  const r = await run(system32('robocopy.exe'), [
    resolve(appDir), to, '/MIR', '/COPY:DAT', '/DCOPY:DAT', '/MT:8', '/R:2', '/W:1', '/NP', '/NFL', '/NDL', '/NJH', '/NJS',
  ]);
  // Below 8: copied, or nothing to copy. 8 and up: something was not.
  return r.code >= 0 && r.code < 8;
}

/** Removes a backup left by an install that was cut short. */
export async function removeBackup(dir: string): Promise<void> {
  if (!existsSync(join(dir, 'backup'))) return;
  await run(system32('cmd.exe'), ['/d', '/c', 'rd /s /q backup'], { cwd: dir });
}

export function findInstallScript(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  const tail = join('update', 'install-update.ps1');
  return [
    ...(resources ? [join(resources, tail)] : []),
    join(process.cwd(), 'resources', tail),
    join(here, '..', '..', '..', 'resources', tail),
  ].find((p) => existsSync(p)) ?? null;
}

/** Starts the script through a short-lived PowerShell: a direct child would
 *  end with this process (node's job object), and a detached one has no
 *  console, so each program it runs would open its own window. */
const START_SCRIPT = "$ProgressPreference = 'SilentlyContinue'; "
  + "Start-Process -FilePath $env:AIE_START_PS -ArgumentList $env:AIE_START_ARGS -WorkingDirectory $env:AIE_UPDATE_DIR "
  + '-WindowStyle Hidden -ErrorAction Stop';

export interface ScriptInput {
  dir: string; setup: string; sha256: string; version: string; appDir: string; pid: number;
  launchArgs: string[]; keys?: string[]; shortcuts?: boolean;
}

export function startInstallScript(script: string, i: ScriptInput): boolean {
  const own = Object.entries(process.env).find(([k]) => k.toLowerCase() === 'psmodulepath')?.[1];
  const r = spawnSync(windowsPowerShell(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(START_SCRIPT, 'utf16le').toString('base64'),
  ], {
    windowsHide: true,
    env: psEnv({
      AIE_START_PS: windowsPowerShell(),
      AIE_START_ARGS: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script].map(quoteArg).join(' '),
      AIE_UPDATE_DIR: i.dir,
      AIE_UPDATE_SETUP: i.setup,
      AIE_UPDATE_SHA256: i.sha256,
      AIE_UPDATE_VERSION: i.version,
      AIE_UPDATE_APPDIR: resolve(i.appDir),
      AIE_UPDATE_PID: String(i.pid),
      AIE_UPDATE_ARGS: i.launchArgs.map(quoteArg).join(' '),
      AIE_UPDATE_KEYS: (i.keys ?? BACKUP_KEYS).join('|'),
      AIE_UPDATE_SHORTCUTS: i.shortcuts === false ? '' : '1',
      AIE_UPDATE_PSMODULEPATH: own ?? '',
    }),
  });
  return r.status === 0;
}

/** The script has started and holds its lock. False: it never did (blocked by
 *  a policy or an antivirus), and quitting would leave the user with nothing. */
async function scriptHolds(dir: string, timeoutMs = 60_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (installInProgress(dir)) return true;
    await new Promise((r) => { setTimeout(r, 100); });
  }
  return false;
}

/** Everything up to the hand-over to the script. True: quit now. False:
 *  nothing was changed; the reason is in result.json for the next start. */
export async function prepareInstall(o: {
  store: UpdateStore; update: PendingUpdate; exe: string; launchArgs: string[]; onStep: (text: string) => void;
}): Promise<boolean> {
  const { store, update } = o;
  const { version, sha256 } = update;
  const fail = (stage: string): false => {
    console.error(`[update] ${version} not installed: ${stage}`);
    const restored = store.readResult()?.restored ?? true; // nothing changed now
    const result: InstallResult = { version, ok: false, stage, exitCode: null, restored };
    try { writeFileSync(join(store.dir, 'result.json'), JSON.stringify(result), 'utf8'); } catch { /* notice only */ }
    return false;
  };
  try {
    // Before anything else, and if this can't be saved nothing is started.
    store.patch({ attempted: version, requested: undefined });
    // The last install could not be undone completely: its backup is the only
    // whole copy of the app, so don't write today's folder over it.
    const last = store.readResult();
    const keepBackup = last !== null && !last.restored && existsSync(join(store.dir, 'backup', 'app', 'AI Explorer.exe'));
    o.onStep('설치 파일 확인 중');
    const script = findInstallScript();
    if (!script) return fail('script');
    if (!(await isInstalledCopy(o.exe))) return fail('not-installed');
    const setup = store.installerPath(version);
    if ((await sha256File(setup)) !== sha256) {
      store.patch({ pending: undefined, attempted: undefined }); // download it again
      return fail('hash');
    }
    o.onStep('지금 버전 백업 중');
    const appDir = dirname(o.exe);
    if (!keepBackup && !(await backupInstall(appDir, store.dir))) return fail('backup');
    o.onStep('설치 시작 중');
    const started = startInstallScript(script, {
      dir: store.dir, setup, sha256, version, appDir, pid: process.pid, launchArgs: o.launchArgs,
    });
    if (!started || !(await scriptHolds(store.dir))) return fail('start');
    return true;
  } catch (err) {
    console.error('[update] prepare failed:', err);
    return fail('prepare');
  }
}
