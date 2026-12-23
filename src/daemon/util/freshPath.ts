import { spawn } from 'node:child_process';
import { windowsPowerShell } from './systemRoot.js';

export interface FreshPathDeps {
  platform: () => string;
  /** Resolves the CURRENT registry-backed PATH (Machine + User composed the
   *  same way Windows builds it for a brand-new logon process), or null on
   *  any failure. Production spawns PowerShell; tests inject a fake. */
  queryPath: () => Promise<string | null>;
}

/**
 * Reads PATH straight from the registry via .NET's environment API.
 *
 * Why not just spawn a fresh cmd.exe and `echo %PATH%`? Because CreateProcess
 * copies the PARENT's environment block into every child — a newly-spawned
 * cmd.exe sees OUR stale snapshot, not the registry (verified empirically: a
 * registry-added variable stays invisible to a child cmd.exe until the whole
 * app restarts). Only a process launched by something that re-reads the
 * registry (Explorer after WM_SETTINGCHANGE, a new logon) gets fresh values.
 *
 * `[Environment]::GetEnvironmentVariable('Path','Machine'|'User')` bypasses
 * the process block and reads HKLM\...\Session Manager\Environment and
 * HKCU\Environment live. Windows composes PATH for new processes as
 * Machine;User, so we join in that order. ExpandEnvironmentVariables handles
 * any REG_EXPAND_SZ %references% the API leaves unexpanded.
 */
const PS_QUERY =
  "$m=[Environment]::GetEnvironmentVariable('Path','Machine');" +
  "$u=[Environment]::GetEnvironmentVariable('Path','User');" +
  "$p=(@($m,$u) | Where-Object { $_ }) -join ';';" +
  '[Environment]::ExpandEnvironmentVariables($p)';

/** What `script` prints, trimmed, or null on any failure or no output.
 *  Windows PowerShell writes to a pipe in the console code page (cp949 on
 *  Korean Windows), so the output is switched to UTF-8 first: read as UTF-8
 *  otherwise, a folder under a Korean user name came back garbled, naming
 *  nothing (a CLI installed there after the app started stayed unfound until
 *  a restart). Exported for tests. */
export const powershellOutput = (script: string): Promise<string | null> => new Promise((resolve) => {
  const utf8 = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ';
  const child = spawn(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', utf8 + script], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  let out = '';
  let settled = false;
  const finish = (value: string | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null); }, 10_000);
  // Decoded across reads: a character split between two would garble.
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (text: string) => { out += text; });
  child.on('close', (code) => finish(code === 0 ? out.trim() || null : null));
  child.on('error', () => finish(null));
});

const realQueryPath = (): Promise<string | null> => powershellOutput(PS_QUERY);

export const realDeps: FreshPathDeps = { platform: () => process.platform, queryPath: realQueryPath };

let cached: string | null = null;

/**
 * Re-reads PATH from the registry so a CLI installed by another process
 * (e.g. `npm install -g @openai/codex`, winget, an installer that appends to
 * PATH) after this daemon started becomes resolvable without quitting and
 * relaunching AI Explorer. Called once at daemon startup and then on a
 * 60-second background tick (app.ts), plus on user-triggered refreshes.
 *
 * No-ops on non-Windows. A failed query (queryPath resolves null) leaves any
 * previously-cached value untouched rather than clearing it.
 */
export async function refreshPath(deps: FreshPathDeps = realDeps): Promise<void> {
  if (deps.platform() !== 'win32') return;
  const fresh = await deps.queryPath();
  if (fresh) cached = fresh;
}

/** The exact key PATH is stored under in `env` — usually `Path` on Windows,
 *  `PATH` on POSIX — so callers overwrite the right key instead of adding a
 *  second, differently-cased duplicate entry. */
export function pathKeyIn(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

/** Registry entries first (fresh installs resolvable), then any entries from
 *  the process's own PATH the registry list doesn't contain — dev-shell
 *  extras (node_modules/.bin, npm-run shims) must survive. Dedup is
 *  case-insensitive with trailing slashes ignored. */
function mergePaths(fresh: string, current: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...fresh.split(';'), ...current.split(';')]) {
    const e = entry.trim();
    if (!e) continue;
    const key = e.replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.join(';');
}

/**
 * Copy of `env` with its PATH entry replaced by the registry PATH merged with
 * the original process PATH — or left unchanged if `refreshPath` hasn't
 * resolved yet. Shared by the tool-availability probe, the version probe,
 * npm updates, and PtyManager so they all agree on what's on PATH.
 */
export function withFreshPath(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  const key = pathKeyIn(env);
  out[key] = cached !== null ? mergePaths(cached, out[key] ?? '') : (out[key] ?? '');
  return out;
}

/** Test-only: drop the module-level cache between cases. */
export function _resetForTests(): void {
  cached = null;
}
