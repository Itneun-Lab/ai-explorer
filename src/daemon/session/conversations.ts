/**
 * The CLI's own conversation id for a claude or codex tab (유휴 탭 자동 종료): the tab
 * starts and restarts on that conversation (shellResolver ConversationStart)
 * instead of "the newest one in the folder", which could be another tab's.
 *
 * claude 2.1.337, measured 2026-12-07 on Windows:
 *  - `--session-id U` starts a new conversation under U. Its record,
 *    `<projects>/<folder name>/U.jsonl`, appears only once something is sent.
 *  - `--resume U` with no record, and `--session-id U` with one, each print
 *    an error and exit 1 on their own.
 *  - The folder name is the tab's folder with every character that isn't an
 *    ASCII letter or digit turned into `-`, case kept.
 * `--session-id` is first mentioned, as an existing option, in the 2.0.73
 * changelog entry: older or unknown versions get no id from the app.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONVERSATION_ID } from './shellResolver.js';

export const CLAUDE_SESSION_ID_MIN = '2.0.73';

export type RecordState = 'present' | 'absent' | 'unknown';

type Env = Record<string, string | undefined>;

/** `<CLAUDE_CONFIG_DIR | ~/.claude>/projects` (tabs inherit the app's env). */
export function claudeProjectsDir(env: Env = process.env, home: string = homedir()): string {
  const base = env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude');
  return join(base, 'projects');
}

/** `<CODEX_HOME | ~/.codex>`. */
export function codexHomeDir(env: Env = process.env, home: string = homedir()): string {
  return env['CODEX_HOME']?.trim() || join(home, '.codex');
}

/** `<CODEX_HOME | ~/.codex>/sessions`. */
export function codexSessionsDir(env: Env = process.env, home: string = homedir()): string {
  return join(codexHomeDir(env, home), 'sessions');
}

/** `<CODEX_HOME | ~/.codex>/session_index.jsonl`: one line per conversation
 *  with codex's own name for it (see conversationTitle.ts). */
export function codexSessionIndexFile(env: Env = process.env, home: string = homedir()): string {
  return join(codexHomeDir(env, home), 'session_index.jsonl');
}

/** claude's folder name for a project folder (see the header). A trailing
 *  separator is dropped first, as Windows does for the folder claude runs
 *  in (a drive root keeps its own). */
export function claudeProjectSlug(cwd: string): string {
  const dir = /^[A-Za-z]:[\\/]*$/.test(cwd) ? `${cwd.slice(0, 2)}\\` : cwd.replace(/[\\/]+$/, '');
  return dir.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Whether claude has a record of conversation `id`: the tab folder's own
 * project folder first, then every project folder (a folder name that
 * doesn't follow the rule above must not read as "no record"). 'unknown'
 * when the folders can't be read; the caller then tries `--resume` first.
 */
export function claudeRecord(id: string, cwd: string, projectsDir: string = claudeProjectsDir()): RecordState {
  if (!CONVERSATION_ID.test(id)) return 'unknown';
  const file = `${id}.jsonl`;
  try {
    if (existsSync(join(projectsDir, claudeProjectSlug(cwd), file))) return 'present';
    let names: string[];
    try {
      names = readdirSync(projectsDir);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
    }
    for (const name of names) {
      if (existsSync(join(projectsDir, name, file))) return 'present';
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}

/**
 * Whether codex has a record of conversation `id`:
 * `<sessions>/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, newest day first. Read
 * only when a tab schedule is about to reopen a tab (not on a timer): without
 * the record `codex resume` would fall back to a new conversation.
 */
export function codexRecord(id: string, sessionsDir: string = codexSessionsDir()): RecordState {
  if (!CONVERSATION_ID.test(id)) return 'unknown';
  const suffix = `-${id.toLowerCase()}.jsonl`;
  const dirs = (path: string): string[] => readdirSync(path, { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  try {
    let years: string[];
    try {
      years = dirs(sessionsDir);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
    }
    for (const y of years) {
      for (const m of dirs(join(sessionsDir, y))) {
        for (const d of dirs(join(sessionsDir, y, m))) {
          const names = readdirSync(join(sessionsDir, y, m, d));
          if (names.some((n) => n.startsWith('rollout-') && n.toLowerCase().endsWith(suffix))) return 'present';
        }
      }
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}

/** claude and agy flags in the user's extra flags (Settings › CLI 설정) that pick the
 *  conversation themselves: then the app leaves the choice to them. */
const OWN_SESSION_FLAG = /(?:^|\s)(?:--session-id|--resume|--continue|--conversation|--fork-session|--from-pr|-r|-c)(?=[\s=]|$)/;

export function managesOwnSession(extraFlags: string): boolean {
  return OWN_SESSION_FLAG.test(extraFlags);
}

export interface ClaudeNameGateDeps {
  /** The version the app's last full probe found (toolVersions), or null. */
  known: () => string | null;
  /** `claude --version` alone; resolves to the version or null. */
  probe: () => Promise<string | null>;
  /** True while claude must not be started (its update is installing). */
  blocked: () => boolean;
  atLeast: (version: string, min: string) => boolean;
  now: () => number;
}

/** A failed or blocked probe is tried again after this long. */
const PROBE_RETRY_MS = 30 * 60 * 1000;

/**
 * Whether a new claude tab may start with `--session-id`. The version comes
 * from the probe the app already ran (startup update check, settings); when
 * there is none, the answer is no for now and one `claude --version` runs in
 * the background for the next tab.
 */
export class ClaudeNameGate {
  private probed: string | null = null;
  private probing = false;
  private lastTry = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ClaudeNameGateDeps) {}

  canName(): boolean {
    const v = this.deps.known() ?? this.probed;
    if (v) return this.deps.atLeast(v, CLAUDE_SESSION_ID_MIN);
    this.kick();
    return false;
  }

  private kick(): void {
    if (this.probing || this.deps.now() - this.lastTry < PROBE_RETRY_MS || this.deps.blocked()) return;
    this.probing = true;
    this.lastTry = this.deps.now();
    this.deps.probe()
      .then((v) => { if (v) this.probed = v; })
      .catch(() => { /* stays unknown: no id for new tabs */ })
      .finally(() => { this.probing = false; });
  }
}
