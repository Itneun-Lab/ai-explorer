import { spawn, type ChildProcess } from 'node:child_process';
import { whenOutputDone } from '../util/childOutput.js';
import { withFreshPath } from '../util/freshPath.js';
import { killProcessTree } from '../util/killTree.js';
import { helperCwd, system32 } from '../util/systemRoot.js';
import { num, obj, parseJson, str } from './json.js';
import { problemReport, type UsageReport, type UsageWindow } from './types.js';

/**
 * Antigravity (agy) usage. agy keeps its sign-in in the OS keyring, so there
 * is no file to read: its own `agy usage --json` answers (no model turn, no
 * conversation saved, no tokens; about 5 s). Not `agy -p /usage`: with slash
 * commands turned off that would go to the model as a prompt. It starts the
 * CLI, so the caller keeps it out while the app updates agy (usageService).
 */

export const AGY_USAGE_COMMAND = 'agy usage --json';
export const AGY_TIMEOUT_MS = 20_000;
const OUTPUT_MAX = 1024 * 1024;

export interface AgyRunResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

export interface AgyUsageDeps {
  /** Whether agy is on PATH (where.exe). Asked first: `cmd.exe /c` with an
   *  unknown command exited 1, not 9009, on both PCs tried (Windows 11 host
   *  and test VM), so the run alone can't tell "not installed" apart. */
  installed: () => Promise<boolean>;
  run: () => Promise<AgyRunResult>;
  now: () => number;
}

const LOGIN = 'agy에 Google 계정으로 로그인했는지, agy가 최신 버전인지 확인하세요.';
const NOT_INSTALLED = 'agy가 설치되어 있지 않습니다.';

export async function fetchAgyUsage(deps: AgyUsageDeps): Promise<UsageReport> {
  if (!(await deps.installed().catch(() => true))) return problemReport('agy', deps.now(), 'not-installed', NOT_INSTALLED);
  const r = await deps.run();
  const now = deps.now();
  if (r.timedOut) return problemReport('agy', now, 'error', `agy가 ${AGY_TIMEOUT_MS / 1000}초 안에 답하지 않아 중단했습니다.`);
  // cmd.exe: "'agy' is not recognized…", if a cmd.exe reports it as 9009
  if (r.code === 9009) return problemReport('agy', now, 'not-installed', NOT_INSTALLED);
  const data = agyJson(r.stdout);
  if (!data) return problemReport('agy', now, 'error', `agy 사용량을 읽지 못했습니다. ${LOGIN}`);
  if (data.status !== 'SUCCESS') {
    const why = `${str(data.error) ?? ''} ${str(data.response) ?? ''}`;
    if (/GEMINI_API_KEY|api[ _-]?key/i.test(why)) {
      return problemReport('agy', now, 'api-key', 'API 키로 쓰고 있어 구독 사용량이 없습니다.');
    }
    return problemReport('agy', now, 'error', `agy가 사용량을 알려 주지 않았습니다. ${LOGIN}`);
  }
  const windows = agyWindows(obj(obj(data.command)?.data));
  if (windows.length === 0) return problemReport('agy', now, 'error', 'agy가 사용량을 알려 주지 않았습니다.');
  return { tool: 'agy', fetchedAt: new Date(now).toISOString(), ok: true, windows, notes: [] };
}

/** The JSON answer: the whole output, or failing that the lines from one
 *  that starts with `{` to one that ends with `}` (notices printed before or
 *  after it may hold braces too). */
export function agyJson(stdout: string): Record<string, unknown> | null {
  const whole = parseJson(stdout.trim());
  if (whole) return whole;
  const lines = stdout.split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (l.trimStart().startsWith('{') ? [i] : [])).slice(0, 20);
  const ends = lines.flatMap((l, i) => (l.trimEnd().endsWith('}') ? [i] : [])).reverse().slice(0, 20);
  for (const i of starts) {
    for (const j of ends) {
      if (j < i) continue;
      const data = parseJson(lines.slice(i, j + 1).join('\n'));
      if (data) return data;
    }
  }
  return null;
}

const WINDOW: Record<string, { name: string; secs: number | null }> = {
  '5h': { name: '5시간', secs: 5 * 3600 },
  weekly: { name: '주간', secs: 7 * 86400 },
  monthly: { name: '월간', secs: null },
};

/** One row per bucket, 5-hour before weekly within each model group. */
export function agyWindows(data: Record<string, unknown> | null): UsageWindow[] {
  const groups = Array.isArray(data?.groups) ? data.groups.map(obj).filter((g) => g !== null) : [];
  const named = groups.length > 1;
  const out: UsageWindow[] = [];
  for (const g of groups) {
    const group = (str(g.name) ?? '').replace(/\s*models?$/i, '').trim();
    const rows: UsageWindow[] = [];
    for (const raw of Array.isArray(g.buckets) ? g.buckets : []) {
      const b = obj(raw);
      const id = str(b?.id);
      if (!b || !id) continue;
      const disabled = b.disabled === true;
      const remaining = num(b.remaining_fraction);
      if (!disabled && remaining === null) continue;
      const key = (str(b.window) ?? '').toLowerCase();
      const w = WINDOW[key] ?? { name: str(b.window) ?? '한도', secs: null };
      const reset = str(b.reset_time);
      // agy reports the Unix epoch for a window nobody has used yet.
      const resetsAt = !disabled && reset && Date.parse(reset) > 0 ? reset : null;
      rows.push({
        id,
        label: `${named && group ? `${group} · ` : ''}${w.name}${disabled ? ' (꺼짐)' : ''}`,
        usedPct: disabled || remaining === null ? null : Math.min(100, Math.max(0, (1 - remaining) * 100)),
        resetsAt,
        durationSec: w.secs,
      });
    }
    rows.sort((a, b) => (a.durationSec ?? Infinity) - (b.durationSec ?? Infinity));
    out.push(...rows);
  }
  return out;
}

/** How agy is started and stopped; tests pass fakes. */
export interface AgyProcess {
  start: () => ChildProcess;
  kill: (child: ChildProcess) => Promise<void>;
}

const realAgyProcess: AgyProcess = {
  // From the home folder (not a project folder, where a look-alike agy.cmd
  // could be picked up). No stdin: nothing can wait on input.
  start: () => process.platform === 'win32'
    ? spawn(system32('cmd.exe'), ['/d', '/c', AGY_USAGE_COMMAND], {
      windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd(), stdio: ['ignore', 'pipe', 'ignore'],
    })
    : spawn('/bin/sh', ['-c', AGY_USAGE_COMMAND], { env: withFreshPath(process.env), cwd: helperCwd(), stdio: ['ignore', 'pipe', 'ignore'] }),
  kill: (child) => killProcessTree(child),
};

/** Runs agy's usage command. On timeout the whole process tree is ended
 *  and only then does this resolve, so a CLI update waiting on it
 *  (usageService.settled) never starts with agy still running. */
export function runAgyUsage(timeoutMs = AGY_TIMEOUT_MS, proc: AgyProcess = realAgyProcess): Promise<AgyRunResult> {
  return new Promise((resolve) => {
    const child = proc.start();
    let stdout = '';
    let settled = false;
    let timedOut = false;
    const finish = (r: AgyRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      // The killed cmd.exe closes before taskkill is done: from here only
      // the kill's end finishes the run.
      timedOut = true;
      void proc.kill(child).then(() => finish({ code: null, stdout, timedOut: true }));
    }, timeoutMs);
    // A decoder keeps a character split between chunks whole.
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { if (stdout.length < OUTPUT_MAX) stdout += d; });
    whenOutputDone(child, (code) => { if (!timedOut) finish({ code, stdout, timedOut: false }); });
    child.on('error', () => { if (!timedOut) finish({ code: null, stdout, timedOut: false }); });
  });
}
