import { describe, expect, it } from 'vitest';
import { effectiveCliFlags, isValidExtraArgs } from './cliOptions.js';
import { CODEX_INSTRUCTIONS } from './cliLanguage.js';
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
