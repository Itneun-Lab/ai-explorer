import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_STATUSLINE_PS1, applyStatusLine, CLAUDE_STATUSLINE_PS1, hasUnrecognizedCodexTui, psCommand, revertStatusLine,
  statusLineInfo, withCodexStatusLine, type PresetPaths,
} from './statusLinePreset.js';

// Lets a test make one rename or one backup delete fail, as a locked file would.
const failing = vi.hoisted(() => ({ renameTo: null as string | null, removeBackups: false }));
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string): void => {
      if (failing.renameTo !== null && String(to).endsWith(failing.renameTo)) {
        throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
      }
      real.renameSync(from, to);
    },
    rmSync: (p: string, o?: Parameters<typeof real.rmSync>[1]): void => {
      if (failing.removeBackups && String(p).includes('.aie-bak-')) {
        throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
      }
      real.rmSync(p, o);
    },
  };
});

let root: string;
let paths: PresetPaths;
const now = new Date(2026, 10, 18, 10, 50, 0);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aie-statusline-'));
  paths = { claudeDir: join(root, '.claude'), codexDir: join(root, '.codex'), agyDir: join(root, '.gemini', 'antigravity-cli') };
});
afterEach(() => {
  failing.renameTo = null;
  failing.removeBackups = false;
  rmSync(root, { recursive: true, force: true });
});

const states = (): Record<string, string> =>
  Object.fromEntries(Object.entries(statusLineInfo(paths)).map(([k, v]) => [k, v.state]));
const file = (...p: string[]): string => readFileSync(join(...p), 'utf8');

describe('withCodexStatusLine', () => {
  it('replaces the keys inside [tui] and keeps the rest', () => {
    const before = [
      'model = "gpt-5.5"', '', '[tui]', 'theme = "gruvbox-dark"',
      'status_line = ["model"]', 'status_line_use_colors = false', '',
      '[tui.model_availability_nux]', 'status_line = "not ours"',
    ].join('\n');
    const after = withCodexStatusLine(before).split('\n');
    expect(after.slice(0, 3)).toEqual(['model = "gpt-5.5"', '', '[tui]']);
    expect(after[3]).toMatch(/^status_line = \["model-with-reasoning", .*"five-hour-limit"\]$/);
    expect(after[4]).toBe('status_line_use_colors = true');
    expect(after.slice(5)).toEqual(['theme = "gruvbox-dark"', '', '[tui.model_availability_nux]', 'status_line = "not ours"']);
  });

  it('drops a multi-line status_line array', () => {
    const out = withCodexStatusLine('[tui]\nstatus_line = [\n  "a",\n  "b",\n]\ntheme = "x"\n');
    expect(out).not.toContain('"a"');
    expect(out).toContain('theme = "x"');
    expect(out.match(/status_line =/g)).toHaveLength(1);
  });

  it('adds [tui] beside an array of tables inside tui (valid TOML: tui.items and tui.status_line)', () => {
    const out = withCodexStatusLine('[[tui.items]]\nx = 1\n');
    expect(out.startsWith('[[tui.items]]\nx = 1\n\n[tui]\nstatus_line = [')).toBe(true);
  });

  it('adds a [tui] table when there is none, keeping CRLF', () => {
    const out = withCodexStatusLine('model = "m"\r\n');
    expect(out.startsWith('model = "m"\r\n\r\n[tui]\r\nstatus_line = [')).toBe(true);
    expect(out.endsWith('status_line_use_colors = true\r\n')).toBe(true);
  });
});

describe('codex tui written in a form the app cannot edit', () => {
  const forms = [
    'tui.status_line = ["model"]\n',
    'model = "m"\ntui = { theme = "x" }\n',
    '["tui"]\nstatus_line = ["model"]\n',
    "[ 'tui' ]\ntheme = \"x\"\n",
    '[tui]\n"status_line" = ["model"]\n',
    '[tui]\ntheme = "a"\n[tui]\ntheme = "b"\n',
    // Escaped spellings of the same names.
    '["t\\u0075i"]\nstatus_line = ["model"]\n',
    '"t\\u0075i".status_line = ["model"]\n',
    '[tui]\n"status\\u005Fline" = ["model"]\n',
    '[[tui]]\ntheme = "x"\n',
    '[[ tui ]]\ntheme = "x"\n',
    '[["tui".items]]\nx = 1\n',
  ];

  it('is recognised', () => {
    for (const f of forms) expect(hasUnrecognizedCodexTui(f), f).toBe(true);
    const ok = [
      '', 'model = "m"\n', '[tui]\nstatus_line = ["model"]\n', '[tui.theme]\nx = 1\n', '[profiles.a]\ntui.x = 1\n',
      // An array of tables inside tui, like [tui.x].
      '[[tui.items]]\nx = 1\n', '[tui]\nstatus_line = ["model"]\n[[tui.items]]\nx = 1\n',
      // codex writes trusted folders as quoted, escaped headers: not tui.
      '[projects."C:\\\\Users\\\\me\\\\proj"]\ntrust_level = "trusted"\n[tui]\nstatus_line = ["model"]\n',
      "[projects.'D:\\work\\x']\ntrust_level = \"trusted\"\n",
      '["projects"."C:\\\\a"]\nx = 1\n',
    ];
    for (const f of ok) expect(hasUnrecognizedCodexTui(f), f).toBe(false);
  });

  it('still adds the status line beside codex\u2019s quoted project headers', () => {
    const toml = '[projects."C:\\\\Users\\\\me\\\\proj"]\ntrust_level = "trusted"\n';
    const out = withCodexStatusLine(toml);
    expect(out.startsWith(toml)).toBe(true);
    expect(out).toContain('\n[tui]\nstatus_line = [');
  });

  it('shows as someone else\u2019s and is never written', () => {
    mkdirSync(paths.codexDir, { recursive: true });
    for (const f of forms) {
      writeFileSync(join(paths.codexDir, 'config.toml'), f);
      expect(states().codex).toBe('other');
      expect(() => applyStatusLine('codex', { paths, hasPwsh: true, now })).toThrow(/형식/);
      expect(file(paths.codexDir, 'config.toml')).toBe(f);
    }
    expect(existsSync(join(paths.codexDir, '.aie-statusline-original.json'))).toBe(false);
  });
});

describe('backups', () => {
  it('an apply and a revert in the same second keep both old contents', () => {
    mkdirSync(paths.codexDir, { recursive: true });
    writeFileSync(join(paths.codexDir, 'config.toml'), 'model = "m"\n');
    applyStatusLine('codex', { paths, hasPwsh: true, now });
    revertStatusLine('codex', { paths, now });
    const baks = readdirSync(paths.codexDir).filter((n) => n.includes('aie-bak')).sort();
    expect(baks).toHaveLength(2);
    expect(baks.map((n) => file(paths.codexDir, n))).toContain('model = "m"\n');
  });
});

describe('old backups', () => {
  const seed = (dir: string, base: string, count: number): string[] => {
    mkdirSync(dir, { recursive: true });
    const names = Array.from({ length: count }, (_, i) => `${base}.aie-bak-202601${String(i + 1).padStart(2, '0')}-000000`);
    for (const n of names) writeFileSync(join(dir, n), `old ${n}`);
    return names;
  };
  const baks = (dir: string, base: string): string[] =>
    readdirSync(dir).filter((n) => n.startsWith(`${base}.aie-bak-`)).sort();

  it('keeps the newest 10 of a file\u2019s own backups (new one included) and removes the rest', () => {
    const names = seed(paths.claudeDir, 'settings.json', 12);
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus' }));
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    const left = baks(paths.claudeDir, 'settings.json');
    expect(left).toHaveLength(10);
    expect(left).toContain('settings.json.aie-bak-20261118-105000');
    expect(left).not.toContain(names[0]);
    expect(left).toContain(names[11]);
  });

  it('counts -2, -3 \u2026 numerically, newest last', () => {
    mkdirSync(paths.codexDir, { recursive: true });
    const stampBase = 'config.toml.aie-bak-20261118-105000';
    const same = [stampBase, ...Array.from({ length: 11 }, (_, i) => `${stampBase}-${i + 2}`)];
    for (const n of same) writeFileSync(join(paths.codexDir, n), n);
    writeFileSync(join(paths.codexDir, 'config.toml'), 'model = "m"\n');
    applyStatusLine('codex', { paths, hasPwsh: true, now });
    const left = baks(paths.codexDir, 'config.toml');
    expect(left).toHaveLength(10);
    // -12 is newer than -2: a plain string sort would have dropped it.
    expect(left.some((n) => n.endsWith('-12'))).toBe(true);
    expect(left).not.toContain(stampBase);
  });

  it('touches only exact names of the same file', () => {
    seed(paths.claudeDir, 'settings.json', 12);
    const others = [
      'settings.json.aie-bak-20260101-000000.txt', 'settings.json.aie-bak-foo', 'settings.json.aie-bak-20260101',
      'settings.json.aie-bak-20260101-000000-x', 'settings.json.aie-bak-20260101-000000-', 'x.settings.json.aie-bak-20250101-000000',
      'statusline.ps1.aie-bak-20250101-000000', 'settings.json.aie-bak-20250101-000000.bak',
    ];
    for (const n of others) writeFileSync(join(paths.claudeDir, n), 'keep');
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus' }));
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    for (const n of others) expect(existsSync(join(paths.claudeDir, n)), n).toBe(true);
    expect(baks(paths.claudeDir, 'settings.json').filter((n) => /^settings\.json\.aie-bak-\d{8}-\d{6}(-\d+)?$/.test(n))).toHaveLength(10);
  });

  it('prunes each file separately, and after a revert too', () => {
    seed(paths.claudeDir, 'statusline.ps1', 11);
    writeFileSync(join(paths.claudeDir, 'statusline.ps1'), 'Write-Host mine');
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    expect(baks(paths.claudeDir, 'statusline.ps1')).toHaveLength(10);
    seed(paths.claudeDir, 'settings.json', 12);
    revertStatusLine('claude', { paths, now: new Date(2026, 10, 18, 10, 51, 0) });
    expect(baks(paths.claudeDir, 'settings.json')).toHaveLength(10);
  });

  it('does not touch the original record that revert relies on, and revert still works', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    seed(paths.claudeDir, 'settings.json', 12);
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    expect(existsSync(join(paths.claudeDir, '.aie-statusline-original.json'))).toBe(true);
    revertStatusLine('claude', { paths, now });
    expect(JSON.parse(file(paths.claudeDir, 'settings.json')).statusLine.command).toBe('mine');
  });

  it('a delete that fails does not fail the apply', () => {
    seed(paths.claudeDir, 'settings.json', 12);
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus' }));
    failing.removeBackups = true;
    expect(() => applyStatusLine('claude', { paths, hasPwsh: true, now })).not.toThrow();
    expect(statusLineInfo(paths).claude.state).toBe('applied');
  });
});

describe('temp files', () => {
  it('are named per process and call, and a failed write leaves none behind', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    failing.renameTo = 'settings.json';
    expect(() => applyStatusLine('claude', { paths, hasPwsh: false, now })).toThrow();
    expect(readdirSync(paths.claudeDir).filter((n) => n.includes('aie-tmp'))).toEqual([]);
  });

  it('a stale file of the old fixed name is not in the way', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    mkdirSync(join(paths.claudeDir, 'settings.json.aie-tmp'));
    applyStatusLine('claude', { paths, hasPwsh: false, now });
    expect(statusLineInfo(paths).claude.state).toBe('applied');
  });
});

describe('psCommand', () => {
  it('prefers pwsh, falls back to Windows PowerShell, quotes spaced paths', () => {
    expect(psCommand('C:\\Users\\a\\.claude\\statusline.ps1', true))
      .toBe('pwsh -NoProfile -ExecutionPolicy Bypass -File C:/Users/a/.claude/statusline.ps1');
    expect(psCommand('C:\\Users\\a b\\.claude\\statusline.ps1', false))
      .toBe('powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/a b/.claude/statusline.ps1"');
  });
});

describe('apply', () => {
  it('starts as none on a fresh PC and becomes applied', () => {
    expect(states()).toEqual({ claude: 'none', codex: 'none', agy: 'none' });
    for (const t of ['claude', 'codex', 'agy'] as const) applyStatusLine(t, { paths, hasPwsh: false, now });
    expect(states()).toEqual({ claude: 'applied', codex: 'applied', agy: 'applied' });
    expect(file(paths.claudeDir, 'statusline.ps1')).toBe(CLAUDE_STATUSLINE_PS1);
    expect(file(paths.agyDir, 'statusline.ps1')).toBe(AGY_STATUSLINE_PS1);
    const agy = JSON.parse(file(paths.agyDir, 'settings.json'));
    expect(agy.statusLine).toMatchObject({ type: 'command', enabled: true, stack_with_default: true });
  });

  it('keeps other claude settings and backs up the old file', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    const old = JSON.stringify({ model: 'opus', statusLine: { type: 'command', command: 'echo hi' } });
    writeFileSync(join(paths.claudeDir, 'settings.json'), old);
    expect(states().claude).toBe('other');

    applyStatusLine('claude', { paths, hasPwsh: true, now });
    const s = JSON.parse(file(paths.claudeDir, 'settings.json'));
    expect(s.model).toBe('opus');
    expect(s.statusLine.command).toMatch(/^pwsh .*statusline\.ps1$/);
    expect(readdirSync(paths.claudeDir)).toContain('settings.json.aie-bak-20261118-105000');
  });

  it('refuses to overwrite an unparseable settings.json', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), '{ broken');
    expect(() => applyStatusLine('claude', { paths, hasPwsh: true, now })).toThrow();
    expect(file(paths.claudeDir, 'settings.json')).toBe('{ broken');
  });

  it('counts a script that differs only in line endings as applied', () => {
    applyStatusLine('agy', { paths, hasPwsh: true, now });
    writeFileSync(join(paths.agyDir, 'statusline.ps1'), AGY_STATUSLINE_PS1.replace(/\r\n/g, '\n'));
    expect(states().agy).toBe('applied');
  });

  it('applying twice writes no extra backup', () => {
    applyStatusLine('codex', { paths, hasPwsh: false, now });
    applyStatusLine('codex', { paths, hasPwsh: false, now });
    expect(readdirSync(paths.codexDir).filter((n) => n.includes('aie-bak'))).toEqual([]);
  });
});

describe('revert', () => {
  it('is only offered after an apply', () => {
    expect(statusLineInfo(paths).agy.revertable).toBe(false);
    expect(() => revertStatusLine('agy', { paths, now })).toThrow();
    applyStatusLine('agy', { paths, hasPwsh: true, now });
    expect(statusLineInfo(paths).agy.revertable).toBe(true);
  });

  it('puts back the original statusLine and script but keeps settings changed since', () => {
    mkdirSync(paths.agyDir, { recursive: true });
    const origLine = { type: 'command', command: 'pwsh -File old.ps1', enabled: true };
    writeFileSync(join(paths.agyDir, 'settings.json'), JSON.stringify({ trustedWorkspaces: ['a'], statusLine: origLine }));
    writeFileSync(join(paths.agyDir, 'statusline.ps1'), 'old script');

    applyStatusLine('agy', { paths, hasPwsh: true, now });
    applyStatusLine('agy', { paths, hasPwsh: false, now }); // second apply keeps the first original
    const mid = JSON.parse(file(paths.agyDir, 'settings.json'));
    mid.trustedWorkspaces.push('b'); // agy edits its settings in between
    writeFileSync(join(paths.agyDir, 'settings.json'), JSON.stringify(mid));

    revertStatusLine('agy', { paths, now });
    const s = JSON.parse(file(paths.agyDir, 'settings.json'));
    expect(s.statusLine).toEqual(origLine);
    expect(s.trustedWorkspaces).toEqual(['a', 'b']);
    expect(file(paths.agyDir, 'statusline.ps1')).toBe('old script');
    expect(statusLineInfo(paths).agy).toEqual({ state: 'other', revertable: false });
  });

  it('removes what did not exist before', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus' }));
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    revertStatusLine('claude', { paths, now });
    expect(JSON.parse(file(paths.claudeDir, 'settings.json'))).toEqual({ model: 'opus' });
    expect(existsSync(join(paths.claudeDir, 'statusline.ps1'))).toBe(false);
    expect(states().claude).toBe('none');
  });

  it('restores codex [tui] lines, and drops a [tui] it created', () => {
    mkdirSync(paths.codexDir, { recursive: true });
    const withTui = 'model = "m"\n\n[tui]\ntheme = "x"\nstatus_line = ["model"]\n';
    writeFileSync(join(paths.codexDir, 'config.toml'), withTui);
    applyStatusLine('codex', { paths, hasPwsh: true, now });
    revertStatusLine('codex', { paths, now });
    expect(file(paths.codexDir, 'config.toml')).toBe('model = "m"\n\n[tui]\nstatus_line = ["model"]\ntheme = "x"\n');

    writeFileSync(join(paths.codexDir, 'config.toml'), 'model = "m"\n');
    applyStatusLine('codex', { paths, hasPwsh: true, now });
    revertStatusLine('codex', { paths, now });
    expect(file(paths.codexDir, 'config.toml')).toBe('model = "m"\n');
  });
});

describe('a settings file that cannot be read or written', () => {
  it('is never taken for "no file": the apply stops before touching anything', () => {
    // A folder where settings.json should be: reading fails (EISDIR), as a
    // locked file would. It must not be read as {} and replaced.
    mkdirSync(join(paths.claudeDir, 'settings.json'), { recursive: true });
    expect(() => applyStatusLine('claude', { paths, hasPwsh: false, now })).toThrow();
    expect(existsSync(join(paths.claudeDir, '.aie-statusline-original.json'))).toBe(false);
    expect(existsSync(join(paths.claudeDir, 'statusline.ps1'))).toBe(false);
    expect(states()['claude']).toBe('other');
  });

  it('same for codex config.toml', () => {
    mkdirSync(join(paths.codexDir, 'config.toml'), { recursive: true });
    expect(() => applyStatusLine('codex', { paths, hasPwsh: false, now })).toThrow();
    expect(existsSync(join(paths.codexDir, '.aie-statusline-original.json'))).toBe(false);
    expect(states()['codex']).toBe('other');
  });

  it('an apply that fails while writing leaves no "original" record that a later revert would trust', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    // The rename onto settings.json fails, so writing it fails.
    failing.renameTo = 'settings.json';
    expect(() => applyStatusLine('claude', { paths, hasPwsh: false, now })).toThrow();
    expect(existsSync(join(paths.claudeDir, '.aie-statusline-original.json'))).toBe(false);
    expect(JSON.parse(file(paths.claudeDir, 'settings.json')).statusLine.command).toBe('mine');
    // The script it had already written is taken away again.
    expect(existsSync(join(paths.claudeDir, 'statusline.ps1'))).toBe(false);
  });

  it('a failed apply puts back the statusline.ps1 the user already had', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    writeFileSync(join(paths.claudeDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    writeFileSync(join(paths.claudeDir, 'statusline.ps1'), 'Write-Host my own line');
    failing.renameTo = 'settings.json';
    expect(() => applyStatusLine('claude', { paths, hasPwsh: false, now })).toThrow();
    expect(file(paths.claudeDir, 'statusline.ps1')).toBe('Write-Host my own line');
    expect(existsSync(join(paths.claudeDir, '.aie-statusline-original.json'))).toBe(false);
  });
});

describe('a settings file that is a link', () => {
  it('is written through (the link and its other name both keep working), with a backup', () => {
    mkdirSync(paths.claudeDir, { recursive: true });
    const settings = join(paths.claudeDir, 'settings.json');
    const shared = join(root, 'dotfiles-settings.json');
    writeFileSync(shared, JSON.stringify({ model: 'opus' }));
    linkSync(shared, settings);
    applyStatusLine('claude', { paths, hasPwsh: true, now });
    expect(file(shared)).toBe(file(settings));
    expect(JSON.parse(file(shared))).toMatchObject({ model: 'opus', statusLine: { type: 'command' } });
    expect(lstatSync(settings).nlink).toBe(2);
    const bak = readdirSync(paths.claudeDir).find((n) => n.startsWith('settings.json.aie-bak-'))!;
    expect(JSON.parse(file(paths.claudeDir, bak))).toEqual({ model: 'opus' });
  });
});
