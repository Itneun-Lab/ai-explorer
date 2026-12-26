/**
 * What a claude, codex or agy tab is started with so that the CLI itself tells
 * the daemon when it works, waits or finishes (docs/superpowers/specs/
 * 2026-12-15-cli-signals-design.md): aie-signal.exe (resources/bin, built by
 * scripts/build-aie-signal.mjs) is called by
 *
 *  - claude: four hooks of a plugin the app writes (`--plugin-dir`), exec form
 *    (`command` + `args`: no shell, so a path with spaces needs no quoting);
 *  - codex: `-c notify=[...]` (a TOML literal string, so backslashes stay);
 *  - agy: a `title` command in a settings file handed over with `--settings`.
 *    agy runs it as `cmd /c "<command>"` with Go's escaping, so every `"` in it
 *    reaches cmd as `\"` and a quoted path (one with spaces) does not run. The
 *    command is `%AIE_SIGNAL_CMD% agy title` instead: cmd expands the tab's
 *    variable (the quoted path of the exe) before it parses the line (measured
 *    with a folder name with a space and Hangul).
 *
 * Nothing is written into the user's own CLI folders (~/.claude, ~/.codex,
 * ~/.gemini are only read, to find a `notify` or `title` command of theirs
 * that ours replaces: it is called after ours, see AIE_SIGNAL_CHAIN).
 *
 * `cliSignals` off (Settings › CLI 설정), no exe, or no pipe: nothing is
 * added, and every tab is judged the old way.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIGNAL_TOOLS: readonly string[] = ['claude', 'codex', 'agy'];

export interface SignalAssets {
  exe: string;
  claudePlugin: string;
  agySettings: string;
}

/** A path that is safe inside the `cmd /k` line (double quotes) and inside a
 *  TOML literal string (no single quote). */
const UNSAFE_PATH = /["%&|<>^'\r\n]/;

/** The claude hook events the daemon reads. */
export const CLAUDE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop'] as const;

const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

/** aie-signal.exe next to the packaged app (extraResources `bin`), else the
 *  repo's resources/bin when running from source or a dev build; null when it
 *  was not built. `AIE_SIGNAL_EXE` points at another one (tests). */
export function findSignalExe(extra: string[] = []): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...extra,
    ...(process.env['AIE_SIGNAL_EXE'] ? [process.env['AIE_SIGNAL_EXE']] : []),
    ...(resourcesPath ? [join(resourcesPath, 'bin', 'aie-signal.exe')] : []),
    // src/daemon/config (tsx) and build/electron/main (bundle) are both three
    // levels below the repo root.
    join(here, '..', '..', '..', 'resources', 'bin', 'aie-signal.exe'),
    join(process.cwd(), 'resources', 'bin', 'aie-signal.exe'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function writeIfDifferent(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') === content) return;
  } catch { /* missing: write it */ }
  mkdirSync(dirname(path), { recursive: true });
  // A name of its own (pid + random), as Config.ts does: two daemons or an
  // earlier crash cannot clash; a failed write removes it again.
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8' });
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* it is the failure being reported */ }
    throw e;
  }
}

export function claudeHooksJson(exe: string): string {
  const hooks: Record<string, unknown> = {};
  for (const ev of CLAUDE_HOOK_EVENTS) {
    hooks[ev] = [{ hooks: [{ type: 'command', command: exe, args: ['claude', ev], async: true }] }];
  }
  return json({ description: 'AI Explorer: CLI status signals', hooks });
}

/** What agy's title command line is: the exe comes from the tab's variable
 *  AIE_SIGNAL_CMD (see the header). */
export const AGY_TITLE_COMMAND = '%AIE_SIGNAL_CMD% agy title';

export function agySettingsJson(): string {
  return json({ title: { type: 'command', command: AGY_TITLE_COMMAND } });
}

let warned = false;
function warnOnce(why: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[cliSignals] CLI status signals skipped: ${why}`);
}

/** Writes the claude plugin and the agy settings under `<root>/cli-signals`
 *  (when different), or returns null. Called when a tab is about to start
 *  with the option on, never at startup. */
export function ensureSignalAssets(root: string, exe: string): SignalAssets | null {
  const dir = join(root, 'cli-signals');
  const claudePlugin = join(dir, 'claude-plugin');
  const agySettingsPath = join(dir, 'agy-settings.json');
  if (UNSAFE_PATH.test(exe) || UNSAFE_PATH.test(claudePlugin) || UNSAFE_PATH.test(agySettingsPath)) {
    warnOnce('a path has a character that is unsafe on a command line');
    return null;
  }
  try {
    writeIfDifferent(
      join(claudePlugin, '.claude-plugin', 'plugin.json'),
      json({ name: 'ai-explorer-signals', version: '1.0.0', description: 'AI Explorer: CLI status signals' }),
    );
    writeIfDifferent(join(claudePlugin, 'hooks', 'hooks.json'), claudeHooksJson(exe));
    writeIfDifferent(agySettingsPath, agySettingsJson());
  } catch (e) {
    warnOnce(e instanceof Error ? e.message : String(e));
    return null;
  }
  return { exe, claudePlugin, agySettings: agySettingsPath };
}

// ── the user's own notify / title command ───────────────────────────────

/** The user's value of something we replace: `none` (they have none),
 *  `chain` (call it after ours), `unknown` (they have one we can't read
 *  or can't call safely: leave the CLI alone rather than replace it). */
export type UserCommand =
  | { kind: 'none' }
  | { kind: 'chain'; chain: string }
  | { kind: 'unknown' };

/** A TOML string at `s[i]` (basic or literal, single line). */
function tomlString(s: string, i: number): { value: string; end: number } | null {
  const q = s[i];
  if (q === "'") {
    const e = s.indexOf("'", i + 1);
    if (e < 0 || s.slice(i + 1, e).includes('\n')) return null;
    return { value: s.slice(i + 1, e), end: e + 1 };
  }
  if (q !== '"') return null;
  let out = '';
  for (let k = i + 1; k < s.length; k++) {
    const c = s[k]!;
    if (c === '\n') return null;
    if (c === '"') return { value: out, end: k + 1 };
    if (c !== '\\') { out += c; continue; }
    const n = s[++k];
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === '"' || n === '\\') out += n;
    else if (n === 'u' || n === 'U') {
      const len = n === 'u' ? 4 : 8;
      const hex = s.slice(k + 1, k + 1 + len);
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      k += len;
    } else return null;
  }
  return null;
}

/** codex's top-level `notify = [...]` in config.toml text: the argument
 *  list, null when there is none, undefined when there is one that can't be
 *  read here. */
export function parseCodexNotify(toml: string): string[] | null | undefined {
  const lines = toml.split(/\r?\n/);
  let top = '';
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;   // the first table ends the top level
    top += line + '\n';
  }
  const m = /^[ \t]*notify[ \t]*=[ \t]*/m.exec(top);
  if (!m) return /^[ \t]*"?notify"?[ \t]*=/m.test(top) ? undefined : null;
  let i = m.index + m[0].length;
  if (top[i] !== '[') return undefined;
  i++;
  const out: string[] = [];
  for (;;) {
    while (i < top.length && /[\s,]/.test(top[i]!)) i++;
    if (top[i] === '#') { while (i < top.length && top[i] !== '\n') i++; continue; }
    if (top[i] === ']') return out;
    const str = tomlString(top, i);
    if (!str) return undefined;
    out.push(str.value);
    i = str.end;
  }
}

export function codexConfigPath(): string {
  const home = process.env['CODEX_HOME'];
  return join(home && home.trim() !== '' ? home : join(homedir(), '.codex'), 'config.toml');
}

/** The file's text; null only when it does not exist. Any other failure
 *  (locked, no access, a folder) throws: theirs may be there, unread. */
function readUserFile(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** cmd.exe would read this program's arguments: a batch file, or cmd itself.
 *  Windows ignores spaces and dots at the end of a file name. The same rule as
 *  aie-signal.c's runs_in_cmd. */
function runsInCmd(program: string): boolean {
  const name = program.replace(/[ .]+$/, '').split(/[\\/:]/).at(-1)!.toLowerCase();
  return name.endsWith('.cmd') || name.endsWith('.bat') || name === 'cmd' || name === 'cmd.exe';
}

/** The user's own notify. One that runs through cmd.exe is `unknown`: codex
 *  adds the answer's text as the last argument, and cmd.exe would run commands
 *  written in it. Codex then calls it itself, as without this app. */
export function userCodexNotify(path: string = codexConfigPath()): UserCommand {
  let text: string | null;
  try { text = readUserFile(path); } catch { return { kind: 'unknown' }; }
  if (text === null) return { kind: 'none' };
  const argv = parseCodexNotify(text);
  if (argv === undefined) return { kind: 'unknown' };
  if (argv === null || argv.length === 0) return { kind: 'none' };
  if (runsInCmd(argv[0]!)) return { kind: 'unknown' };
  return { kind: 'chain', chain: JSON.stringify(argv) };
}

export function agySettingsPath(): string {
  return join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
}

/** agy's `title` command in its settings.json (a command line). */
export function userAgyTitle(path: string = agySettingsPath()): UserCommand {
  let text: string | null;
  try { text = readUserFile(path); } catch { return { kind: 'unknown' }; }
  if (text === null) return { kind: 'none' };
  let o: unknown;
  try { o = JSON.parse(text); } catch { return { kind: 'unknown' }; }
  if (typeof o !== 'object' || o === null || !('title' in o)) return { kind: 'none' };
  const t = (o as { title?: unknown }).title;
  if (t === null || t === undefined) return { kind: 'none' };
  if (typeof t === 'object' && (t as { type?: unknown }).type === 'command') {
    const c = (t as { command?: unknown }).command;
    if (typeof c === 'string' && c.trim() !== '') return { kind: 'chain', chain: JSON.stringify(c) };
  }
  return { kind: 'unknown' };
}

// ── per tab ─────────────────────────────────────────────────────────────

export interface CliSignalsDeps {
  /** The app's data root (config.json's folder). */
  root: string;
  /** Settings › CLI 설정 › CLI 상태 신호 사용 (default on). */
  enabled: () => boolean;
  /** The daemon's pipe name once SignalHub listens, else null. */
  pipe: () => string | null;
  /** aie-signal.exe, or null when it was not built. */
  exe?: () => string | null;
  /** The user's own commands (tests). */
  codexNotify?: () => UserCommand;
  agyTitle?: () => UserCommand;
}

export interface TabSignals {
  /** Flags for the command line, after the binary ('' when none). */
  flags: string;
  /** Added to the tab's environment (AIE_SIGNAL_PIPE, AIE_SIGNAL_CHAIN, and
   *  for agy AIE_SIGNAL_CMD). */
  env: Record<string, string>;
}

export class CliSignalSetup {
  constructor(private readonly deps: CliSignalsDeps) {}

  /** The signals are on but aie-signal.exe is not there, so no tab gets them
   *  (an antivirus may have quarantined it). Checked on each ask: the file
   *  can go while the app runs, or come back once restored. */
  exeMissing(): boolean {
    return this.deps.enabled() && (this.deps.exe ?? findSignalExe)() === null;
  }

  /** What `tool`'s tab starts with now, or null: signals off for it. */
  forTool(tool: string): TabSignals | null {
    if (!SIGNAL_TOOLS.includes(tool) || !this.deps.enabled()) return null;
    const pipe = this.deps.pipe();
    if (!pipe) return null;
    const exe = (this.deps.exe ?? findSignalExe)();
    if (!exe) {
      // Built into every installer: gone means something removed it (an
      // antivirus has quarantined it). The tab still works, its state read
      // from the screen; 설정 and a notice say so (exeMissing).
      warnOnce('aie-signal.exe not found (an antivirus may have quarantined it); tabs read the screen instead');
      return null;
    }
    const assets = ensureSignalAssets(this.deps.root, exe);
    if (!assets) return null;
    const env: Record<string, string> = { AIE_SIGNAL_PIPE: pipe };
    if (tool === 'claude') {
      return { flags: `--plugin-dir "${assets.claudePlugin}"`, env };
    }
    if (tool === 'codex') {
      const user = (this.deps.codexNotify ?? userCodexNotify)();
      if (user.kind === 'unknown') return null;
      if (user.kind === 'chain') env['AIE_SIGNAL_CHAIN'] = user.chain;
      return { flags: `-c "notify=['${assets.exe}','codex','notify']"`, env };
    }
    const user = (this.deps.agyTitle ?? userAgyTitle)();
    if (user.kind === 'unknown') return null;
    if (user.kind === 'chain') env['AIE_SIGNAL_CHAIN'] = user.chain;
    env['AIE_SIGNAL_CMD'] = `"${assets.exe}"`;
    return { flags: `--settings "${assets.agySettings}"`, env };
  }
}
