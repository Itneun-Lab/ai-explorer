/**
 * The title a CLI gave a conversation, for the tab's 정보 (tooltip and window):
 * the tab's own name lives only in the app's database and never reaches the
 * CLI, so "find the session called X" can only match the CLI's title.
 *
 * Read only when asked (a hover or the 정보 window), never on a timer, and
 * cached by the file's mtime and size. Measured 2026-12-15 on Windows:
 *  - claude: `<projects>/<folder>/<id>.jsonl` holds lines
 *    `{"type":"agent-name","agentName":"…"}` and `{"type":"ai-title","aiTitle":"…"}`,
 *    each repeated dozens of times through the file: the LAST one counts, and
 *    agent-name (a name given to the conversation) beats ai-title (generated).
 *  - codex: `<CODEX_HOME>/session_index.jsonl`, a line per conversation
 *    `{"id":"…","thread_name":"…","updated_at":"…"}`; the last line of an id counts.
 *  - agy: no source, so no title.
 *
 * Big files are read backward from their end in chunks, stopping at the
 * first line that settles the answer (a claude record can be tens of MB).
 */
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { CONVERSATION_ID } from './shellResolver.js';
import { claudeProjectSlug, claudeProjectsDir, codexSessionIndexFile } from './conversations.js';

/** Longest title handed on (longer ones end in …). */
export const TITLE_MAX = 300;

export interface ScanLimits {
  /** Bytes read at a time when going backward through a file. */
  chunkBytes: number;
  /** Most bytes one lookup reads of a file (from its end). */
  maxBytes: number;
  /** A codex index up to this size is read whole and kept as a map; a bigger
   *  one is searched backward for the one id asked about. */
  wholeIndexBytes: number;
}

export const DEFAULT_LIMITS: ScanLimits = {
  chunkBytes: 1024 * 1024,
  maxBytes: 64 * 1024 * 1024,
  wholeIndexBytes: 1024 * 1024,
};

/** Cached files and lookups kept (oldest dropped first). */
const CACHE_MAX = 256;

/** One line of text for a tooltip or a row: whitespace and control
 *  characters folded away, cut to TITLE_MAX. '' when nothing is left. */
function clean(v: unknown): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX)}…` : s;
}

function parseObject(line: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(line);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ClaudeTitleLine { kind: 'agent' | 'ai'; title: string }

/**
 * One claude record line as a title line, or null. The line is parsed and
 * judged by its own top-level `type`: a conversation can quote these words,
 * so a text search alone would mistake it for a title. A line cut short fails
 * to parse. An empty title is no title.
 */
export function claudeTitleLine(line: string): ClaudeTitleLine | null {
  if (!line.includes('"agent-name"') && !line.includes('"ai-title"')) return null;
  const o = parseObject(line);
  if (!o) return null;
  if (o['type'] === 'agent-name') {
    const title = clean(o['agentName']);
    return title ? { kind: 'agent', title } : null;
  }
  if (o['type'] === 'ai-title') {
    const title = clean(o['aiTitle']);
    return title ? { kind: 'ai', title } : null;
  }
  return null;
}

export interface ClaudeTitleParts { agent: string | null; ai: string | null }

/** The last agent-name and the last ai-title in claude record text. */
export function claudeTitleParts(text: string): ClaudeTitleParts {
  const parts: ClaudeTitleParts = { agent: null, ai: null };
  for (const line of text.split('\n')) {
    const hit = claudeTitleLine(line);
    if (hit?.kind === 'agent') parts.agent = hit.title;
    else if (hit?.kind === 'ai') parts.ai = hit.title;
  }
  return parts;
}

/** claude record text → the conversation's title (agent-name over ai-title), or null. */
export function claudeTitleFromText(text: string): string | null {
  const p = claudeTitleParts(text);
  return p.agent ?? p.ai;
}

/** One codex index line's thread_name when its id is `key` (lower case). */
function codexLineTitle(line: string, key: string): string | null {
  const o = parseObject(line);
  if (!o || typeof o['id'] !== 'string' || o['id'].toLowerCase() !== key) return null;
  return clean(o['thread_name']) || null;
}

/** codex session_index.jsonl text → thread_name by id (lower case), the last
 *  line of each id winning. Lines that don't parse are skipped. */
export function codexTitlesFromIndex(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line.includes('thread_name')) continue;
    const o = parseObject(line);
    if (!o || typeof o['id'] !== 'string') continue;
    const t = clean(o['thread_name']);
    if (t) out.set(o['id'].toLowerCase(), t);
  }
  return out;
}

async function readInto(fh: FileHandle, buf: Buffer, start: number): Promise<void> {
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, start + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
}

/**
 * The lines of a file from its last to its first, read `chunkBytes` at a
 * time from the end, at most `maxBytes` in all (a line cut by that limit is
 * not given). The lines are those of `text.split('\n')`, last first. Lines are cut at the byte 0x0A, which never occurs inside a
 * multi-byte UTF-8 character, so a character split by a chunk edge is joined
 * again before the line is decoded. Each line is a view on a buffer, without
 * its newline (an empty one for an empty line). Breaking out of the loop
 * closes the file.
 */
export async function* readLinesBackward(path: string, opts: Pick<ScanLimits, 'chunkBytes' | 'maxBytes'>): AsyncGenerator<Buffer> {
  const fh = await open(path, 'r');
  try {
    let pos = (await fh.stat()).size;
    let budget = opts.maxBytes;
    /** The start of a line whose beginning is in an earlier chunk. */
    let carry: Buffer = Buffer.alloc(0);
    while (pos > 0 && budget > 0) {
      const len = Math.min(opts.chunkBytes, pos, budget);
      const start = pos - len;
      const chunk = Buffer.alloc(len);
      await readInto(fh, chunk, start);
      pos = start;
      budget -= len;
      const buf = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let lineEnd = buf.length;
      let nl = buf.lastIndexOf(0x0a);
      while (nl !== -1) {
        yield buf.subarray(nl + 1, lineEnd);
        lineEnd = nl;
        nl = nl === 0 ? -1 : buf.lastIndexOf(0x0a, nl - 1);
      }
      carry = Buffer.from(buf.subarray(0, lineEnd));
    }
    // The file's first line (an empty file has the one empty line, as split gives).
    if (pos === 0) yield carry;
  } finally {
    await fh.close();
  }
}

/** The title of a claude record: the first agent-name met going backward
 *  (the last in the file), else the first ai-title met (the last). The scan
 *  goes on past an ai-title to look for an agent-name. */
async function claudeTitleBackward(path: string, limits: ScanLimits): Promise<string | null> {
  let ai: string | null = null;
  for await (const raw of readLinesBackward(path, limits)) {
    if (!raw.includes('"agent-name"') && !(ai === null && raw.includes('"ai-title"'))) continue;
    const hit = claudeTitleLine(raw.toString('utf8'));
    if (!hit) continue;
    if (hit.kind === 'agent') return hit.title;
    ai ??= hit.title;
  }
  return ai;
}

/** The last thread_name of one id in a codex index (searched backward, so the
 *  scan ends at the id's last line). */
async function codexTitleBackward(path: string, key: string, limits: ScanLimits): Promise<string | null> {
  for await (const raw of readLinesBackward(path, limits)) {
    if (!raw.includes('thread_name')) continue;
    const text = raw.toString('utf8');
    if (!text.toLowerCase().includes(key)) continue;
    const t = codexLineTitle(text, key);
    if (t) return t;
  }
  return null;
}

export interface TitleDirs {
  claudeProjectsDir(): string;
  codexIndexFile(): string;
}

const ENV_DIRS: TitleDirs = {
  claudeProjectsDir: () => claudeProjectsDir(),
  codexIndexFile: () => codexSessionIndexFile(),
};

interface Stamp { mtimeMs: number; size: number }
const same = (a: Stamp, b: Stamp): boolean => a.mtimeMs === b.mtimeMs && a.size === b.size;

/** Keeps `map` to CACHE_MAX entries, dropping the oldest. */
function trim<K, V>(map: Map<K, V>): void {
  while (map.size > CACHE_MAX) map.delete(map.keys().next().value as K);
}

export class ConversationTitles {
  private readonly limits: ScanLimits;
  /** By record path: the title being read or read, for the file as stamped. */
  private readonly claude = new Map<string, { stamp: Stamp; title: Promise<string | null> }>();
  /** Where each conversation id's record was last found. */
  private readonly claudePaths = new Map<string, string>();
  private codex: {
    path: string;
    stamp: Stamp;
    /** A small index, read whole (shared by every lookup under way). */
    all: Promise<Map<string, string>> | null;
    /** A big index: the search for each id asked about. */
    byId: Map<string, Promise<string | null>>;
  } | null = null;

  constructor(private readonly dirs: TitleDirs = ENV_DIRS, limits: Partial<ScanLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /**
   * The CLI's title for conversation `id` of a `tool` tab started in `cwd`,
   * or null: no title, no such record, an unreadable file, or a tool without
   * a title source. Never throws.
   */
  async lookup(tool: string, id: string, cwd: string): Promise<string | null> {
    if (!CONVERSATION_ID.test(id)) return null;
    try {
      if (tool === 'claude') return await this.claudeTitle(id, cwd);
      if (tool === 'codex') return await this.codexTitle(id);
    } catch {
      /* unreadable: no title */
    }
    return null;
  }

  private async probe(path: string): Promise<{ path: string; stamp: Stamp } | null> {
    try {
      const st = await stat(path);
      return st.isFile() ? { path, stamp: { mtimeMs: st.mtimeMs, size: st.size } } : null;
    } catch {
      return null;
    }
  }

  /** The record's path with its stamp: where it was found before, then the
   *  tab folder's own project folder, then every other project folder (as
   *  claudeRecord does). */
  private async locateClaude(id: string, cwd: string): Promise<{ path: string; stamp: Stamp } | null> {
    const remembered = this.claudePaths.get(id);
    if (remembered) {
      const hit = await this.probe(remembered);
      if (hit) return hit;
      this.claudePaths.delete(id);
    }
    const root = this.dirs.claudeProjectsDir();
    const file = `${id}.jsonl`;
    const ownName = claudeProjectSlug(cwd);
    const found = async (hit: { path: string; stamp: Stamp }): Promise<{ path: string; stamp: Stamp }> => {
      this.claudePaths.delete(id);
      this.claudePaths.set(id, hit.path);
      trim(this.claudePaths);
      return hit;
    };
    const own = await this.probe(join(root, ownName, file));
    if (own) return found(own);
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return null;
    }
    for (const name of names) {
      if (name === ownName) continue;
      const hit = await this.probe(join(root, name, file));
      if (hit) return found(hit);
    }
    return null;
  }

  private async claudeTitle(id: string, cwd: string): Promise<string | null> {
    const at = await this.locateClaude(id, cwd);
    if (!at) return null;
    const cached = this.claude.get(at.path);
    if (cached && same(cached.stamp, at.stamp)) return cached.title;
    const title = claudeTitleBackward(at.path, this.limits);
    const entry = { stamp: at.stamp, title };
    this.claude.delete(at.path);
    this.claude.set(at.path, entry);
    trim(this.claude);
    try {
      return await title;
    } catch (err) {
      if (this.claude.get(at.path) === entry) this.claude.delete(at.path); // read again next time
      throw err;
    }
  }

  private async codexTitle(id: string): Promise<string | null> {
    const path = this.dirs.codexIndexFile();
    const st = await stat(path);
    const stamp: Stamp = { mtimeMs: st.mtimeMs, size: st.size };
    let c = this.codex;
    if (!c || c.path !== path || !same(c.stamp, stamp)) {
      c = { path, stamp, all: null, byId: new Map() };
      this.codex = c;
    }
    const key = id.toLowerCase();
    if (stamp.size <= this.limits.wholeIndexBytes) {
      const all = c.all ?? (c.all = this.readWholeIndex(path, stamp.size));
      try {
        return (await all).get(key) ?? null;
      } catch (err) {
        if (c.all === all) c.all = null; // read again next time
        throw err;
      }
    }
    let p = c.byId.get(key);
    if (!p) {
      p = codexTitleBackward(path, key, this.limits);
      c.byId.set(key, p);
      trim(c.byId);
    }
    const mine = p;
    try {
      return await mine;
    } catch (err) {
      if (c.byId.get(key) === mine) c.byId.delete(key);
      throw err;
    }
  }

  private async readWholeIndex(path: string, size: number): Promise<Map<string, string>> {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(size);
      await readInto(fh, buf, 0);
      return codexTitlesFromIndex(buf.toString('utf8'));
    } finally {
      await fh.close();
    }
  }
}
