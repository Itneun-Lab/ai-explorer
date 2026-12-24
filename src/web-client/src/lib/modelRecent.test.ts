import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECENT_MODELS_MAX, recentModels, rememberModel } from './modelRecent';

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); window.localStorage.clear(); });

describe('modelRecent', () => {
  it('has nothing before a model was picked', () => {
    expect(recentModels('claude')).toEqual([]);
  });

  it('keeps the newest first, and a repeat moves up instead of being listed twice', () => {
    rememberModel('claude', 'opus');
    rememberModel('claude', 'sonnet');
    rememberModel('claude', 'haiku');
    expect(recentModels('claude')).toEqual(['haiku', 'sonnet', 'opus']);
    rememberModel('claude', 'opus');
    expect(recentModels('claude')).toEqual(['opus', 'haiku', 'sonnet']);
  });

  it('keeps the 5 most recent and drops the oldest', () => {
    for (const m of ['a1', 'b2', 'c3', 'd4', 'e5', 'f6']) rememberModel('codex', m);
    expect(RECENT_MODELS_MAX).toBe(5);
    expect(recentModels('codex')).toEqual(['f6', 'e5', 'd4', 'c3', 'b2']);
  });

  it('is kept per CLI, under aie.recentModels.<tool>', () => {
    rememberModel('claude', 'opus');
    rememberModel('codex', 'gpt-5.5');
    expect(recentModels('claude')).toEqual(['opus']);
    expect(recentModels('codex')).toEqual(['gpt-5.5']);
    expect(JSON.parse(window.localStorage.getItem('aie.recentModels.claude')!)).toEqual(['opus']);
  });

  it('ignores an empty name', () => {
    rememberModel('claude', '');
    expect(recentModels('claude')).toEqual([]);
    expect(window.localStorage.getItem('aie.recentModels.claude')).toBeNull();
  });

  it('reads what is not a list of names as nothing', () => {
    window.localStorage.setItem('aie.recentModels.claude', '{not json');
    expect(recentModels('claude')).toEqual([]);
    window.localStorage.setItem('aie.recentModels.claude', '{"a":1}');
    expect(recentModels('claude')).toEqual([]);
    window.localStorage.setItem('aie.recentModels.claude', JSON.stringify(['opus', 3, '', null, 'sonnet']));
    expect(recentModels('claude')).toEqual(['opus', 'sonnet']);
  });

  it('never throws when the storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(recentModels('claude')).toEqual([]);
    expect(() => rememberModel('claude', 'opus')).not.toThrow();
  });
});
