import type { AgentRulesFileInfo as RulesFileInfo, AgentRulesDoc as RulesDoc } from '../../shared/api.js';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
export type { AgentRulesFileInfo as RulesFileInfo, AgentRulesDoc as RulesDoc } from '../../shared/api.js';

/**
 * Settings › 공통 지침: each CLI's global instruction file — the one that
 * applies to every project (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, …).
 *
 * The client never sends a path: it names a tool and a file id, and the path
 * is derived here on every request, so nothing outside these known files can
 * be read or written through this API.
 *
 * Writing is careful because these are the user's own files:
 *  - an untouched file is never written (the client only saves when dirty),
 *    and a saved file keeps its line endings and BOM;
 *  - a file that changed on disk since it was loaded is not overwritten
 *    (hash check → 'changed');
 *  - only UTF-8 text up to MAX_EDIT_BYTES is editable, anything else is
 *    open-only (a CP949 / UTF-16 file would be corrupted by a round trip);
 *  - the previous content is copied to the app's backup folder first;
 *  - a symlink or hard link is written through so the link survives
 *    (agy users link GEMINI.md and AGENTS.md together).
 * Listing and reading never create anything.
 */

/** Every CLI the app knows by name. skills.ts still needs 'opencode' (its
 *  one-time cleanup of old installs); the instruction-file API below does not. */
export type RulesTool = 'claude' | 'codex' | 'agy' | 'opencode';
export const RULES_TOOLS: readonly RulesTool[] = ['claude', 'codex', 'agy', 'opencode'];

/** The CLIs whose instruction files Settings › 공통 지침 shows and edits.
 *  OpenCode is retired: its files are neither listed nor addressable. */
export type InstructionTool = Exclude<RulesTool, 'opencode'>;
export const INSTRUCTION_TOOLS: readonly InstructionTool[] = ['claude', 'codex', 'agy'];

export interface RulesPaths {
  home: string;
  claudeDir: string;
  codexDir: string;
  geminiDir: string;
  /** Only skills.ts reads this (old OpenCode skill cleanup). */
  opencodeDir: string;
}

export function defaultRulesPaths(env: NodeJS.ProcessEnv = process.env): RulesPaths {
  const home = homedir();
  return {
    home,
    claudeDir: env['CLAUDE_CONFIG_DIR'] || join(home, '.claude'),
    codexDir: env['CODEX_HOME'] || join(home, '.codex'),
    geminiDir: join(home, '.gemini'),
    // opencode: xdg-basedir config (XDG_CONFIG_HOME or ~/.config, Windows too).
    opencodeDir: join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'opencode'),
  };
}

/** Files above this are open-only — instruction files are a few KB, and a
 *  huge textarea would make the settings screen crawl. */
export const MAX_EDIT_BYTES = 512 * 1024;
/** Backups kept per (tool, file id). */
export const BACKUP_KEEP = 20;

interface Candidate {
  id: string;
  path: string;
  /** Listed even when absent (each tool's main file). */
  always: boolean;
  /** Can be created by saving into it while absent. */
  creatable: boolean;
}

function candidates(tool: InstructionTool, paths: RulesPaths): Candidate[] {
  const main = (path: string): Candidate => ({ id: 'main', path, always: true, creatable: true });
  const other = (id: string, path: string): Candidate => ({ id, path, always: false, creatable: false });
  switch (tool) {
    case 'claude':
      return [main(join(paths.claudeDir, 'CLAUDE.md'))];
    case 'codex':
      // Codex reads AGENTS.override.md instead of AGENTS.md when it exists.
      return [main(join(paths.codexDir, 'AGENTS.md')), other('override', join(paths.codexDir, 'AGENTS.override.md'))];
    case 'agy':
      // Global rules: GEMINI.md / AGENTS.md in ~/.gemini and ~/.gemini/config
      // (all of them are loaded; GEMINI.md is shared with Gemini CLI).
      return [
        main(join(paths.geminiDir, 'GEMINI.md')),
        other('agents', join(paths.geminiDir, 'AGENTS.md')),
        other('config-gemini', join(paths.geminiDir, 'config', 'GEMINI.md')),
        other('config-agents', join(paths.geminiDir, 'config', 'AGENTS.md')),
      ];
  }
}

function statFile(path: string): { size: number; mtimeMs: number } | null {
  try {
    const s = statSync(path);
    return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch { return null; }
}

/** Every known instruction file for `tool`: the main one always, the rest
 *  only when present. Read-only. */
export function listRulesFiles(tool: InstructionTool, paths: RulesPaths = defaultRulesPaths()): RulesFileInfo[] {
  const rows: RulesFileInfo[] = [];
  for (const c of candidates(tool, paths)) {
    const st = statFile(c.path);
    if (!st && !c.always) continue;
    rows.push({ id: c.id, path: c.path, exists: !!st, size: st?.size ?? null, mtimeMs: st?.mtimeMs ?? null, active: !!st });
  }
  const byId = (id: string): RulesFileInfo | undefined => rows.find((r) => r.id === id);
  const mainRow = byId('main');
  if (tool === 'codex' && mainRow) {
    const ov = byId('override');
    // An empty override is skipped by codex, like an absent one.
    if (ov && (ov.size ?? 0) > 0) { mainRow.active = false; mainRow.shadowedBy = 'override'; }
    else if (ov) ov.active = false;
  }
  return rows;
}

export function listAllRulesFiles(paths: RulesPaths = defaultRulesPaths()): Record<InstructionTool, RulesFileInfo[]> {
  return Object.fromEntries(INSTRUCTION_TOOLS.map((t) => [t, listRulesFiles(t, paths)])) as Record<InstructionTool, RulesFileInfo[]>;
}

function findCandidate(tool: InstructionTool, id: string, paths: RulesPaths): Candidate | null {
  return candidates(tool, paths).find((c) => c.id === id) ?? null;
}

export type NotEditableReason = 'too-large' | 'not-utf8' | 'not-file';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function readBytes(path: string): Buffer | null {
  try { return readFileSync(path); } catch { return null; }
}

/** Decoded text without BOM, or null when the bytes are not valid UTF-8. */
function decodeUtf8(b: Buffer): { text: string; bom: boolean } | null {
  const bom = b.length >= 3 && b.subarray(0, 3).equals(BOM);
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bom ? b.subarray(3) : b), bom };
  } catch { return null; }
}

export function readRulesDoc(tool: InstructionTool, id: string, paths: RulesPaths = defaultRulesPaths()): RulesDoc | null {
  const c = findCandidate(tool, id, paths);
  if (!c) return null;
  const base = { path: c.path, creatable: false, size: null, mtimeMs: null } as const;
  let st;
  try { st = statSync(c.path); } catch {
    return { ...base, exists: false, content: null, hash: null, editable: c.creatable, creatable: c.creatable };
  }
  if (!st.isFile()) return { ...base, exists: true, content: null, hash: null, editable: false, reason: 'not-file' };
  const meta = { path: c.path, exists: true, creatable: false, size: st.size, mtimeMs: st.mtimeMs };
  if (st.size > MAX_EDIT_BYTES) return { ...meta, content: null, hash: null, editable: false, reason: 'too-large' };
  const bytes = readBytes(c.path);
  if (!bytes) return { ...meta, content: null, hash: null, editable: false, reason: 'not-file' };
  const dec = decodeUtf8(bytes);
  if (!dec) return { ...meta, content: null, hash: sha(bytes), editable: false, reason: 'not-utf8' };
  return { ...meta, content: dec.text.replace(/\r\n/g, '\n'), hash: sha(bytes), editable: true };
}

const stamp = (d: Date): string => {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
};

/** Copy `bytes` into `backupDir` and keep only the newest BACKUP_KEEP
 *  backups of this (tool, id). */
function backup(backupDir: string, tool: InstructionTool, id: string, path: string, bytes: Buffer, now: Date): void {
  mkdirSync(backupDir, { recursive: true });
  const prefix = `${tool}-${id}-`;
  writeFileSync(join(backupDir, `${prefix}${stamp(now)}-${basename(path)}`), bytes);
  const mine = readdirSync(backupDir).filter((n) => n.startsWith(prefix)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - BACKUP_KEEP))) {
    rmSync(join(backupDir, old), { force: true });
  }
}

/** Line ending of the file being replaced: CRLF when most breaks are CRLF. */
function eolOf(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > 0 && crlf >= lf ? '\r\n' : '\n';
}

export type SaveResult =
  | { ok: true; doc: RulesDoc }
  | { ok: false; error: 'unknown-file' | 'changed' | 'not-editable' | 'cannot-create' | 'too-large'; reason?: NotEditableReason };

export interface SaveOptions {
  paths?: RulesPaths;
  backupDir: string;
  now?: Date;
}

/**
 * Save `content` (LF text from the editor) into the file. `baseHash` is the
 * hash the editor loaded (null = the file was absent then); a mismatch with
 * what is on disk now returns 'changed' and nothing is written.
 */
export function saveRulesDoc(
  tool: InstructionTool, id: string, content: string, baseHash: string | null, opts: SaveOptions,
): SaveResult {
  const paths = opts.paths ?? defaultRulesPaths();
  const now = opts.now ?? new Date();
  const c = findCandidate(tool, id, paths);
  if (!c) return { ok: false, error: 'unknown-file' };
  const text = content.replace(/\r\n/g, '\n');
  if (Buffer.byteLength(text, 'utf8') > MAX_EDIT_BYTES) return { ok: false, error: 'too-large' };

  const cur = readRulesDoc(tool, id, paths);
  if (!cur) return { ok: false, error: 'unknown-file' };
  if (cur.hash !== baseHash) return { ok: false, error: 'changed' };

  if (!cur.exists) {
    if (!c.creatable) return { ok: false, error: 'cannot-create' };
    // Saving an empty editor over an absent file is a no-op, not a new file.
    if (text.trim() === '') return { ok: true, doc: cur };
    mkdirSync(dirname(c.path), { recursive: true });
    const tmp = `${c.path}.aie-tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, c.path);
    return { ok: true, doc: readRulesDoc(tool, id, paths)! };
  }

  if (!cur.editable) return { ok: false, error: 'not-editable', ...(cur.reason ? { reason: cur.reason } : {}) };
  const oldBytes = readBytes(c.path);
  const old = oldBytes ? decodeUtf8(oldBytes) : null;
  if (!oldBytes || !old) return { ok: false, error: 'not-editable', reason: 'not-utf8' };

  const eol = eolOf(old.text);
  const body = Buffer.from(eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text, 'utf8');
  const bytes = old.bom ? Buffer.concat([BOM, body]) : body;
  if (bytes.equals(oldBytes)) return { ok: true, doc: cur };

  backup(opts.backupDir, tool, id, c.path, oldBytes, now);

  // Keep symlinks / hard links intact: rename would replace the link with a
  // plain file. Plain files get temp + rename so a crash never leaves half
  // a file; if rename is refused (an editor holding the file), write through.
  let linked = false;
  try {
    const l = lstatSync(c.path);
    linked = l.isSymbolicLink() || l.nlink > 1;
  } catch { /* stat failed — fall back to writing through */ linked = true; }
  if (linked) {
    writeFileSync(c.path, bytes);
  } else {
    const tmp = `${c.path}.aie-tmp`;
    writeFileSync(tmp, bytes);
    try { renameSync(tmp, c.path); } catch {
      rmSync(tmp, { force: true });
      writeFileSync(c.path, bytes);
    }
  }
  return { ok: true, doc: readRulesDoc(tool, id, paths)! };
}

/** Path for the open/reveal actions; null for an unknown id. */
export function rulesFilePath(tool: InstructionTool, id: string, paths: RulesPaths = defaultRulesPaths()): string | null {
  return findCandidate(tool, id, paths)?.path ?? null;
}
