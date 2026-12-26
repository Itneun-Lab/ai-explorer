/**
 * Context size of each claude/codex tab's conversation, for the label in the
 * tab bar. READ ONLY: it looks at the end of the CLI's own conversation file
 * and never writes in the user's CLI folders.
 *
 *  - claude: `<projects>/<folder name>/<cliSessionId>.jsonl`. The last
 *    `assistant` line (not a sub-agent's, not synthetic) has
 *    `message.usage`; used = input + cache_read + cache_creation tokens of
 *    that last response. The window isn't in the file: 200k, or 1M when the
 *    model name says `[1m]` or the use already passed 200k.
 *  - codex: the last `token_count` event with an `info`; used =
 *    last_token_usage.input_tokens + output_tokens (input includes the
 *    cached part), window = info.model_context_window.
 *  - agy: no file is read; its signals (SessionManager.agyContext) carry
 *    `context_window.used_percentage` and the window size: used = percentage of
 *    the window. Nothing for an agy tab that has not signalled.
 *  - shell tabs: nothing.
 *
 * Every CONTEXT_SCAN_MS the files' mtime/size are looked at; only a changed
 * file has its last CONTEXT_TAIL_BYTES read. Memory only.
 */
import type { ContextItem } from '../../shared/api.js';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionRow } from '../types/session.js';
import type { SessionManager } from './SessionManager.js';
import { CONVERSATION_ID } from './shellResolver.js';
import { claudeProjectSlug } from './conversations.js';
export type { ContextItem } from '../../shared/api.js';

export const CONTEXT_SCAN_MS = 5_000;
/** How much of the file's end is read. */
export const CONTEXT_TAIL_BYTES = 256 * 1024;
/** Longest wait before looking again for a codex file that wasn't found. */
const CODEX_LOOKUP_RETRY_MS = 30_000;

export const CLAUDE_WINDOW_1M = 1_000_000;

export interface ContextUse {
  used: number;
  /** Null when the file doesn't say (codex without model_context_window). */
  window: number | null;
}

export interface ContextMonitorDeps {
  sm: Pick<SessionManager, 'onWorkState'>;
  /** Tabs that are running now (production: the store's running rows). */
  running: () => Array<Pick<SessionRow, 'id' | 'tool' | 'cwd' | 'command' | 'cliSessionId'>>;
  claudeProjectsDir: () => string;
  /** codex conversation id → its rollout file (ConversationTracker.codexFileFor). */
  codexFile: (cliSessionId: string) => Promise<string | null>;
  /** agy tab → its context window from its last signal (SessionManager.agyContext). */
  agyContext?: (id: string) => { used: number; window: number; at: number } | null;
  now: () => number;
  intervalMs?: number;
  tailBytes?: number;
}

interface Entry {
  /** The conversation the file is of. */
  cli: string;
  file: string;
  mtimeMs: number;
  size: number;
  item: ContextItem | null;
}

export class ContextMonitor {
  private readonly entries = new Map<string, Entry>();
  /** codex tabs whose conversation's file wasn't found: when to look again. */
  private readonly lookupAt = new Map<string, { cli: string; at: number }>();
  private readonly listeners = new Set<(item: ContextItem) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private offWork: (() => void) | null = null;
  /** Scans run one after another. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ContextMonitorDeps) {}

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => { void this.scan(); }, this.deps.intervalMs ?? CONTEXT_SCAN_MS);
    this.timer.unref?.();
    // The CLI has just written its answer when the work state ends.
    this.offWork = this.deps.sm.onWorkState((id, info) => {
      if (info !== null && info.state === 'working') return;
      void this.scan(id);
    });
  }

  stop(): void {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    this.offWork?.();
    this.offWork = null;
  }

  /** Every tab with a value, for a client that just connected. */
  snapshot(): ContextItem[] {
    const out: ContextItem[] = [];
    for (const e of this.entries.values()) if (e.item) out.push({ ...e.item });
    return out;
  }

  /** A tab's value appeared, changed, or went away (`used: null`). */
  onChange(cb: (item: ContextItem) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** One pass over every tab, or over `only` (resolves when it is done).
   *  Exceptions are isolated: a bad tab or tick never stops it. */
  scan(only?: string): Promise<void> {
    const next = this.queue.then(() => this.pass(only)).catch((err: unknown) => {
      console.error('[ContextMonitor] scan failed:', (err as Error).message);
    });
    this.queue = next;
    return next;
  }

  private async pass(only: string | undefined): Promise<void> {
    const rows = this.deps.running().filter((r) => isAi(r) || isAgy(r));
    const live = new Set(rows.map((r) => r.id));
    for (const r of rows) {
      if (only !== undefined && r.id !== only) continue;
      try { await this.one(r); } catch { /* skipped until the next pass */ }
    }
    if (only === undefined) {
      for (const id of [...this.entries.keys()]) if (!live.has(id)) this.drop(id);
      for (const id of [...this.lookupAt.keys()]) if (!live.has(id)) this.lookupAt.delete(id);
    }
  }

  /** agy: the value its last signal gave (no file to read). */
  private agyOne(id: string): void {
    const c = this.deps.agyContext?.(id) ?? null;
    if (!c) { this.drop(id); return; }
    const prev = this.entries.get(id);
    const item: ContextItem = { id, used: c.used, window: c.window, at: c.at };
    this.entries.set(id, { cli: '', file: '', mtimeMs: c.at, size: 0, item });
    if (!prev?.item || prev.item.used !== item.used || prev.item.window !== item.window) this.emit(item);
  }

  private async one(r: Pick<SessionRow, 'id' | 'tool' | 'cwd' | 'cliSessionId'>): Promise<void> {
    if ((r.tool as string) === 'agy') { this.agyOne(r.id); return; }
    const cli = r.cliSessionId;
    if (!cli || !CONVERSATION_ID.test(cli)) { this.drop(r.id); return; }
    const file = r.tool === 'claude'
      ? join(this.deps.claudeProjectsDir(), claudeProjectSlug(r.cwd), `${cli}.jsonl`)
      : await this.codexPath(r.id, cli);
    if (file === null) { this.drop(r.id); return; }

    let st;
    try { st = await stat(file); } catch { this.drop(r.id); return; }
    const prev = this.entries.get(r.id);
    if (prev && prev.file === file && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return;

    const tail = await readTail(file, this.deps.tailBytes ?? CONTEXT_TAIL_BYTES);
    const use = tail === null ? null : r.tool === 'claude' ? parseClaudeTail(tail) : parseCodexTail(tail);
    // A changed file without a usable line (the tail is all other lines)
    // keeps the last value of the same file.
    const item: ContextItem | null = use
      ? { id: r.id, used: use.used, window: use.window, at: st.mtimeMs }
      : prev && prev.file === file ? prev.item : null;
    this.entries.set(r.id, { cli, file, mtimeMs: st.mtimeMs, size: st.size, item });
    const before = prev && prev.file === file ? prev.item : null;
    if (item && (!before || before.used !== item.used || before.window !== item.window)) this.emit(item);
    else if (!item && prev?.item) this.emit(removed(r.id));
  }

  private async codexPath(id: string, cli: string): Promise<string | null> {
    // Only for the same conversation: /new and /resume move the tab to another.
    const known = this.entries.get(id);
    if (known && known.cli === cli) return known.file;
    const now = this.deps.now();
    const wait = this.lookupAt.get(id);
    if (wait && wait.cli === cli && now < wait.at) return null;
    let file: string | null = null;
    try { file = await this.deps.codexFile(cli); } catch { file = null; }
    if (file === null) this.lookupAt.set(id, { cli, at: now + CODEX_LOOKUP_RETRY_MS });
    else this.lookupAt.delete(id);
    return file;
  }

  private drop(id: string): void {
    const prev = this.entries.get(id);
    this.entries.delete(id);
    if (prev?.item) this.emit(removed(id));
  }

  private emit(item: ContextItem): void {
    for (const cb of this.listeners) {
      try { cb({ ...item }); } catch (err) { console.error('[ContextMonitor] listener threw:', err); }
    }
  }
}

function removed(id: string): ContextItem {
  return { id, used: null, window: null, at: 0 };
}

function isAgy(r: Pick<SessionRow, 'tool' | 'command'>): boolean {
  return (r.tool as string) === 'agy' && (r.command ?? r.tool).toLowerCase() === 'agy';
}

function isAi(r: Pick<SessionRow, 'tool' | 'command'>): boolean {
  return (r.tool === 'claude' || r.tool === 'codex') && (r.command ?? r.tool).toLowerCase() === r.tool;
}

/** The last `bytes` of `file` as text, without the partial first line when
 *  the file is longer. Null when it can't be read. */
export async function readTail(file: string, bytes: number = CONTEXT_TAIL_BYTES): Promise<string | null> {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    let text = buf.subarray(0, got).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl < 0 ? '' : text.slice(nl + 1);
    }
    return text;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Last usable assistant line of claude's conversation text, or null. */
export function parseClaudeTail(text: string): ContextUse | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"usage"')) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { continue; }
    if (typeof o !== 'object' || o === null) continue;
    const rec = o as { type?: unknown; isSidechain?: unknown; message?: { model?: unknown; usage?: Record<string, unknown> } };
    if (rec.type !== 'assistant' || rec.isSidechain === true) continue;
    const m = rec.message;
    if (!m || typeof m !== 'object' || m.model === '<synthetic>' || !m.usage || typeof m.usage !== 'object') continue;
    const used = num(m.usage['input_tokens']) + num(m.usage['cache_read_input_tokens']) + num(m.usage['cache_creation_input_tokens']);
    if (used <= 0) continue;
    // The file has no window size, and it differs by model and plan (a
    // guessed 200k would show a full tab that still has room): only the
    // explicit 1M variant is known.
    const big = typeof m.model === 'string' && m.model.includes('[1m]');
    return { used, window: big ? CLAUDE_WINDOW_1M : null };
  }
  return null;
}

/** Last `token_count` with an `info` in codex's rollout text, or null. */
export function parseCodexTail(text: string): ContextUse | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('token_count')) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { continue; }
    if (typeof o !== 'object' || o === null) continue;
    const p = (o as { payload?: { type?: unknown; info?: { last_token_usage?: Record<string, unknown>; model_context_window?: unknown } | null } }).payload;
    if (!p || typeof p !== 'object' || p.type !== 'token_count' || !p.info || typeof p.info !== 'object') continue;
    const last = p.info.last_token_usage;
    if (!last || typeof last !== 'object') continue;
    const used = num(last['input_tokens']) + num(last['output_tokens']);
    if (used <= 0) continue;
    const w = p.info.model_context_window;
    return { used, window: typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null };
  }
  return null;
}
