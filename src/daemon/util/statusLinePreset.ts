import type { StatusLineTool, StatusLineState, StatusLineInfo } from '../../shared/api.js';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { AGY_STATUSLINE_PS1, CLAUDE_STATUSLINE_PS1, CODEX_STATUS_LINE } from './statusLineScripts.js';
export type { StatusLineTool, StatusLineState, StatusLineInfo } from '../../shared/api.js';

export { AGY_STATUSLINE_PS1, CLAUDE_STATUSLINE_PS1, CODEX_STATUS_LINE };

/**
 * The status-line setup the user built on their main PC (2026-11-18), as a
 * one-click preset for other PCs (Settings › CLI 설정 › 상태줄 프리셋).
 *
 *  - claude / agy: a `statusLine` command in settings.json that runs a
 *    statusline.ps1 next to it.
 *  - codex: `[tui] status_line` items + colors in config.toml.
 *
 * Only the status-line keys are touched; every other setting is kept.
 * The first apply records what those keys (and the script file) were in
 * `.aie-statusline-original.json`, and revert puts back exactly that —
 * only those keys, so settings changed in between (agy keeps adding
 * trustedWorkspaces) survive. Each write also leaves a timestamped full
 * backup as a last resort (the newest BACKUP_KEEP per file are kept; revert
 * does not read them, it uses the record above).
 */

export const STATUS_LINE_TOOLS: readonly StatusLineTool[] = ['claude', 'codex', 'agy'];

export interface PresetPaths {
  claudeDir: string;
  codexDir: string;
  agyDir: string;
}

export function defaultPaths(env: NodeJS.ProcessEnv = process.env): PresetPaths {
  return {
    claudeDir: env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude'),
    codexDir: env['CODEX_HOME'] || join(homedir(), '.codex'),
    agyDir: join(homedir(), '.gemini', 'antigravity-cli'),
  };
}

const ORIGINAL = '.aie-statusline-original.json';

/** File text, or null when the file does not exist. Any other failure (a
 *  locked or unreadable file) throws: taking it for "no file" would replace
 *  the user's whole settings with only the status line, and skip the backup. */
const read = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
};

const stamp = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** `<path>.aie-bak-<time>`, or with `-2`, `-3`… when that name is taken: the
 *  time has 1-second resolution, and an apply and a revert in the same
 *  second would otherwise overwrite the backup of the original. */
function backupPath(path: string, now: Date): string {
  const base = `${path}.aie-bak-${stamp(now)}`;
  if (!existsSync(base)) return base;
  for (let n = 2; ; n++) {
    const p = `${base}-${n}`;
    if (!existsSync(p)) return p;
  }
}

/** How many of our backups of one file stay. */
const BACKUP_KEEP = 10;

/** Delete all but the newest BACKUP_KEEP `<path>.aie-bak-<time>[-n]` files.
 *  Only names of exactly that form, only plain files. Never throws: a backup
 *  that stays is harmless, a failed apply is not. */
function pruneBackups(path: string): void {
  try {
    const prefix = `${basename(path)}.aie-bak-`;
    const form = /^(\d{8}-\d{6})(?:-(\d+))?$/;
    const found: { name: string; at: string; n: number }[] = [];
    for (const name of readdirSync(dirname(path))) {
      if (!name.startsWith(prefix)) continue;
      const m = form.exec(name.slice(prefix.length));
      if (m) found.push({ name, at: m[1] as string, n: m[2] ? Number(m[2]) : 1 });
    }
    found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.n - b.n));
    for (const old of found.slice(0, Math.max(0, found.length - BACKUP_KEEP))) {
      try {
        const full = join(dirname(path), old.name);
        if (lstatSync(full).isFile()) rmSync(full, { force: true });
      } catch { /* keep it */ }
    }
  } catch { /* keep them all */ }
}

/** A temp name of its own: another process or an earlier crash cannot clash. */
const tempName = (path: string): string => `${path}.aie-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;

/** A symbolic link, or a file with another name too (hard link). */
function isLinked(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isSymbolicLink() || st.nlink > 1;
  } catch {
    return false;
  }
}

/** Write `text` to `path`, keeping the old content as `<path>.aie-bak-<time>`
 *  when it differs. Temp file + rename so a crash never leaves half a file —
 *  except for a link (settings kept in a dotfiles folder), which the rename
 *  would replace by a plain file: that is written in place. */
function writeWithBackup(path: string, text: string, now: Date): void {
  const old = read(path);
  if (old === text) return;
  if (old !== null) {
    writeFileSync(backupPath(path, now), old);
    pruneBackups(path);
  }
  if (old !== null && isLinked(path)) {
    writeFileSync(path, text);
    return;
  }
  const tmp = tempName(path);
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* it is the failure being reported */ }
    throw err;
  }
}

function removeWithBackup(path: string, now: Date): void {
  const old = read(path);
  if (old === null) return;
  writeFileSync(backupPath(path, now), old);
  pruneBackups(path);
  rmSync(path, { force: true });
}

/** pwsh 7 when installed, else the Windows PowerShell every PC has.
 *  -ExecutionPolicy Bypass: client Windows defaults to Restricted for -File. */
export function psCommand(scriptPath: string, hasPwsh: boolean): string {
  const p = scriptPath.replace(/\\/g, '/');
  const file = p.includes(' ') ? `"${p}"` : p;
  return `${hasPwsh ? 'pwsh' : 'powershell'} -NoProfile -ExecutionPolicy Bypass -File ${file}`;
}

// ── claude / agy: settings.json + statusline.ps1 ─────────────────────────

interface JsonSpec {
  dir: string;
  script: string;
  statusLine: (command: string) => Record<string, unknown>;
}

interface JsonOriginal {
  /** settings.json `statusLine` before the first apply; null = absent. */
  statusLine: unknown;
  /** statusline.ps1 before the first apply; null = absent. */
  script: string | null;
}

function jsonSpec(tool: 'claude' | 'agy', paths: PresetPaths): JsonSpec {
  return tool === 'claude'
    ? { dir: paths.claudeDir, script: CLAUDE_STATUSLINE_PS1, statusLine: (command) => ({ type: 'command', command }) }
    : {
      dir: paths.agyDir,
      script: AGY_STATUSLINE_PS1,
      statusLine: (command) => ({ type: 'command', command, enabled: true, stack_with_default: true }),
    };
}

/** Parsed settings.json; {} when absent. Throws on a file we can't parse
 *  so it is never replaced. */
function readSettings(dir: string): Record<string, unknown> {
  const raw = read(join(dir, 'settings.json'));
  if (raw === null || !raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json is not an object');
  return parsed as Record<string, unknown>;
}

const writeSettings = (dir: string, s: Record<string, unknown>, now: Date): void =>
  writeWithBackup(join(dir, 'settings.json'), `${JSON.stringify(s, null, 2)}\n`, now);

/** Equal apart from line endings and trailing whitespace. */
const sameText = (a: string | null, b: string): boolean =>
  a !== null && a.replace(/\r\n/g, '\n').trimEnd() === b.replace(/\r\n/g, '\n').trimEnd();

function jsonState(spec: JsonSpec): StatusLineState {
  try {
    const cmd = (readSettings(spec.dir)['statusLine'] as { command?: unknown } | undefined)?.command;
    if (typeof cmd !== 'string' || !cmd.trim()) return 'none';
    const script = join(spec.dir, 'statusline.ps1').replace(/\\/g, '/').toLowerCase();
    const pointsAtOurs = cmd.replace(/\\/g, '/').toLowerCase().includes(script);
    const sameScript = sameText(read(join(spec.dir, 'statusline.ps1')), spec.script);
    return pointsAtOurs && sameScript ? 'applied' : 'other';
  } catch {
    return 'other'; // unreadable: shown as someone else's, never replaced blindly
  }
}

function jsonApply(spec: JsonSpec, hasPwsh: boolean, now: Date): void {
  const settings = readSettings(spec.dir);
  const scriptPath = join(spec.dir, 'statusline.ps1');
  const scriptBefore = read(scriptPath);
  mkdirSync(spec.dir, { recursive: true });
  const origPath = join(spec.dir, ORIGINAL);
  const recorded = recordOriginal(origPath, (): JsonOriginal => (
    { statusLine: settings['statusLine'] ?? null, script: scriptBefore }
  ));
  let scriptReplaced = false;
  try {
    writeWithBackup(scriptPath, spec.script, now);
    scriptReplaced = true;
    settings['statusLine'] = spec.statusLine(psCommand(scriptPath, hasPwsh));
    writeSettings(spec.dir, settings, now);
  } catch (err) {
    // The settings save failed after the script was replaced: put the user's
    // script back. The record is dropped only once nothing is left changed;
    // otherwise it is what 원래대로 brings the script back from.
    if (!scriptReplaced || putBack(scriptPath, scriptBefore)) forgetOriginal(origPath, recorded);
    throw err;
  }
}

/** Return a file to what it held before (null: it did not exist). */
function putBack(path: string, content: string | null): boolean {
  try {
    if (content === null) rmSync(path, { force: true });
    else writeFileSync(path, content);
    return true;
  } catch {
    return false;
  }
}

/** Record what was there before the first apply (what revert puts back).
 *  Returns whether this call wrote the record. */
function recordOriginal(origPath: string, make: () => unknown): boolean {
  if (existsSync(origPath)) return false;
  writeFileSync(origPath, JSON.stringify(make(), null, 2));
  return true;
}

/** An apply that failed after recording: drop the record again, so a later
 *  revert never "restores" a state that was never replaced. */
function forgetOriginal(origPath: string, recorded: boolean): void {
  if (!recorded) return;
  try { rmSync(origPath, { force: true }); } catch { /* the apply failure is what gets reported */ }
}

function jsonRevert(spec: JsonSpec, now: Date): void {
  const origPath = join(spec.dir, ORIGINAL);
  const raw = read(origPath);
  if (raw === null) throw new Error('되돌릴 원래 설정 기록이 없습니다');
  const orig = JSON.parse(raw) as JsonOriginal;
  const settings = readSettings(spec.dir);
  if (orig.statusLine === null || orig.statusLine === undefined) delete settings['statusLine'];
  else settings['statusLine'] = orig.statusLine;
  writeSettings(spec.dir, settings, now);
  const scriptPath = join(spec.dir, 'statusline.ps1');
  if (orig.script === null) removeWithBackup(scriptPath, now);
  else writeWithBackup(scriptPath, orig.script, now);
  rmSync(origPath, { force: true });
}

// ── codex: config.toml [tui] ─────────────────────────────────────────────

const CODEX_KEYS = ['status_line', 'status_line_use_colors'];
const CODEX_LINES = [
  `status_line = [${CODEX_STATUS_LINE.map((s) => `"${s}"`).join(', ')}]`,
  'status_line_use_colors = true',
];

const isHeader = (line: string): boolean => /^\s*\[/.test(line);

const TOML_ESCAPES: Record<string, string> = {
  b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\',
};

/** The first key of a TOML key path at the start of `s`, decoded: bare,
 *  "basic" (with escapes: `"t\u0075i"` is `tui`) or 'literal'. null when
 *  there is none or it can't be read. */
function firstKey(s: string): { key: string; quoted: boolean; rest: string } | null {
  const t = s.replace(/^\s+/, '');
  const bare = /^[A-Za-z0-9_-]+/.exec(t);
  if (bare) return { key: bare[0], quoted: false, rest: t.slice(bare[0].length) };
  if (t.startsWith("'")) {
    const end = t.indexOf("'", 1);
    return end < 0 ? null : { key: t.slice(1, end), quoted: true, rest: t.slice(end + 1) };
  }
  if (!t.startsWith('"')) return null;
  let key = '';
  for (let i = 1; i < t.length;) {
    const c = t[i] as string;
    if (c === '"') return { key, quoted: true, rest: t.slice(i + 1) };
    if (c !== '\\') { key += c; i++; continue; }
    const e = t[i + 1] ?? '';
    if (e === 'u' || e === 'U') {
      const hex = t.slice(i + 2, i + 2 + (e === 'u' ? 4 : 8));
      const cp = /^[0-9A-Fa-f]+$/.test(hex) && hex.length === (e === 'u' ? 4 : 8) ? parseInt(hex, 16) : NaN;
      if (!(cp <= 0x10ffff)) return null;
      key += String.fromCodePoint(cp);
      i += 2 + hex.length;
      continue;
    }
    const plain = TOML_ESCAPES[e];
    if (plain === undefined) return null;
    key += plain;
    i += 2;
  }
  return null;
}

/** `["tui"]`, `[ 'tui'.x ]`, `["t\u0075i"]`, `[[tui]]`: a header naming the
 *  tui table that isn't the plain `[tui]` this file edits. */
function isOddTuiHeader(line: string): boolean {
  const m = /^\s*\[(\[?)/.exec(line);
  if (!m) return false;
  const k = firstKey(line.slice(m[0].length));
  if (!k || k.key !== 'tui') return false;
  // [[tui]] makes tui itself an array of tables; [[tui.x]] is an array
  // inside the one tui table, as fine as [tui.x].
  if (m[1]) return /^\s*\]/.test(k.rest) || (k.quoted && /^\s*\./.test(k.rest));
  return k.quoted && /^\s*[\].]/.test(k.rest);
}

/** `tui.status_line = …`, `tui = { … }`, `"tui".x = …`: tui set at the top
 *  level without a [tui] header. */
function isTopLevelTui(line: string): boolean {
  const k = firstKey(line);
  return !!k && k.key === 'tui' && /^\s*[.=]/.test(k.rest);
}

/** `"status_line" = …` inside [tui]: one of our keys, quoted. */
function isQuotedCodexKey(line: string): boolean {
  const k = firstKey(line);
  return !!k && k.quoted && CODEX_KEYS.includes(k.key) && /^\s*=/.test(k.rest);
}

const isTuiHeader = (line: string): boolean => /^\s*\[\s*tui\s*\]\s*(#.*)?$/.test(line);
const keyOf = (line: string): string | null => /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1] ?? null;

interface TuiSplit {
  lines: string[];
  nl: string;
  /** Index of the [tui] header, or -1. */
  start: number;
  /** Index just past the [tui] table. */
  end: number;
  /** The status-line key lines inside [tui] (multi-line arrays kept whole). */
  ours: string[];
  /** Everything else inside [tui]. */
  rest: string[];
}

function splitTui(toml: string): TuiSplit {
  const nl = toml.includes('\r\n') ? '\r\n' : '\n';
  const lines = toml.length ? toml.split(/\r?\n/) : [];
  const start = lines.findIndex(isTuiHeader);
  if (start < 0) return { lines, nl, start, end: -1, ours: [], rest: [] };
  let end = start + 1;
  while (end < lines.length && !isHeader(lines[end] as string)) end++;
  const ours: string[] = [];
  const rest: string[] = [];
  for (let i = start + 1; i < end; i++) {
    const line = lines[i] as string;
    const k = keyOf(line);
    if (!k || !CODEX_KEYS.includes(k)) { rest.push(line); continue; }
    ours.push(line);
    // A multi-line `status_line = [` array continues to its closing `]`.
    if (/=\s*\[[^\]]*$/.test(line)) {
      while (i < end - 1 && !/\]/.test(lines[i] as string)) { i++; ours.push(lines[i] as string); }
    }
  }
  return { lines, nl, start, end, ours, rest };
}

/** Put `keyLines` into `[tui]` in place of any status-line keys there,
 *  creating the table when needed (dropping it again when it would be left
 *  empty and `keyLines` is empty). Every other line is kept. */
export function withCodexTuiKeys(toml: string, keyLines: readonly string[]): string {
  const t = splitTui(toml);
  if (t.start < 0) {
    if (keyLines.length === 0) return toml;
    const lines = [...t.lines];
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length) lines.push('');
    return [...lines, '[tui]', ...keyLines, ''].join(t.nl);
  }
  return [...t.lines.slice(0, t.start + 1), ...keyLines, ...t.rest, ...t.lines.slice(t.end)].join(t.nl);
}

export const withCodexStatusLine = (toml: string): string => withCodexTuiKeys(toml, CODEX_LINES);

/** A `tui` this line-based editing can't see: a dotted or inline `tui` at
 *  the top level, a quoted `["tui"]` header, a second [tui], or a quoted
 *  status-line key inside it. Adding a [tui] table or key beside one makes
 *  config.toml invalid TOML, and codex then refuses to start — so such a
 *  file is shown as someone else's ('other') and never written. */
export function hasUnrecognizedCodexTui(toml: string): boolean {
  const t = splitTui(toml);
  let topLevel = true;
  let tuiHeaders = 0;
  for (const line of t.lines) {
    if (isHeader(line)) {
      topLevel = false;
      if (isOddTuiHeader(line)) return true;
      if (isTuiHeader(line)) tuiHeaders++;
    } else if (topLevel && isTopLevelTui(line)) {
      return true;
    }
  }
  if (tuiHeaders > 1) return true;
  return t.start >= 0 && t.lines.slice(t.start + 1, t.end).some(isQuotedCodexKey);
}

interface CodexOriginal {
  /** status-line key lines inside [tui] before the first apply. */
  lines: string[];
  /** Whether a [tui] table existed at all. */
  hadTui: boolean;
}

function codexState(dir: string): StatusLineState {
  let t: ReturnType<typeof splitTui>;
  try {
    const toml = read(join(dir, 'config.toml')) ?? '';
    if (hasUnrecognizedCodexTui(toml)) return 'other';
    t = splitTui(toml);
  } catch { return 'other'; }
  if (!t.ours.some((l) => keyOf(l) === 'status_line')) return 'none';
  const trimmed = t.ours.map((l) => l.trim());
  return CODEX_LINES.every((l) => trimmed.includes(l)) ? 'applied' : 'other';
}

function codexApply(dir: string, now: Date): void {
  const path = join(dir, 'config.toml');
  const toml = read(path) ?? '';
  if (hasUnrecognizedCodexTui(toml)) {
    throw new Error('config.toml의 tui 설정이 앱이 고칠 수 없는 형식(점 표기·인라인 표·따옴표 이름 등)이라 바꾸지 않았습니다. 직접 편집해 주세요');
  }
  mkdirSync(dir, { recursive: true });
  const origPath = join(dir, ORIGINAL);
  const recorded = recordOriginal(origPath, (): CodexOriginal => {
    const t = splitTui(toml);
    return { lines: t.ours, hadTui: t.start >= 0 };
  });
  try {
    writeWithBackup(path, withCodexStatusLine(toml), now);
  } catch (err) {
    forgetOriginal(origPath, recorded);
    throw err;
  }
}

function codexRevert(dir: string, now: Date): void {
  const origPath = join(dir, ORIGINAL);
  const raw = read(origPath);
  if (raw === null) throw new Error('되돌릴 원래 설정 기록이 없습니다');
  const orig = JSON.parse(raw) as CodexOriginal;
  const path = join(dir, 'config.toml');
  let toml = withCodexTuiKeys(read(path) ?? '', orig.lines);
  if (!orig.hadTui) {
    // We created [tui]; drop it again if nothing else was added to it.
    const t = splitTui(toml);
    if (t.start >= 0 && t.rest.every((l) => !l.trim())) {
      const before = t.lines.slice(0, t.start);
      while (before.length && before[before.length - 1] === '') before.pop();
      toml = [...before, ...t.lines.slice(t.end)].join(t.nl);
      if (!toml.endsWith(t.nl) && toml.length) toml += t.nl;
    }
  }
  writeWithBackup(path, toml, now);
  rmSync(origPath, { force: true });
}

// ── public ──────────────────────────────────────────────────────────────

const toolDir = (tool: StatusLineTool, paths: PresetPaths): string =>
  tool === 'claude' ? paths.claudeDir : tool === 'codex' ? paths.codexDir : paths.agyDir;

export function statusLineInfo(paths: PresetPaths = defaultPaths()): Record<StatusLineTool, StatusLineInfo> {
  const info = (tool: StatusLineTool): StatusLineInfo => ({
    state: tool === 'codex' ? codexState(paths.codexDir) : jsonState(jsonSpec(tool, paths)),
    revertable: existsSync(join(toolDir(tool, paths), ORIGINAL)),
  });
  return { claude: info('claude'), codex: info('codex'), agy: info('agy') };
}

export function applyStatusLine(
  tool: StatusLineTool,
  opts: { paths?: PresetPaths; hasPwsh: boolean; now?: Date },
): void {
  const paths = opts.paths ?? defaultPaths();
  const now = opts.now ?? new Date();
  if (tool === 'codex') codexApply(paths.codexDir, now);
  else jsonApply(jsonSpec(tool, paths), opts.hasPwsh, now);
}

export function revertStatusLine(tool: StatusLineTool, opts: { paths?: PresetPaths; now?: Date } = {}): void {
  const paths = opts.paths ?? defaultPaths();
  const now = opts.now ?? new Date();
  if (tool === 'codex') codexRevert(paths.codexDir, now);
  else jsonRevert(jsonSpec(tool, paths), now);
}
