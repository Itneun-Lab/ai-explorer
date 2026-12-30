import { describe, expect, it } from 'vitest';
import { CLAUDE_MODEL_ALIASES, CLAUDE_MODEL_VERSIONS, claudeModelLabel, isValidEffort, isValidModel, modelBadge, modelFlags, stripModelArgs } from './tabModel.js';

describe('isValidModel', () => {
  it('takes model names of every CLI', () => {
    for (const m of ['opus', 'gpt-6.3-astra', 'opencode/big-pickle', 'claude-opus-5-5[1m]', 'a:b@c', 'x'.repeat(128)]) {
      expect(isValidModel(m), m).toBe(true);
    }
  });
  it('refuses flags, spaces, shell characters and long names', () => {
    for (const m of ['', '-x', '--dangerously-skip-permissions', 'a b', 'a&b', 'a"b', 'a|b', 'a^b', 'x'.repeat(129)]) {
      expect(isValidModel(m), m).toBe(false);
    }
  });
});

describe('claude names', () => {
  it('every one can go on a command line, once', () => {
    const all = [...CLAUDE_MODEL_ALIASES, ...CLAUDE_MODEL_VERSIONS];
    expect(all.every(isValidModel)).toBe(true);
    expect(new Set(all).size).toBe(all.length);
    // Each family can be kept on a version.
    for (const a of CLAUDE_MODEL_ALIASES) expect(CLAUDE_MODEL_VERSIONS.some((v) => v.startsWith(`claude-${a}-`)), a).toBe(true);
  });

  it('labels tell the version, and an alias as the latest', () => {
    expect(claudeModelLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(claudeModelLabel('claude-sonnet-5')).toBe('Sonnet 5');
    expect(claudeModelLabel('haiku')).toBe('최신 Haiku');
    expect(claudeModelLabel('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6[1m]');
  });
});

describe('isValidEffort', () => {
  it('per CLI', () => {
    expect(isValidEffort('claude', 'max')).toBe(true);
    expect(isValidEffort('claude', 'none')).toBe(false);
    expect(isValidEffort('agy', 'none')).toBe(true);
    expect(isValidEffort('codex', 'persistent')).toBe(true);
    expect(isValidEffort('codex', 'High')).toBe(false);
    expect(isValidEffort('codex', 'a-b')).toBe(false);
    expect(isValidEffort('opencode', 'high')).toBe(false);
    expect(isValidEffort('shell', 'high')).toBe(false);
  });
});

describe('modelFlags', () => {
  it('per CLI form', () => {
    expect(modelFlags('claude', { model: 'opus', effort: 'high' })).toBe('--model opus --effort high');
    expect(modelFlags('codex', { model: 'gpt-6.3-astra', effort: 'xhigh' }))
      .toBe('-m gpt-6.3-astra -c model_reasoning_effort="xhigh"');
    expect(modelFlags('agy', { model: 'gemini-4-neon-high', effort: 'low' })).toBe('--model gemini-4-neon-high --effort low');
    expect(modelFlags('opencode', { model: 'a/b', effort: 'high' })).toBe('-m a/b');
  });
  it('leaves out what is unset or invalid', () => {
    expect(modelFlags('claude', { model: null, effort: null })).toBe('');
    expect(modelFlags('claude', { model: null, effort: 'high' })).toBe('--effort high');
    expect(modelFlags('claude', { model: '--x', effort: 'none' })).toBe('');
    expect(modelFlags('shell', { model: 'opus', effort: 'high' })).toBe('');
    expect(modelFlags('claude', null)).toBe('');
  });
});

describe('stripModelArgs', () => {
  const m = { model: 'opus', effort: null };
  it('drops the model flags the tab replaces', () => {
    expect(stripModelArgs('claude', '--model x --verbose', m)).toBe('--verbose');
    expect(stripModelArgs('claude', '--model=x -v', m)).toBe('-v');
    expect(stripModelArgs('codex', '-m x --foo', m)).toBe('--foo');
    expect(stripModelArgs('codex', '-mx --foo', m)).toBe('--foo');
    expect(stripModelArgs('claude', '--add-dir "C:\\a b" --model x', m)).toBe('--add-dir "C:\\a b"');
  });
  it('drops codex -c model=… (it sets the model too), keeps the effort key', () => {
    expect(stripModelArgs('codex', '-c model="gpt-x" --foo', m)).toBe('--foo');
    expect(stripModelArgs('codex', '--config=model=gpt-x', m)).toBe('');
    expect(stripModelArgs('codex', '-c model_reasoning_effort=high', m)).toBe('-c model_reasoning_effort=high');
    expect(stripModelArgs('claude', '-c model=x', m)).toBe('-c model=x');
  });
  it('keeps -m for claude (not its model flag)', () => {
    expect(stripModelArgs('claude', '-m x', m)).toBe('-m x');
  });
  it('drops the effort flags the tab replaces', () => {
    const e = (tool: string): { model: null; effort: string } => ({ model: null, effort: tool === 'codex' ? 'high' : 'low' });
    expect(stripModelArgs('claude', '--effort low --verbose', e('claude'))).toBe('--verbose');
    expect(stripModelArgs('agy', '--effort=max', e('agy'))).toBe('');
    expect(stripModelArgs('codex', '-c model_reasoning_effort=high -c other=1', e('codex'))).toBe('-c other=1');
    expect(stripModelArgs('codex', '-c "model_reasoning_effort=high"', e('codex'))).toBe('');
    expect(stripModelArgs('codex', '--config model_reasoning_effort=high --x', e('codex'))).toBe('--x');
    expect(stripModelArgs('codex', '--model y', e('codex'))).toBe('--model y');
  });
  it('changes nothing without a tab choice', () => {
    expect(stripModelArgs('claude', '--model x', { model: null, effort: null })).toBe('--model x');
    expect(stripModelArgs('claude', '--model x', null)).toBe('--model x');
    expect(stripModelArgs('shell', '--model x', m)).toBe('--model x');
  });
});

describe('modelBadge', () => {
  it('joins what is set', () => {
    expect(modelBadge({ model: 'opus', effort: 'high' })).toBe('opus·high');
    expect(modelBadge({ model: 'opus', effort: null })).toBe('opus');
    expect(modelBadge({ model: null, effort: 'high' })).toBe('high');
    expect(modelBadge({ model: null, effort: null })).toBeNull();
    expect(modelBadge(undefined)).toBeNull();
  });
});
