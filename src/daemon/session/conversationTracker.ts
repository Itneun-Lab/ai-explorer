/**
 * Keeps each claude/codex tab's conversation id (sessions.cli_session_id)
 * pointing at the conversation the tab is really in (대기 전환). A tab can
 * change conversations by itself — claude's /clear starts a new session id
 * (changelog 2.1.329), codex /new likewise — and tabs opened before ids
 * existed have none. Run after each piece of work (work state done/input):
 *
 *  - The current id's record was written during this run (from its start,
 *    less SLACK_MS): nothing to do. The common case, one stat.
 *  - No record of the tool's in this folder was written during the run (a
 *    run stopped at once, a refused request): nothing says the tab changed
 *    conversation, so it keeps its id.
 *  - Else the records of the tab's tool and folder written during the run
 *    are the candidates, less the ids other *running* tabs hold. Exactly one
 *    left, no other open row (running, closed or 대기) holds it, and no
 *    other running tab of the same CLI in the same folder worked during the
 *    run without its own id's record among the candidates (that tab could
 *    have written the one left — a new codex tab has no id yet): that is the
 *    tab's conversation now. Otherwise the id is cleared — a tab whose
 *    conversation is unsure isn't put to rest, and reopens as before.
 *    (Subtracting closed tabs' ids too would leave a claude outside the app,
 *    working in the same folder, as the only candidate.)
 *  - Records that can't be looked at: nothing changes.
 * Runs too short to count as work (WorkInfo idle with runMs) are followed
 * too: a quick answer right after /clear is the new conversation's first.
 *
 * Records (measured 2026-12-07, see conversations.ts):
 *  - claude: `<projects>/<folder name>/<uuid>.jsonl`, top level only
 *    (sub-agents write in a sub-folder).
 *  - codex: `<sessions>/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl`; its first
 *    line is `{type:'session_meta', payload:{id, cwd, originator, source}}`.
 *    Interactive sessions are originator `codex-tui` with source `cli`;
 *    `codex exec` (the cross-check skill, scripts) is `codex_exec`. A resumed
 *    session goes on in its first file, so the current id's file may sit in
 *    an older day folder than the newest CODEX_DAY_DIRS.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { MetadataStore } from '../store/MetadataStore.js';
import { CONVERSATION_ID } from './shellResolver.js';
import { claudeProjectSlug } from './conversations.js';
import type { WorkInfo } from './workState.js';

/** A record written just before the spinner started (the prompt itself). */
export const SLACK_MS = 2000;
/** Newest codex day folders looked through for candidates. */
export const CODEX_DAY_DIRS = 7;
/** Longest codex first line read (it carries the base instructions). */
const META_MAX_BYTES = 1024 * 1024;

export interface ConversationTrackerDeps {
  store: Pick<MetadataStore, 'getSession' | 'listSessions' | 'setCliSessionId'>;
  claudeProjectsDir: () => string;
  codexSessionsDir: () => string;
  /** Work state of another tab (SessionManager.workInfo). */
  workInfo: (sid: string) => WorkInfo | null;
  /** The tab's CLI reports its own conversation id (SessionManager.isSignalled):
   *  its files are not looked through. Omitted in tests: none does. */
  signalled?: (sid: string) => boolean;
  /** The id of `sid` changed (the client re-reads the tab list). */
  onChanged: (sid: string) => void;
}

interface Found {
  /** Candidate ids written during the run. */
  ids: string[];
  /** The current id's record was written during the run. */
  currentTouched: boolean;
}

const CLAUDE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_FILE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export class ConversationTracker {
  /** Per tab, the follow-up running now (one at a time per tab). */
  private readonly chains = new Map<string, Promise<void>>();
  /** codex id → its rollout file, once found. */
  private readonly codexFiles = new Map<string, string>();

  /** Per tab, the run end followed last: an unfinished stop is told again,
   *  with the same `since`, when it becomes the finish. */
  private readonly followed = new Map<string, number>();

  constructor(private readonly deps: ConversationTrackerDeps) {}

  /** WorkStateTracker.onChange listener: every run that ended (done, input,
   *  or idle after a run too short to count as work). */
  onWork(sid: string, info: WorkInfo | null): void {
    if (!info) { this.followed.delete(sid); return; }
    if (info.state === 'working' || info.runMs === undefined) return;
    if (this.deps.signalled?.(sid) === true) return;
    if (info.state === 'done' && this.followed.get(sid) === info.since) return;
    this.followed.set(sid, info.since);
    const from = info.since - info.runMs - SLACK_MS;
    const prev = this.chains.get(sid) ?? Promise.resolve();
    const next = prev
      .then(() => this.follow(sid, from))
      .catch((err: unknown) => { console.error(`[ConversationTracker] sid=${sid}:`, (err as Error).message); });
    this.chains.set(sid, next);
    void next.then(() => { if (this.chains.get(sid) === next) this.chains.delete(sid); });
  }

  /** The rollout file of codex conversation `id` (read-only lookup for the
   *  context label): the one already mapped, else found in the day folders
   *  (a resumed conversation may sit in an old day). Null when not found. */
  async codexFileFor(id: string): Promise<string | null> {
    const key = id.toLowerCase();
    const known = this.codexFiles.get(key);
    if (known) return known;
    const days = await dayDirs(this.deps.codexSessionsDir());
    if (days === null) return null;
    const file = await findCodexFile(days, key);
    if (file) this.codexFiles.set(key, file);
    return file;
  }

  /** Resolves once every follow-up started so far has ended (tests). */
  async settled(): Promise<void> {
    while (this.chains.size > 0) await Promise.all([...this.chains.values()]);
  }

  private async follow(sid: string, from: number): Promise<void> {
    const row = this.deps.store.getSession(sid);
    if (!row || row.status !== 'running') return;
    const tool = row.tool;
    if ((tool !== 'claude' && tool !== 'codex') || (row.command ?? tool).toLowerCase() !== tool) return;
    const current = row.cliSessionId && CONVERSATION_ID.test(row.cliSessionId) ? row.cliSessionId : null;

    const found = tool === 'claude'
      ? await this.claudeFound(row.cwd, from, current)
      : await this.codexFound(row.cwd, from, current);
    if (found === null || found.currentTouched || found.ids.length === 0) return;

    const running = new Set<string>();
    const held = new Set<string>();
    let otherWriter = false;
    for (const status of ['running', 'orphaned'] as const) {
      for (const r of this.deps.store.listSessions(status)) {
        if (r.id === sid) continue;
        if (status === 'running' && !otherWriter && r.tool === tool
          && (r.command ?? r.tool).toLowerCase() === tool && sameFolder(r.cwd, row.cwd)
          && !(r.cliSessionId && found.ids.includes(r.cliSessionId))
          && this.workedSince(r.id, from)) {
          otherWriter = true;
        }
        if (!r.cliSessionId) continue;
        held.add(r.cliSessionId);
        if (status === 'running') running.add(r.cliSessionId);
      }
    }
    const rest = found.ids.filter((id) => !running.has(id));
    const next = !otherWriter && rest.length === 1 && !held.has(rest[0]!) ? rest[0]! : null;

    // The tab may have ended or changed while the folders were read.
    const now = this.deps.store.getSession(sid);
    if (!now || now.status !== 'running' || now.cliSessionId !== row.cliSessionId) return;
    if (next === current) return;
    console.log(`[ConversationTracker] sid=${sid} conversation ${next === null ? 'unsure, id cleared' : 'id updated'}`);
    this.deps.store.setCliSessionId(sid, next);
    this.deps.onChanged(sid);
  }

  /** `sid` worked (or may have) at some point since `from`. */
  private workedSince(sid: string, from: number): boolean {
    const info = this.deps.workInfo(sid);
    if (!info) return true;
    return info.state === 'working' || info.since >= from;
  }

  private async claudeFound(cwd: string, from: number, current: string | null): Promise<Found | null> {
    const dir = join(this.deps.claudeProjectsDir(), claudeProjectSlug(cwd));
    if (current && await writtenSince(join(dir, `${current}.jsonl`), from)) return { ids: [current], currentTouched: true };
    let names: string[];
    try { names = await readdir(dir); } catch { return null; }
    const ids: string[] = [];
    for (const name of names) {
      const id = CLAUDE_FILE.exec(name)?.[1];
      if (id && await writtenSince(join(dir, name), from)) ids.push(id.toLowerCase());
    }
    return { ids, currentTouched: false };
  }

  private async codexFound(cwd: string, from: number, current: string | null): Promise<Found | null> {
    const root = this.deps.codexSessionsDir();
    const known = current ? this.codexFiles.get(current) : undefined;
    if (known && await writtenSince(known, from)) return { ids: [current!], currentTouched: true };

    const days = await dayDirs(root);
    if (days === null) return null;
    const ids: string[] = [];
    let currentFile: string | null = null;
    for (const day of days.slice(-CODEX_DAY_DIRS)) {
      let names: string[];
      try { names = await readdir(day); } catch { continue; }
      for (const name of names) {
        const id = CODEX_FILE.exec(name)?.[1]?.toLowerCase();
        if (!id) continue;
        const file = join(day, name);
        if (id === current) {
          currentFile = file;
          this.codexFiles.set(id, file);
          if (await writtenSince(file, from)) return { ids: [id], currentTouched: true };
          continue;
        }
        if (!await writtenSince(file, from)) continue;
        const meta = await readCodexMeta(file);
        if (!meta || meta.id !== id || !isInteractive(meta) || !sameFolder(meta.cwd, cwd)) continue;
        this.codexFiles.set(id, file);
        ids.push(id);
      }
    }
    // A resumed conversation goes on in its first file, maybe older.
    if (current && !currentFile && !known) {
      currentFile = await findCodexFile(days, current);
      if (currentFile) {
        this.codexFiles.set(current, currentFile);
        if (await writtenSince(currentFile, from)) return { ids: [current], currentTouched: true };
      }
    }
    return { ids, currentTouched: false };
  }
}

async function writtenSince(file: string, from: number): Promise<boolean> {
  try { return (await stat(file)).mtimeMs >= from; } catch { return false; }
}

/** `<root>/YYYY/MM/DD` folders, oldest first; null when root can't be read
 *  ([] when it doesn't exist yet: codex never ran). */
async function dayDirs(root: string): Promise<string[] | null> {
  const sub = async (dir: string, re: RegExp): Promise<string[]> => {
    try { return (await readdir(dir)).filter((n) => re.test(n)).sort(); } catch { return []; }
  };
  try {
    await readdir(root);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  const out: string[] = [];
  for (const y of await sub(root, /^\d{4}$/)) {
    for (const m of await sub(join(root, y), /^\d{2}$/)) {
      for (const d of await sub(join(root, y, m), /^\d{2}$/)) out.push(join(root, y, m, d));
    }
  }
  return out;
}

async function findCodexFile(days: string[], id: string): Promise<string | null> {
  for (let i = days.length - 1; i >= 0; i--) {
    let names: string[];
    try { names = await readdir(days[i]!); } catch { continue; }
    const name = names.find((n) => CODEX_FILE.exec(n)?.[1]?.toLowerCase() === id);
    if (name) return join(days[i]!, name);
  }
  return null;
}

interface CodexMeta { id: string; cwd: string; originator: unknown; source: unknown }

/** The first line's session_meta, or null. Reads no further than it. */
export async function readCodexMeta(file: string): Promise<CodexMeta | null> {
  let fh;
  try {
    fh = await open(file, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      const part = buf.subarray(0, bytesRead);
      const nl = part.indexOf(0x0a);
      chunks.push(nl >= 0 ? part.subarray(0, nl) : part);
      total += bytesRead;
      if (nl >= 0) break;
      if (total >= META_MAX_BYTES) return null;
    }
    const first = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      type?: unknown; payload?: { id?: unknown; cwd?: unknown; originator?: unknown; source?: unknown };
    };
    const p = first.payload;
    if (first.type !== 'session_meta' || !p || typeof p.id !== 'string' || typeof p.cwd !== 'string') return null;
    return { id: p.id.toLowerCase(), cwd: p.cwd, originator: p.originator, source: p.source };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** codex's own terminal UI started from a terminal (not `codex exec`, not
 *  an editor extension, not a sub-agent). */
function isInteractive(meta: CodexMeta): boolean {
  return meta.originator === 'codex-tui' && (meta.source === undefined || meta.source === 'cli');
}

export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let s = p.replace(/\//g, '\\').replace(/^\\\\\?\\/, '');
    while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1);
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}
