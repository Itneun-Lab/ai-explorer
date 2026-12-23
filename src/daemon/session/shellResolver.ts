import { system32, system32Token, windowsPowerShell } from '../util/systemRoot.js';

export interface ShellConfig {
  shell: string;
  args: string[];
  /** Hand `args` to the shell joined by spaces, exactly as written, instead
   *  of quoted one by one. For cmd.exe: node-pty would wrap the `/k` line in
   *  quotes and turn every `"` inside it into `\"`, which cmd.exe doesn't
   *  read as an escape — a quoted value in the extra flags, or the quoted
   *  CLI path, would reach the CLI broken. */
  rawCommandLine?: boolean;
}

export interface ShellResolveOptions {
  command?: string;
  /** Full path to start `command` by (see util/cliPath.ts). Without it the
   *  bare name is used, which cmd.exe also looks for in the tab's folder. */
  binaryPath?: string;
  profile?: string;
  yoloMode?: boolean;
  /** When true, append the per-tool "resume last conversation" flag/subcommand. */
  resume?: boolean;
  /** Extra flags from Settings › CLI 설정 (e.g. codex `--no-daemon`, user args).
   *  Placed right after the binary / resume subcommand, before the YOLO flag,
   *  on BOTH branches of the resume fallback. */
  extraFlags?: string;
  /** Start claude or codex on a known conversation (see {@link ConversationStart});
   *  takes the place of `resume`. Ignored for other commands or a malformed id. */
  conversation?: ConversationStart;
}

/**
 * A conversation the tab starts on, by the CLI's own id (a UUID).
 *  - `new` (claude): `--session-id <id>` — a new conversation under that id.
 *  - `resume`: claude `--resume <id>`, falling back when that fails (no
 *    record of it yet) to `--session-id <id>` if `named`, else a fresh CLI;
 *    codex `resume <id>` and agy `--conversation <id>`, falling back to a
 *    fresh CLI. Never to another
 *    conversation (`--continue` / `resume --last` could pick a different tab's).
 * claude 2.1.337 (measured): `--resume` of an id with no record, and
 * `--session-id` of one with a record, both print an error and exit 1.
 */
export interface ConversationStart {
  id: string;
  mode: 'new' | 'resume';
  /** The installed claude takes `--session-id`. */
  named: boolean;
  /** `resume` with no fallback when it fails (a tab schedule's reopen: the
   *  prompt must not land in a fresh conversation). */
  strict?: boolean;
}

export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Flags that enable unrestricted auto-approval for each supported CLI. */
const YOLO_FLAGS: Record<string, string> = {
  claude: '--dangerously-skip-permissions',
  codex: '--dangerously-bypass-approvals-and-sandbox',
  // Google Antigravity CLI mirrors Claude Code's flag verbatim.
  agy: '--dangerously-skip-permissions',
};

/** Non-destructive startup flags needed for CLIs that otherwise block on prompts. */
const DEFAULT_FLAGS: Record<string, string> = {};

/**
 * Per-tool directive to resume the most recent conversation in the cwd.
 * Most tools take a top-level flag; codex uses a subcommand instead.
 *  - claude → flag `--continue` (graceful fallback for new sessions)
 *  - codex  → subcommand `resume --last` (must come immediately after the binary)
 */
interface ResumeDirective {
  /** Inserted directly after the binary (before flags). e.g. "resume --last". */
  subcommand?: string;
  /** Appended after other flags. e.g. "--continue". */
  flag?: string;
}
const RESUME_DIRECTIVES: Record<string, ResumeDirective> = {
  claude: { flag: '--continue' },
  codex: { subcommand: 'resume --last' },
  // agy uses the same --continue flag as claude.
  agy: { flag: '--continue' },
};

export function resolveShell(options: ShellResolveOptions): ShellConfig {
  const isWin = process.platform === 'win32';
  // `shell` is a tool slug for "plain OS shell, no CLI on top". It's not a
  // binary, so fall through to the bare-shell branch instead of trying to
  // exec a `shell` command (which fails with "'shell' is not recognized").
  const command = options.command?.toLowerCase() === 'shell' ? undefined : options.command;
  const { profile, yoloMode, resume } = options;
  const extraFlags = (options.extraFlags ?? '').trim();

  const cmdLower = command?.toLowerCase();
  const yoloFlag = yoloMode && cmdLower ? (YOLO_FLAGS[cmdLower] ?? '') : '';
  const defaultFlag = cmdLower ? (DEFAULT_FLAGS[cmdLower] ?? '') : '';
  const conv = options.conversation && CONVERSATION_ID.test(options.conversation.id)
    && (cmdLower === 'claude' || ((cmdLower === 'codex' || cmdLower === 'agy') && options.conversation.mode === 'resume'))
    ? options.conversation : null;
  const resumeDir = !conv && resume && cmdLower ? (RESUME_DIRECTIVES[cmdLower] ?? null) : null;

  // An odd number of quotes in the user's flags leaves a quote open to the
  // end of the line (cmd.exe), taking in everything after it: then the
  // user's flags go last, so the open quote can't take in ours.
  const oddQuotes = (extraFlags.match(/"/g)?.length ?? 0) % 2 !== 0;

  /** `A || B`: B only when A fails (see the resume fallback below). With an
   *  open quote the `||` would end up inside A's last argument: A alone. */
  const orElse = (a: string, b: string): string => {
    if (!isWin) return `(${a} || ${b})`;
    return oddQuotes ? a : `${a} || ${b}`;
  };

  function buildCmd(binary: string): string {
    const baseFlags = (oddQuotes ? [defaultFlag, yoloFlag, extraFlags] : [defaultFlag, extraFlags, yoloFlag])
      .filter(Boolean).join(' ');
    const bareCmd = baseFlags ? `${binary} ${baseFlags}` : binary;
    /** One start: `sub` right after the binary (codex subcommands), `flag`
     *  after the other flags — or before them when a quote is left open. */
    const start = (sub: string, flag: string): string =>
      [binary, sub, ...(oddQuotes ? [flag, baseFlags] : [baseFlags, flag])].filter(Boolean).join(' ');

    if (conv) {
      // A tab schedule's reopen: this conversation or nothing (no fallback).
      if (conv.strict && conv.mode === 'resume') {
        if (cmdLower === 'agy') return start('', `--conversation ${conv.id}`);
        return cmdLower === 'codex' ? start(`resume ${conv.id}`, '') : start('', `--resume ${conv.id}`);
      }
      if (cmdLower === 'codex') return orElse(start(`resume ${conv.id}`, ''), bareCmd);
      if (cmdLower === 'agy') return orElse(start('', `--conversation ${conv.id}`), bareCmd);
      if (conv.mode === 'new') return start('', `--session-id ${conv.id}`);
      return orElse(start('', `--resume ${conv.id}`), conv.named ? start('', `--session-id ${conv.id}`) : bareCmd);
    }

    if (!resumeDir) return bareCmd;

    let resumeCmd: string;
    if (resumeDir.subcommand) {
      resumeCmd = baseFlags
        ? `${binary} ${resumeDir.subcommand} ${baseFlags}`
        : `${binary} ${resumeDir.subcommand}`;
    } else if (resumeDir.flag) {
      resumeCmd = baseFlags
        ? `${binary} ${baseFlags} ${resumeDir.flag}`
        : `${binary} ${resumeDir.flag}`;
    } else {
      return bareCmd;
    }

    // The CLI may exit non-zero when no prior conversation exists to resume
    // (e.g. Electron-migrated orphans whose history isn't in
    // ~/.claude/projects/<hash>). Fall back to a fresh CLI in that case so
    // the user lands in an interactive session instead of an exited terminal.
    if (isWin) {
      // No parentheses for cmd.exe: an unquoted `)` in the user's extra
      // flags (`--x=(a)`) closed the group early and broke the whole line.
      // `chcp & A || B` (see below) runs B only when A fails.
      // An odd number of quotes would carry the `||` and the fallback into
      // A's last argument: then A runs alone, with the resume directive in
      // front of the flags so the open quote can't take it in too.
      if (oddQuotes) {
        return `${binary} ${resumeDir.subcommand ?? resumeDir.flag} ${baseFlags}`;
      }
      return `${resumeCmd} || ${bareCmd}`;
    }
    return `(${resumeCmd} || ${bareCmd})`;
  }

  if (isWin) {
    // cmd.exe, chcp and the CLI by full path: a bare name is also looked for
    // in the current folder first — for cmd.exe the app's, for chcp and the
    // CLI the tab's project folder, where a downloaded repository could hold
    // a chcp.bat or claude.cmd. The `/k` line starts with the chcp path, not
    // a quote, so cmd.exe runs it as written (no outer-quote stripping).
    const chcp = `${system32Token('chcp.com')} 65001 >nul`;
    if (command) {
      const cmd = buildCmd(options.binaryPath ? `"${options.binaryPath}"` : command);
      return {
        shell: system32('cmd.exe'),
        // `&`, not `&&`: with the resume line's `A || B` unparenthesized, a
        // failed chcp would skip A and run B. The CLI starts either way
        // (`chcp & A || B` gives `A || B` A's status, however cmd.exe
        // groups it); a failed chcp only leaves the console's code page.
        args: ['/k', `${chcp} & ${cmd}`],
        rawCommandLine: true,
      };
    }
    if (profile === 'powershell') {
      return {
        shell: windowsPowerShell(),
        args: [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-NoExit',
          '-Command',
          '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        ],
      };
    }
    return { shell: system32('cmd.exe'), args: ['/k', chcp], rawCommandLine: true };
  }

  // Non-Windows (best-effort; v3 ships Windows-only)
  if (command) {
    const cmd = buildCmd(command);
    return { shell: 'bash', args: ['-c', cmd] };
  }
  return { shell: 'bash', args: [] };
}
