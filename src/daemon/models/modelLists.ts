import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { ModelEntry } from '../../shared/api.js';
import { isValidEffort, isValidModel } from '../../shared/tabModel.js';
import { whenOutputDone } from '../util/childOutput.js';
import { withFreshPath } from '../util/freshPath.js';
import { killProcessTree } from '../util/killTree.js';
import { helperCwd, system32 } from '../util/systemRoot.js';
import { obj, str } from '../usage/json.js';

/**
 * Where the model lists come from (docs/superpowers/specs/2026-12-21-tab-model-design.md):
 * agy and opencode print theirs (`agy models`, `opencode models`), codex keeps
 * one in its home folder, claude has none. Everything here is parsing and
 * starting a process; keeping the result is modelService.ts.
 */

export const LIST_TIMEOUT_MS = 15_000;
const OUTPUT_MAX = 1024 * 1024;

/** The CLIs whose list is read by starting them. The command is fixed text. */
export const LIST_COMMANDS = { agy: 'agy models', opencode: 'opencode models' } as const;
export type ListTool = keyof typeof LIST_COMMANDS;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const lines = (stdout: string): string[] => stdout.replace(ANSI, '').split(/\r?\n/);

/** Each id once, the first label kept, and only ids that may go on a command line. */
function entries(raw: Array<[id: string, label: string]>): ModelEntry[] {
  const seen = new Set<string>();
  const out: ModelEntry[] = [];
  for (const [id, label] of raw) {
    if (!isValidModel(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: label || id });
  }
  return out;
}

/**
 * `agy models`: `id<TAB>name` per model, after a first line (`Fetching
 * available models...`) that has no tab and is dropped with anything else
 * that isn't a model line.
 */
export function parseAgyModels(stdout: string): ModelEntry[] {
  const raw: Array<[string, string]> = [];
  for (const line of lines(stdout)) {
    if (!line.includes('\t')) continue;
    const [id = '', ...rest] = line.split('\t');
    raw.push([id.trim(), rest.join(' ').trim()]);
  }
  return entries(raw);
}

/** `opencode models`: one `provider/model` per line, no spaces in it. */
export function parseOpencodeModels(stdout: string): ModelEntry[] {
  const raw: Array<[string, string]> = [];
  for (const line of lines(stdout)) {
    const id = line.trim();
    if (id && !/\s/.test(id)) raw.push([id, id]);
  }
  return entries(raw);
}

export interface CodexList {
  models: ModelEntry[];
  /** The levels each model supports, as codex's own list says. */
  effortsByModel: Record<string, string[]>;
}

/** codex's `models_cache.json`: `models[]` with `slug`, `display_name` and
 *  `supported_reasoning_levels[].effort`. Models codex itself hides from its
 *  picker (`visibility: "hide"`) are left out. Null when it isn't that shape. */
export function parseCodexCache(text: string): CodexList | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  const list = obj(data)?.models;
  if (!Array.isArray(list)) return null;
  const raw: Array<[string, string]> = [];
  const effortsByModel: Record<string, string[]> = {};
  for (const item of list) {
    const m = obj(item);
    const slug = str(m?.slug);
    if (!m || !slug || m.visibility === 'hide' || !isValidModel(slug)) continue;
    raw.push([slug, str(m.display_name) ?? slug]);
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts = levels.flatMap((l) => {
      const e = str(obj(l)?.effort);
      return e !== null && isValidEffort('codex', e) ? [e] : [];
    });
    if (efforts.length > 0 && !(slug in effortsByModel)) effortsByModel[slug] = [...new Set(efforts)];
  }
  return { models: entries(raw), effortsByModel };
}

/** Reads and parses the cache file; null when it is missing or broken. */
export async function readCodexCache(path: string): Promise<CodexList | null> {
  try {
    return parseCodexCache(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export interface ListRunResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

/** How a list command is started and stopped; tests pass fakes. */
export interface ListProcess {
  start: (command: string) => ChildProcess;
  kill: (child: ChildProcess) => Promise<void>;
}

const realListProcess: ListProcess = {
  // From the home folder (not a project folder, where a look-alike agy.cmd
  // could be picked up). No stdin: nothing can wait on input.
  start: (command) => process.platform === 'win32'
    ? spawn(system32('cmd.exe'), ['/d', '/c', command], {
      windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd(), stdio: ['ignore', 'pipe', 'ignore'],
    })
    : spawn('/bin/sh', ['-c', command], { env: withFreshPath(process.env), cwd: helperCwd(), stdio: ['ignore', 'pipe', 'ignore'] }),
  kill: (child) => killProcessTree(child),
};

/** Runs a list command like runAgyUsage runs agy's: on timeout the whole
 *  process tree is ended and only then does this resolve, so a CLI update
 *  waiting on it (modelsSettled) never starts with the CLI still running. */
export function runListCommand(
  command: string, timeoutMs = LIST_TIMEOUT_MS, proc: ListProcess = realListProcess,
): Promise<ListRunResult> {
  return new Promise((resolve) => {
    const child = proc.start(command);
    let stdout = '';
    let settled = false;
    let timedOut = false;
    const finish = (r: ListRunResult): void => {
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
