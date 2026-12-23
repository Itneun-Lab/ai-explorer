import { describe, expect, it } from 'vitest';
import { resolveShell } from './shellResolver.js';
import { system32, system32Token, windowsPowerShell } from '../util/systemRoot.js';

const CMD = system32('cmd.exe');
const CHCP = system32Token('chcp.com');

describe('resolveShell (Windows behaviour)', () => {
  it('wraps a known tool in cmd /k chcp 65001 & <tool>', () => {
    const r = resolveShell({ command: 'claude' });
    expect(r.shell).toBe(CMD);
    expect(r.args).toEqual(['/k', `${CHCP} 65001 >nul & claude`]);
  });

  it('appends the yolo flag when yoloMode is true for claude', () => {
    const r = resolveShell({ command: 'claude', yoloMode: true });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude --dangerously-skip-permissions`);
  });

  it('appends the yolo flag for codex', () => {
    const r = resolveShell({ command: 'codex', yoloMode: true });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & codex --dangerously-bypass-approvals-and-sandbox`);
  });

  it('falls back to plain cmd /k when no command is given', () => {
    const r = resolveShell({});
    expect(r.shell).toBe(CMD);
    expect(r.args).toEqual(['/k', `${CHCP} 65001 >nul`]);
  });

  it('uses powershell profile when explicitly requested without a command', () => {
    const r = resolveShell({ profile: 'powershell' });
    expect(r.shell).toBe(windowsPowerShell());
    expect(r.args).toContain('-NoProfile');
    expect(r.args).toContain('-NoExit');
  });

  it('returns shell as a non-empty string and args as an array', () => {
    const r = resolveShell({ command: 'claude' });
    expect(typeof r.shell).toBe('string');
    expect(r.shell.length).toBeGreaterThan(0);
    expect(Array.isArray(r.args)).toBe(true);
  });

  describe('resume directive — falls back to bare CLI when no prior session', () => {
    // Resume should TRY to continue, then fall back to a fresh CLI on
    // non-zero exit. Without this, restored orphans whose CLI conversation
    // history isn't actually in ~/.claude/projects/<hash>/ (e.g. Electron
    // migration imports) leave the user staring at an exited terminal.

    it('claude resume falls back to a fresh start (… || bare) when there is nothing to resume', () => {
      const r = resolveShell({ command: 'claude', resume: true });
      expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude --continue || claude`);
    });

    it('agy resume uses the same fallback wrapper as claude', () => {
      const r = resolveShell({ command: 'agy', resume: true });
      expect(r.args[1]).toBe(`${CHCP} 65001 >nul & agy --continue || agy`);
    });

    it('codex resume falls back to bare codex when resume --last has nothing to resume', () => {
      const r = resolveShell({ command: 'codex', resume: true });
      expect(r.args[1]).toBe(`${CHCP} 65001 >nul & codex resume --last || codex`);
    });

    it('claude resume + yoloMode keeps the yolo flag on BOTH branches of the fallback', () => {
      const r = resolveShell({ command: 'claude', resume: true, yoloMode: true });
      expect(r.args[1]).toBe(
        `${CHCP} 65001 >nul & claude --dangerously-skip-permissions --continue || claude --dangerously-skip-permissions`,
      );
    });

    it('codex resume + yoloMode keeps the yolo flag on BOTH branches', () => {
      const r = resolveShell({ command: 'codex', resume: true, yoloMode: true });
      expect(r.args[1]).toBe(
        `${CHCP} 65001 >nul & codex resume --last --dangerously-bypass-approvals-and-sandbox || codex --dangerously-bypass-approvals-and-sandbox`,
      );
    });

    it('resume:true on a tool without a resume directive (e.g. opencode) is a no-op', () => {
      const r = resolveShell({ command: 'opencode', resume: true });
      expect(r.args[1]).toBe(`${CHCP} 65001 >nul & opencode`);
    });

    it('resume:false leaves the command bare (no fallback wrapper)', () => {
      const r = resolveShell({ command: 'claude', resume: false });
      expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude`);
    });
  });
});

describe('extraFlags (Settings › CLI 설정)', () => {
  it('puts extra flags after the binary and before the yolo flag', () => {
    const r = resolveShell({ command: 'codex', yoloMode: true, extraFlags: '--no-daemon' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & codex --no-daemon --dangerously-bypass-approvals-and-sandbox`);
  });

  it('carries extra flags onto BOTH branches of the resume fallback', () => {
    const r = resolveShell({ command: 'codex', resume: true, extraFlags: '--no-daemon' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & codex resume --last --no-daemon || codex --no-daemon`);
  });

  it('empty/whitespace extra flags change nothing', () => {
    const r = resolveShell({ command: 'claude', extraFlags: '   ' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude`);
  });
});

describe('starting by full path (a planted claude.cmd / chcp.bat in the project folder)', () => {
  it('starts cmd.exe and chcp from System32 and asks for a verbatim command line', () => {
    const r = resolveShell({ command: 'claude' });
    expect(r.shell).toBe(CMD);
    expect(r.args[1]!.startsWith(`${CHCP} 65001 >nul & `)).toBe(true);
    expect(r.rawCommandLine).toBe(true);
    expect(resolveShell({}).rawCommandLine).toBe(true);
  });

  it('puts the quoted CLI path on both branches of the resume fallback, flags unchanged', () => {
    const exe = String.raw`C:\Users\me\AppData\Roaming\npm\claude.cmd`;
    const r = resolveShell({ command: 'claude', binaryPath: exe, resume: true, yoloMode: true, extraFlags: '--model "a b"' });
    expect(r.args[1]).toBe(
      `${CHCP} 65001 >nul & "${exe}" --model "a b" --dangerously-skip-permissions --continue || "${exe}" --model "a b" --dangerously-skip-permissions`,
    );
  });

  it('keeps the per-tool flags keyed on the command name, not the path', () => {
    const exe = String.raw`D:\tools (x)\codex.cmd`;
    const r = resolveShell({ command: 'codex', binaryPath: exe, resume: true });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & "${exe}" resume --last || "${exe}"`);
  });

  it('an unquoted ) in the extra flags stays outside any group', () => {
    const r = resolveShell({ command: 'claude', resume: true, extraFlags: '--x=(a) "q (r)"' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude --x=(a) "q (r)" --continue || claude --x=(a) "q (r)"`);
  });

  it('an odd number of quotes in the flags drops the fallback rather than quoting it into the CLI', () => {
    const r = resolveShell({ command: 'claude', resume: true, extraFlags: '--p "abc' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude --continue --p "abc`);
    const c = resolveShell({ command: 'codex', resume: true, extraFlags: '--p "abc' });
    expect(c.args[1]).toBe(`${CHCP} 65001 >nul & codex resume --last --p "abc`);
  });

  it('an odd number of quotes puts the user flags after the YOLO flag, so it is not quoted in', () => {
    const r = resolveShell({ command: 'claude', yoloMode: true, extraFlags: '--p "abc' });
    expect(r.args[1]).toBe(`${CHCP} 65001 >nul & claude --dangerously-skip-permissions --p "abc`);
    const c = resolveShell({ command: 'claude', yoloMode: true, resume: true, extraFlags: '--p "abc' });
    expect(c.args[1]).toBe(`${CHCP} 65001 >nul & claude --continue --dangerously-skip-permissions --p "abc`);
    // An even number keeps the usual order.
    const e = resolveShell({ command: 'claude', yoloMode: true, extraFlags: '--p "a b"' });
    expect(e.args[1]).toBe(`${CHCP} 65001 >nul & claude --p "a b" --dangerously-skip-permissions`);
  });

  it('powershell keeps its quoted argument list (no verbatim line)', () => {
    const r = resolveShell({ profile: 'powershell' });
    expect(r.rawCommandLine).toBeUndefined();
  });
});

describe('conversation (대기 전환: a tab starts on its own conversation id)', () => {
  const U = '0f6e1c2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
  const line = (r: { args: string[] }): string => r.args[1]!.replace(`${CHCP} 65001 >nul & `, '');

  it('claude new: --session-id after the other flags, no fallback', () => {
    expect(line(resolveShell({ command: 'claude', conversation: { id: U, mode: 'new', named: true } })))
      .toBe(`claude --session-id ${U}`);
    expect(line(resolveShell({ command: 'claude', yoloMode: true, extraFlags: '--model x', conversation: { id: U, mode: 'new', named: true } })))
      .toBe(`claude --model x --dangerously-skip-permissions --session-id ${U}`);
  });

  it('claude resume, named: --resume U, else a new conversation under U (never --continue)', () => {
    const r = resolveShell({ command: 'claude', resume: true, yoloMode: true, conversation: { id: U, mode: 'resume', named: true } });
    expect(line(r)).toBe(
      `claude --dangerously-skip-permissions --resume ${U} || claude --dangerously-skip-permissions --session-id ${U}`,
    );
  });

  it('claude resume, not named: --resume U, else a fresh claude', () => {
    const r = resolveShell({ command: 'claude', conversation: { id: U, mode: 'resume', named: false } });
    expect(line(r)).toBe(`claude --resume ${U} || claude`);
  });

  it('codex resume: resume U right after the binary, else a fresh codex (never --last)', () => {
    const r = resolveShell({ command: 'codex', resume: true, extraFlags: '--no-daemon', conversation: { id: U, mode: 'resume', named: false } });
    expect(line(r)).toBe(`codex resume ${U} --no-daemon || codex --no-daemon`);
  });

  it('codex new is not a thing: falls back to the old start', () => {
    expect(line(resolveShell({ command: 'codex', conversation: { id: U, mode: 'new', named: true } }))).toBe('codex');
    expect(line(resolveShell({ command: 'codex', resume: true, conversation: { id: U, mode: 'new', named: true } })))
      .toBe('codex resume --last || codex');
  });

  it('an open quote in the extra flags: the first start alone, our flag before the user flags', () => {
    const r = resolveShell({ command: 'claude', extraFlags: '--x "open', conversation: { id: U, mode: 'resume', named: true } });
    expect(line(r)).toBe(`claude --resume ${U} --x "open`);
    const c = resolveShell({ command: 'codex', extraFlags: '--x "open', conversation: { id: U, mode: 'resume', named: false } });
    expect(line(c)).toBe(`codex resume ${U} --x "open`);
  });

  it('a malformed id is ignored (the old start, resume directive included)', () => {
    for (const id of ['', 'abc', `${U} & calc`, `${U}x`]) {
      const r = resolveShell({ command: 'claude', resume: true, conversation: { id, mode: 'resume', named: true } });
      expect(line(r)).toBe('claude --continue || claude');
    }
  });

  it('agy resume: --conversation U, else a fresh agy (never --continue)', () => {
    const r = resolveShell({ command: 'agy', resume: true, extraFlags: '--model x', conversation: { id: U, mode: 'resume', named: false } });
    expect(line(r)).toBe(`agy --model x --conversation ${U} || agy --model x`);
    // a schedule's reopen: this conversation or nothing
    const strict = resolveShell({ command: 'agy', conversation: { id: U, mode: 'resume', named: false, strict: true } });
    expect(line(strict)).toBe(`agy --conversation ${U}`);
  });

  it('agy new is not a thing (it has no --session-id): the old start', () => {
    expect(line(resolveShell({ command: 'agy', conversation: { id: U, mode: 'new', named: true } }))).toBe('agy');
    expect(line(resolveShell({ command: 'agy', resume: true, conversation: { id: U, mode: 'new', named: true } })))
      .toBe('agy --continue || agy');
  });

  it('other tools ignore it', () => {
    for (const command of ['opencode', 'shell']) {
      const r = resolveShell({ command, conversation: { id: U, mode: 'new', named: true } });
      expect(r.args.join(' ')).not.toContain(U);
    }
  });

  it('the quoted CLI path is on both branches', () => {
    const exe = String.raw`C:\Users\me\AppData\Roaming\npm\claude.cmd`;
    const r = resolveShell({ command: 'claude', binaryPath: exe, conversation: { id: U, mode: 'resume', named: true } });
    expect(line(r)).toBe(`"${exe}" --resume ${U} || "${exe}" --session-id ${U}`);
  });
});

describe('한국어로 답하기 flags in the command line', () => {
  const U = '0f6e1c2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
  const line = (r: { args: string[] }): string => r.args[1]!.replace(`${CHCP} 65001 >nul & `, '');
  const CL = '--settings "C:\\r\\cli-language\\claude-korean.json" --plugin-dir "C:\\r\\cli-language\\claude-korean-plugin"';
  const CX = '--no-daemon -c developer_instructions="Always write user-visible messages in Korean - answers, progress notes and questions. Keep code, commands, paths and error text as they are."';
  const count = (s: string, sub: string): number => s.split(sub).length - 1;
  const balanced = (s: string): boolean => (s.match(/"/g)?.length ?? 0) % 2 === 0;

  it('claude new tab: once, quotes balanced', () => {
    const l = line(resolveShell({ command: 'claude', binaryPath: 'C:\\bin\\claude.exe', extraFlags: CL }));
    expect(l).toBe(`"C:\\bin\\claude.exe" ${CL}`);
    expect(balanced(l)).toBe(true);
  });

  it('claude resume and --resume <id>: once per start, quotes balanced', () => {
    const a = line(resolveShell({ command: 'claude', resume: true, extraFlags: CL }));
    expect(a).toBe(`claude ${CL} --continue || claude ${CL}`);
    const b = line(resolveShell({ command: 'claude', extraFlags: CL, conversation: { id: U, mode: 'resume', named: false } }));
    expect(b).toBe(`claude ${CL} --resume ${U} || claude ${CL}`);
    const c = line(resolveShell({ command: 'claude', extraFlags: CL, conversation: { id: U, mode: 'new', named: true } }));
    expect(c).toBe(`claude ${CL} --session-id ${U}`);
    for (const l of [a, b, c]) expect(balanced(l)).toBe(true);
    expect(count(c, '--settings')).toBe(1);
  });

  it('codex resume <id> and resume --last carry the flags, quotes balanced', () => {
    const a = line(resolveShell({ command: 'codex', extraFlags: CX, conversation: { id: U, mode: 'resume', named: false } }));
    expect(a).toBe(`codex resume ${U} ${CX} || codex ${CX}`);
    const b = line(resolveShell({ command: 'codex', resume: true, extraFlags: CX }));
    expect(b).toBe(`codex resume --last ${CX} || codex ${CX}`);
    const c = line(resolveShell({ command: 'codex', extraFlags: CX }));
    expect(count(c, 'developer_instructions')).toBe(1);
    for (const l of [a, b, c]) expect(balanced(l)).toBe(true);
  });
});
