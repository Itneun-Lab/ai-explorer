import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_TITLE_COMMAND, CLAUDE_HOOK_EVENTS, CliSignalSetup, agySettingsJson, claudeHooksJson, ensureSignalAssets,
  parseCodexNotify, userAgyTitle, userCodexNotify, type UserCommand,
} from './cliSignals.js';
import { effectiveCliFlags } from './cliOptions.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-sig-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A stand-in for aie-signal.exe (only its path and size matter here). */
const fakeExe = (dir = root, name = 'aie-signal.exe'): string => {
  const p = join(dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(p, 'MZ-not-really');
  return p;
};

describe('parseCodexNotify', () => {
  it('reads the top-level notify, basic and literal strings, one line or several', () => {
    expect(parseCodexNotify('model = "x"\nnotify = ["python", "C:\\\\n\\\\n.py", \'C:\\raw\\x\']\n')).toEqual(['python', 'C:\\n\\n.py', 'C:\\raw\\x']);
    expect(parseCodexNotify('notify = [\n  "a", # one\n  "b",\n]\n[tui]\nx = 1')).toEqual(['a', 'b']);
    expect(parseCodexNotify('notify = ["한글 \\u0041"]')).toEqual(['한글 A']);
  });

  it('none when there is none; a notify under a table is not codex\'s', () => {
    expect(parseCodexNotify('model = "x"\n')).toBeNull();
    expect(parseCodexNotify('[profiles.p]\nnotify = ["a"]\n')).toBeNull();
    expect(parseCodexNotify('')).toBeNull();
  });

  it('undefined for one it cannot read', () => {
    expect(parseCodexNotify('notify = "just a string"\n')).toBeUndefined();
    expect(parseCodexNotify('notify = ["a", 3]\n')).toBeUndefined();
    expect(parseCodexNotify('notify = ["unterminated\n')).toBeUndefined();
    expect(parseCodexNotify('"notify" = ["a"]\n')).toBeUndefined();
  });
});

describe('the user\'s own commands', () => {
  it('codex: none, a chain, or unknown', () => {
    const p = join(root, 'config.toml');
    expect(userCodexNotify(p)).toEqual({ kind: 'none' });
    writeFileSync(p, 'model = "x"\n');
    expect(userCodexNotify(p)).toEqual({ kind: 'none' });
    writeFileSync(p, 'notify = ["node", "n.js"]\n');
    expect(userCodexNotify(p)).toEqual({ kind: 'chain', chain: '["node","n.js"]' });
    writeFileSync(p, 'notify = notify_cmd\n');
    expect(userCodexNotify(p)).toEqual({ kind: 'unknown' });
  });

  it('codex: a notify that cmd.exe would read is left to codex (the answer text could run as a command)', () => {
    const p = join(root, 'config.toml');
    for (const first of ['C:\\t\\n.cmd', 'C:/t/N.BAT', 'n.cmd. ', 'cmd', 'CMD.EXE', 'C:\\Windows\\System32\\cmd.exe']) {
      writeFileSync(p, `notify = ['${first}', 'x']\n`);
      expect(userCodexNotify(p), first).toEqual({ kind: 'unknown' });
    }
    for (const first of ['C:\\t\\mycmd.exe', 'n.cmd.exe', 'cmdlet', 'python']) {
      writeFileSync(p, `notify = ['${first}', 'x.cmd']\n`);
      expect(userCodexNotify(p).kind, first).toBe('chain');
    }
  });

  it('agy: a title command is a chain, another kind of title is unknown', () => {
    const p = join(root, 'settings.json');
    expect(userAgyTitle(p)).toEqual({ kind: 'none' });
    writeFileSync(p, JSON.stringify({ statusLine: { type: 'command', command: 'x' } }));
    expect(userAgyTitle(p)).toEqual({ kind: 'none' });
    writeFileSync(p, JSON.stringify({ title: { type: 'command', command: 'my title.cmd "a b"' } }));
    expect(userAgyTitle(p)).toEqual({ kind: 'chain', chain: JSON.stringify('my title.cmd "a b"') });
    writeFileSync(p, JSON.stringify({ title: 'static' }));
    expect(userAgyTitle(p)).toEqual({ kind: 'unknown' });
    // Broken JSON is theirs, not "no title": ours must not hide it.
    writeFileSync(p, '{ not json');
    expect(userAgyTitle(p)).toEqual({ kind: 'unknown' });
  });

  it('a file that is there but cannot be read is unknown, only a missing one is none', () => {
    // A directory in the file's place: readFileSync fails with EISDIR (a locked file fails the same way).
    const dir = join(root, 'as-dir');
    mkdirSync(dir);
    expect(userCodexNotify(dir)).toEqual({ kind: 'unknown' });
    expect(userAgyTitle(dir)).toEqual({ kind: 'unknown' });
    expect(userCodexNotify(join(root, 'missing', 'config.toml'))).toEqual({ kind: 'none' });
    expect(userAgyTitle(join(root, 'missing', 'settings.json'))).toEqual({ kind: 'none' });
  });
});

describe('assets', () => {
  it('claude hooks: the four events, async, exec form (no shell, no quoting)', () => {
    const exe = 'C:\\Apps\\AI Explorer\\resources\\bin\\aie-signal.exe';
    const j = JSON.parse(claudeHooksJson(exe)) as { hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>> };
    expect(Object.keys(j.hooks)).toEqual([...CLAUDE_HOOK_EVENTS]);
    for (const ev of CLAUDE_HOOK_EVENTS) {
      expect(j.hooks[ev]![0]!.hooks[0]).toEqual({ type: 'command', command: exe, args: ['claude', ev], async: true });
    }
  });

  it('agy settings: the command names the tab\'s variable, never a path (agy mangles quotes)', () => {
    expect(AGY_TITLE_COMMAND).toBe('%AIE_SIGNAL_CMD% agy title');
    expect(JSON.parse(agySettingsJson())).toEqual({ title: { type: 'command', command: '%AIE_SIGNAL_CMD% agy title' } });
  });

  it('writes the plugin and the agy settings under cli-signals, once', () => {
    const exe = fakeExe(join(root, 'bin'));
    const a = ensureSignalAssets(root, exe)!;
    expect(a.claudePlugin).toBe(join(root, 'cli-signals', 'claude-plugin'));
    expect(JSON.parse(readFileSync(join(a.claudePlugin, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('ai-explorer-signals');
    expect(readFileSync(join(a.claudePlugin, 'hooks', 'hooks.json'), 'utf8')).toBe(claudeHooksJson(exe));
    expect(readFileSync(a.agySettings, 'utf8')).toBe(agySettingsJson());
    expect(ensureSignalAssets(root, exe)).toEqual(a);
  });

  it('a failed write leaves no temp file behind', () => {
    const exe = fakeExe(join(root, 'bin'));
    // A folder where the agy settings file goes: the rename onto it fails.
    mkdirSync(join(root, 'cli-signals', 'agy-settings.json'), { recursive: true });
    expect(ensureSignalAssets(root, exe)).toBeNull();
    const left = (d: string): string[] => readdirSync(d, { recursive: true }).map(String).filter((n) => n.includes('.tmp'));
    expect(left(join(root, 'cli-signals'))).toEqual([]);
  });

  it('a stale temp file of the old fixed name does not stop a write', () => {
    const exe = fakeExe(join(root, 'bin'));
    mkdirSync(join(root, 'cli-signals', 'agy-settings.json.tmp'), { recursive: true });
    expect(ensureSignalAssets(root, exe)).not.toBeNull();
    expect(readFileSync(join(root, 'cli-signals', 'agy-settings.json'), 'utf8')).toBe(agySettingsJson());
  });

  it('a path with a character that breaks the command line: nothing', () => {
    expect(ensureSignalAssets(root, join(root, "it's", 'aie-signal.exe'))).toBeNull();
    expect(ensureSignalAssets(root, join(root, '100%', 'aie-signal.exe'))).toBeNull();
  });

  it('a folder with a space or Hangul in its name needs nothing special: claude uses exec form, agy the variable', () => {
    const exe = fakeExe(join(root, 'AI Explorer 한글', 'resources', 'bin'));
    const a = ensureSignalAssets(root, exe)!;
    expect(JSON.parse(readFileSync(join(a.claudePlugin, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop[0].hooks[0].command).toBe(exe);
    expect(readFileSync(a.agySettings, 'utf8')).not.toContain('AI Explorer');
  });
});

describe('CliSignalSetup (what a tab starts with)', () => {
  const setup = (over: { enabled?: boolean; pipe?: string | null; exe?: string | null; codex?: UserCommand; agy?: UserCommand } = {}): CliSignalSetup => {
    const exe = over.exe === undefined ? fakeExe(join(root, 'bin')) : over.exe;
    return new CliSignalSetup({
      root,
      enabled: () => over.enabled ?? true,
      pipe: () => (over.pipe === undefined ? '\\\\.\\pipe\\p' : over.pipe),
      exe: () => exe,
      codexNotify: () => over.codex ?? { kind: 'none' },
      agyTitle: () => over.agy ?? { kind: 'none' },
    });
  };

  it('claude: the plugin folder and the pipe', () => {
    const t = setup().forTool('claude')!;
    expect(t.flags).toBe(`--plugin-dir "${join(root, 'cli-signals', 'claude-plugin')}"`);
    expect(t.env).toEqual({ AIE_SIGNAL_PIPE: '\\\\.\\pipe\\p' });
  });

  it('codex: notify as a TOML literal array inside one quoted argument', () => {
    const t = setup().forTool('codex')!;
    expect(t.flags).toBe(`-c "notify=['${join(root, 'bin', 'aie-signal.exe')}','codex','notify']"`);
    expect(t.env['AIE_SIGNAL_CHAIN']).toBeUndefined();
  });

  it('agy: the settings file, and the exe in a variable of the tab (quoted, as cmd expands it)', () => {
    const t = setup().forTool('agy')!;
    expect(t.flags).toBe(`--settings "${join(root, 'cli-signals', 'agy-settings.json')}"`);
    expect(t.env['AIE_SIGNAL_CMD']).toBe(`"${join(root, 'bin', 'aie-signal.exe')}"`);
    expect(setup().forTool('claude')!.env['AIE_SIGNAL_CMD']).toBeUndefined();
  });

  it('chains the user\'s own notify and title; leaves a CLI alone when theirs can\'t be read', () => {
    expect(setup({ codex: { kind: 'chain', chain: '["node","n.js"]' } }).forTool('codex')!.env['AIE_SIGNAL_CHAIN']).toBe('["node","n.js"]');
    expect(setup({ agy: { kind: 'chain', chain: '"t.cmd"' } }).forTool('agy')!.env['AIE_SIGNAL_CHAIN']).toBe('"t.cmd"');
    expect(setup({ codex: { kind: 'unknown' } }).forTool('codex')).toBeNull();
    expect(setup({ agy: { kind: 'unknown' } }).forTool('agy')).toBeNull();
    // claude has nothing of theirs to replace
    expect(setup({ codex: { kind: 'unknown' } }).forTool('claude')).not.toBeNull();
  });

  it('off, no pipe, no exe, another tool: nothing', () => {
    for (const t of ['claude', 'codex', 'agy']) {
      expect(setup({ enabled: false }).forTool(t), `off ${t}`).toBeNull();
      expect(setup({ pipe: null }).forTool(t), `no pipe ${t}`).toBeNull();
      expect(setup({ exe: null }).forTool(t), `no exe ${t}`).toBeNull();
    }
    expect(setup().forTool('shell')).toBeNull();
    expect(setup().forTool('opencode')).toBeNull();
    // and nothing is written
    const s = new CliSignalSetup({ root: join(root, 'off'), enabled: () => false, pipe: () => 'p', exe: () => fakeExe(join(root, 'bin')) });
    s.forTool('claude');
    expect(existsSync(join(root, 'off'))).toBe(false);
  });

  it('exeMissing: on with no aie-signal.exe (quarantined) — not when off or when it is there', () => {
    expect(setup({ exe: null }).exeMissing()).toBe(true);
    expect(setup({ exe: null }).forTool('claude')).toBeNull();
    expect(setup({ exe: null, enabled: false }).exeMissing()).toBe(false);
    expect(setup().exeMissing()).toBe(false);
  });
});

describe('effectiveCliFlags with signals', () => {
  const sig = (tool: string): string | null => `--sig-${tool}`;

  it('adds the flags of the tools that have them, before the user\'s own', () => {
    expect(effectiveCliFlags('claude', { claude: { extraArgs: '--model x' } }, false, undefined, sig).extraFlags).toBe('--sig-claude --model x');
    expect(effectiveCliFlags('codex', undefined, false, undefined, sig).extraFlags).toBe('--no-daemon --sig-codex');
    expect(effectiveCliFlags('agy', undefined, false, undefined, sig).extraFlags).toBe('--sig-agy');
  });

  it('beside the Korean option: both plugin folders and both -c, ours before the user\'s', () => {
    const lang = () => ({ claudeSettings: 'C:\\k\\s.json', claudePlugin: 'C:\\k\\plugin' });
    const opts = { claude: { korean: true, extraArgs: '--model x' }, codex: { korean: true } };
    expect(effectiveCliFlags('claude', opts, false, lang, sig).extraFlags)
      .toBe('--sig-claude --settings "C:\\k\\s.json" --plugin-dir "C:\\k\\plugin" --model x');
    const codex = effectiveCliFlags('codex', opts, false, lang, sig).extraFlags;
    expect(codex.startsWith('--no-daemon --sig-codex -c developer_instructions=')).toBe(true);
  });

  it('nothing for other tools, or when off (null or no source)', () => {
    expect(effectiveCliFlags('shell', undefined, false, undefined, sig).extraFlags).toBe('');
    expect(effectiveCliFlags('claude', undefined, false, undefined, () => null).extraFlags).toBe('');
    expect(effectiveCliFlags('claude', undefined, false, undefined, () => '').extraFlags).toBe('');
    expect(effectiveCliFlags('claude', undefined, false).extraFlags).toBe('');
  });
});
