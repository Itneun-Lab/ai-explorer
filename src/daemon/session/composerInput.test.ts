import { describe, expect, it, vi } from 'vitest';
import { ComposerInput, type ComposerTab } from './composerInput.js';
import { UNKNOWN } from './inputDraft.js';
import type { WorkInfo } from './workState.js';

const BACKSPACE = '\x7f';

function setup(over: { tracked?: boolean; working?: boolean } = {}) {
  let t = 1000;
  const tab: ComposerTab = { keyedAt: undefined, inputGen: 0, draft: 0, draftAt: undefined, typedAt: undefined };
  const tracked = { v: over.tracked ?? true };
  const work = {
    isTracked: () => tracked.v,
    noteInterrupt: vi.fn(),
    get: () => (over.working ? ({ state: 'working', since: 1 } as WorkInfo) : null),
  };
  const input = new ComposerInput({ now: () => t, work, held: (id) => (id === 't1' ? tab : undefined) });
  return { input, tab, work, tracked, tick: (ms: number) => { t += ms; } };
}

describe('ComposerInput.noteInput', () => {
  it('typing makes a draft, the user\'s keys are counted and dated, and Enter empties it', () => {
    const s = setup();
    const keys: string[] = [];
    s.input.onUserKey((id) => keys.push(id));
    s.input.noteInput('t1', 'hel', false);
    expect(s.input.hasDraft('t1')).toBe(true);
    expect(s.input.inputGeneration('t1')).toBe(1);
    expect(s.input.lastKeyedAt('t1')).toBe(1000);
    expect(s.input.lastTypedAt('t1')).toBe(1000);
    expect(keys).toEqual(['t1']);
    s.tick(500);
    s.input.noteInput('t1', 'lo', false);
    expect(s.input.draftSince('t1')).toBe(1500);
    s.input.noteInput('t1', '\r', false);
    expect(s.input.hasDraft('t1')).toBe(false);
    expect(s.input.draftSince('t1')).toBeNull();
  });

  it('text typed and erased again is not a draft', () => {
    const s = setup();
    s.input.noteInput('t1', 'ab', false);
    s.input.noteInput('t1', BACKSPACE + BACKSPACE, false);
    expect(s.input.hasDraft('t1')).toBe(false);
  });

  it('mouse and focus reports are not typing: no typed time, no key, no draft', () => {
    const s = setup();
    s.input.noteInput('t1', '\x1b[I', true);
    expect(s.input.lastTypedAt('t1')).toBeNull();
    expect(s.input.lastKeyedAt('t1')).toBeNull();
    expect(s.input.inputGeneration('t1')).toBe(0);
    expect(s.input.hasDraft('t1')).toBe(false);
  });

  it('the terminal answering the CLI is not a key either, but a click may move the cursor', () => {
    const s = setup();
    s.input.noteInput('t1', '\x1b[?1;2c', false);
    expect(s.input.lastKeyedAt('t1')).toBeNull();
    expect(s.input.inputGeneration('t1')).toBe(0);
  });

  it('Esc and Ctrl+C are told to the work state', () => {
    const s = setup();
    s.input.noteInput('t1', '\x03', false);
    expect(s.work.noteInterrupt).toHaveBeenCalledWith('t1');
  });

  it('a tab the work state does not watch is left alone', () => {
    const s = setup({ tracked: false });
    s.input.noteInput('t1', 'abc', false);
    expect(s.tab).toMatchObject({ keyedAt: undefined, inputGen: 0, draft: 0, typedAt: undefined });
  });

  it('a key listener that throws does not stop the rest', () => {
    const s = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = vi.fn();
    s.input.onUserKey(() => { throw new Error('boom'); });
    s.input.onUserKey(after);
    s.input.noteInput('t1', 'x', false);
    expect(after).toHaveBeenCalledTimes(1);
    expect(s.input.hasDraft('t1')).toBe(true);
    err.mockRestore();
  });

  it('Tab fills the composer while the CLI rests, but not while it works', () => {
    const resting = setup();
    resting.input.noteInput('t1', '\t', false);
    expect(resting.input.hasDraft('t1')).toBe(true);
    const working = setup({ working: true });
    working.input.noteInput('t1', '\t', false);
    expect(working.input.hasDraft('t1')).toBe(false);
  });
});

describe('ComposerInput.setDraft / markTyped / onWork', () => {
  it('dates the draft when it changes while above 0, and forgets it at 0', () => {
    const s = setup();
    s.input.setDraft('t1', UNKNOWN);
    expect(s.tab.draftAt).toBe(1000);
    s.tick(50);
    s.input.setDraft('t1', UNKNOWN); // no change
    expect(s.tab.draftAt).toBe(1000);
    s.input.setDraft('t1', 0);
    expect(s.tab.draftAt).toBeUndefined();
  });

  it('a draft that nobody typed (a schedule\'s paste) is dated by when the guess changed', () => {
    const s = setup();
    s.tick(777);
    s.input.setDraft('t1', UNKNOWN);
    expect(s.input.draftSince('t1')).toBe(1777);
  });

  it('markTyped dates the tab without counting a key', () => {
    const s = setup();
    s.input.markTyped('t1');
    expect(s.input.lastTypedAt('t1')).toBe(1000);
    expect(s.input.lastKeyedAt('t1')).toBeNull();
  });

  it('work starting empties the draft; the tab ending forgets when it was typed into', () => {
    const s = setup();
    s.input.noteInput('t1', 'abc', false);
    s.input.onWork('t1', { state: 'done', since: 1 });
    expect(s.input.hasDraft('t1')).toBe(true);
    s.input.onWork('t1', { state: 'working', since: 2 });
    expect(s.input.hasDraft('t1')).toBe(false);
    expect(s.input.lastTypedAt('t1')).toBe(1000);
    s.input.onWork('t1', null);
    expect(s.input.lastTypedAt('t1')).toBeNull();
  });

  it('readings of a tab it does not hold are empty', () => {
    const s = setup();
    expect(s.input.hasDraft('x')).toBe(false);
    expect(s.input.draftSince('x')).toBeNull();
    expect(s.input.lastKeyedAt('x')).toBeNull();
    expect(s.input.inputGeneration('x')).toBe(0);
    expect(() => { s.input.setDraft('x', 1); s.input.markTyped('x'); s.input.noteInput('x', 'a', false); }).not.toThrow();
  });
});
