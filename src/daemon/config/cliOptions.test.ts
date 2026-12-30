import { describe, expect, it } from 'vitest';
import { effectiveCliFlags, isValidExtraArgs } from './cliOptions.js';
import { CODEX_INSTRUCTIONS } from './cliLanguage.js';
import { CODEX_HANDOFF_INSTRUCTIONS } from './handoffStart.js';
import { managesOwnSession } from '../session/conversations.js';

describe('effectiveCliFlags', () => {
  it('codex defaults to --no-daemon and legacy yolo when cliOptions is absent', () => {
    expect(effectiveCliFlags('codex', undefined, undefined)).toEqual({ yolo: false, extraFlags: '--no-daemon' });
    expect(effectiveCliFlags('codex', undefined, true)).toEqual({ yolo: true, extraFlags: '--no-daemon' });
  });

  it('legacy global yolo applies to every YOLO-capable CLI until per-CLI values exist', () => {
    expect(effectiveCliFlags('claude', undefined, true).yolo).toBe(true);
    expect(effectiveCliFlags('agy', {}, true).yolo).toBe(true);
    expect(effectiveCliFlags('opencode', undefined, true).yolo).toBe(false);
    expect(effectiveCliFlags('shell', undefined, true)).toEqual({ yolo: false, extraFlags: '' });
  });

  it('per-CLI yolo overrides the legacy value independently', () => {
    const o = { claude: { yolo: false }, codex: { yolo: true } };
    expect(effectiveCliFlags('claude', o, true).yolo).toBe(false);
    expect(effectiveCliFlags('codex', o, false).yolo).toBe(true);
  });

  it('noDaemon=false drops --no-daemon; extra args are appended trimmed', () => {
    expect(effectiveCliFlags('codex', { codex: { noDaemon: false } }, false).extraFlags).toBe('');
    expect(effectiveCliFlags('codex', { codex: { extraArgs: '  --model gpt-5 ' } }, false).extraFlags)
      .toBe('--no-daemon --model gpt-5');
    expect(effectiveCliFlags('claude', { claude: { extraArgs: '--model opus' } }, false).extraFlags).toBe('--model opus');
  });

  it('ignores extra args containing cmd.exe metacharacters (hand-edited config)', () => {
    expect(effectiveCliFlags('claude', { claude: { extraArgs: '--x & del *' } }, false).extraFlags).toBe('');
  });
});

describe('effectiveCliFlags — 한국어로 답하기', () => {
  const lang = { claudeSettings: 'C:\\r\\cli-language\\claude-korean.json', claudePlugin: 'C:\\r\\cli-language\\claude-korean-plugin' };
  const CLAUDE_LANG = `--settings "${lang.claudeSettings}" --plugin-dir "${lang.claudePlugin}"`;
  const CODEX_LANG = `-c developer_instructions="${CODEX_INSTRUCTIONS}"`;

  it('claude: quoted --settings/--plugin-dir, before the user args', () => {
    const o = { claude: { korean: true, extraArgs: '--model opus' } };
    expect(effectiveCliFlags('claude', o, false, lang).extraFlags).toBe(`${CLAUDE_LANG} --model opus`);
    expect(effectiveCliFlags('claude', { claude: { korean: true } }, false, () => lang).extraFlags).toBe(CLAUDE_LANG);
  });

  it('codex: after --no-daemon, before the user args; no parentheses or inner quotes', () => {
    const o = { codex: { korean: true, extraArgs: '--model gpt-5' } };
    expect(effectiveCliFlags('codex', o, false, lang).extraFlags).toBe(`--no-daemon ${CODEX_LANG} --model gpt-5`);
    expect(CODEX_INSTRUCTIONS).not.toMatch(/[()"]/);
    // codex needs no claude assets
    expect(effectiveCliFlags('codex', { codex: { korean: true } }, false).extraFlags).toBe(`--no-daemon ${CODEX_LANG}`);
  });

  it('off or absent gives today\'s output for every tool', () => {
    for (const t of ['claude', 'codex', 'agy', 'opencode', 'shell']) {
      const base = effectiveCliFlags(t, { [t]: { extraArgs: '--x' } }, false);
      expect(effectiveCliFlags(t, { [t]: { extraArgs: '--x', korean: false } }, false, lang)).toEqual(base);
      expect(effectiveCliFlags(t, { [t]: { extraArgs: '--x' } }, false, lang)).toEqual(base);
    }
  });

  it('agy and opencode ignore the option', () => {
    for (const t of ['agy', 'opencode']) {
      expect(effectiveCliFlags(t, { [t]: { korean: true } }, false, lang).extraFlags).toBe('');
    }
  });

  it('assets null (writing failed) means no claude language flags', () => {
    expect(effectiveCliFlags('claude', { claude: { korean: true } }, false, null).extraFlags).toBe('');
    expect(effectiveCliFlags('claude', { claude: { korean: true } }, false, () => null).extraFlags).toBe('');
  });

  it('only asks for the assets when claude has the option on', () => {
    let calls = 0;
    const f = () => { calls++; return lang; };
    effectiveCliFlags('claude', undefined, false, f);
    effectiveCliFlags('codex', { codex: { korean: true } }, false, f);
    effectiveCliFlags('claude', { claude: { korean: false } }, false, f);
    expect(calls).toBe(0);
    effectiveCliFlags('claude', { claude: { korean: true } }, false, f);
    expect(calls).toBe(1);
  });

  it('the claude flags do not make the app think the user picks the conversation', () => {
    const flags = effectiveCliFlags('claude', { claude: { korean: true } }, false, lang).extraFlags;
    expect(managesOwnSession(flags)).toBe(false);
  });
});

describe('isValidExtraArgs', () => {
  it('accepts plain flags and quoted values, rejects shell metacharacters', () => {
    expect(isValidExtraArgs('--model "gpt 5" -c key=value')).toBe(true);
    for (const bad of ['a & b', 'a | b', 'a > f', 'a < f', 'a ^ b', 'a\nb']) expect(isValidExtraArgs(bad)).toBe(false);
    expect(isValidExtraArgs('x'.repeat(301))).toBe(false);
  });
});

describe('effectiveCliFlags — 탭별 모델·effort', () => {
  const lang = { claudeSettings: 'C:\\r\\cli-language\\claude-korean.json', claudePlugin: 'C:\\r\\cli-language\\claude-korean-plugin' };
  const CODEX_LANG = `-c developer_instructions="${CODEX_INSTRUCTIONS}"`;

  it('claude: the tab\'s choice replaces --model in the user args and keeps the rest', () => {
    const o = { claude: { extraArgs: '--model sonnet --verbose' } };
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, { model: 'opus', effort: 'high' }).extraFlags)
      .toBe('--model opus --effort high --verbose');
    // Only what the tab sets is replaced: an effort the tab leaves alone stays the user's.
    const p = { claude: { extraArgs: '--model sonnet --effort low' } };
    expect(effectiveCliFlags('claude', p, false, undefined, undefined, { model: 'opus', effort: null }).extraFlags)
      .toBe('--model opus --effort low');
  });

  it('codex: after --no-daemon and the Korean option, before the user args', () => {
    const o = { codex: { korean: true, extraArgs: '-m gpt-5 --foo' } };
    expect(effectiveCliFlags('codex', o, false, lang, undefined, { model: 'gpt-6.3-astra', effort: 'xhigh' }).extraFlags)
      .toBe(`--no-daemon ${CODEX_LANG} -m gpt-6.3-astra -c model_reasoning_effort="xhigh" --foo`);
  });

  it('comes after the signal flags and the claude Korean flags, before the user args', () => {
    const o = { claude: { korean: true, extraArgs: '--verbose' } };
    expect(effectiveCliFlags('claude', o, false, lang, () => '--sig', { model: 'opus', effort: 'max' }).extraFlags)
      .toBe(`--sig --settings "${lang.claudeSettings}" --plugin-dir "${lang.claudePlugin}" --model opus --effort max --verbose`);
  });

  it('agy and opencode: their own forms; opencode takes no effort', () => {
    expect(effectiveCliFlags('agy', undefined, false, undefined, undefined, { model: 'gemini-3-pro-high', effort: 'none' }).extraFlags)
      .toBe('--model gemini-3-pro-high --effort none');
    expect(effectiveCliFlags('opencode', undefined, false, undefined, undefined, { model: 'opencode/big-pickle', effort: 'high' }).extraFlags)
      .toBe('-m opencode/big-pickle');
  });

  it('a tab started through another command, a shell tab and an unknown CLI get nothing', () => {
    const t = { model: 'opus', effort: 'high' };
    const o = { claude: { extraArgs: '--model sonnet' } };
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, { ...t, command: 'cmd' }).extraFlags).toBe('--model sonnet');
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, { ...t, command: 'claude-dev' }).extraFlags).toBe('--model sonnet');
    expect(effectiveCliFlags('shell', undefined, false, undefined, undefined, t).extraFlags).toBe('');
    expect(effectiveCliFlags('cursor', undefined, false, undefined, undefined, t).extraFlags).toBe('');
  });

  it('a command that is the tool itself (any case) or none still counts', () => {
    const t = { model: 'opus', effort: null };
    expect(effectiveCliFlags('claude', undefined, false, undefined, undefined, { ...t, command: 'Claude' }).extraFlags).toBe('--model opus');
    expect(effectiveCliFlags('claude', undefined, false, undefined, undefined, { ...t, command: null }).extraFlags).toBe('--model opus');
  });

  it('a value that fails the check is ignored (a hand-edited session.db), and the user args stay whole', () => {
    const o = { claude: { extraArgs: '--model sonnet' } };
    for (const bad of ['--dangerously-skip-permissions', 'a b', 'a&b', 'a"b', 'x'.repeat(129), '']) {
      expect(effectiveCliFlags('claude', o, false, undefined, undefined, { model: bad, effort: null }).extraFlags, bad)
        .toBe('--model sonnet');
    }
    // An effort the CLI doesn't have: claude has no "none", opencode no effort at all.
    expect(effectiveCliFlags('claude', undefined, false, undefined, undefined, { model: 'opus', effort: 'none' }).extraFlags)
      .toBe('--model opus');
    expect(effectiveCliFlags('codex', { codex: { noDaemon: false } }, false, undefined, undefined, { model: null, effort: 'a-b' }).extraFlags).toBe('');
  });

  it('without a tab, or with an empty one, the output is as before', () => {
    const o = { claude: { extraArgs: '--model sonnet' } };
    const base = effectiveCliFlags('claude', o, false);
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, undefined)).toEqual(base);
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, { model: null, effort: null, command: null })).toEqual(base);
  });

  it('user args that are only the replaced flags leave no stray space', () => {
    const o = { claude: { extraArgs: '--model sonnet' } };
    expect(effectiveCliFlags('claude', o, false, undefined, undefined, { model: 'opus' }).extraFlags).toBe('--model opus');
  });

  it('the flags don\'t make claude or agy pick their own conversation (the plan and the checks agree)', () => {
    for (const tool of ['claude', 'agy'] as const) {
      const flags = effectiveCliFlags(tool, undefined, false, undefined, undefined, { model: 'opus', effort: 'max' }).extraFlags;
      expect(managesOwnSession(flags), tool).toBe(false);
    }
  });
});

describe('reading docs/handoff.md first (codex)', () => {
  const flags = (tool: string, korean: boolean, handoff: (replaced: boolean) => boolean): string =>
    effectiveCliFlags(tool, { [tool]: { korean, extraArgs: '--x' } }, false, null, undefined, undefined, handoff).extraFlags;

  it('is one developer_instructions flag, together with the Korean one', () => {
    expect(flags('codex', false, () => true)).toBe(`--no-daemon -c developer_instructions="${CODEX_HANDOFF_INSTRUCTIONS}" --x`);
    expect(flags('codex', true, () => true))
      .toBe(`--no-daemon -c developer_instructions="${CODEX_INSTRUCTIONS} ${CODEX_HANDOFF_INSTRUCTIONS}" --x`);
    expect(flags('codex', true, () => false)).toBe(`--no-daemon -c developer_instructions="${CODEX_INSTRUCTIONS}" --x`);
    expect(flags('codex', false, () => false)).toBe('--no-daemon --x');
  });

  it("says whether the user's own are replaced anyway, and is not asked for other CLIs", () => {
    const asked: boolean[] = [];
    const h = (r: boolean): boolean => { asked.push(r); return true; };
    flags('codex', true, h);
    flags('codex', false, h);
    expect(asked).toEqual([true, false]);
    expect(flags('claude', false, h)).toBe('--x');
    expect(flags('agy', false, h)).toBe('--x');
    expect(asked).toHaveLength(2);
  });
});
