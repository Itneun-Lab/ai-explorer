import { afterEach, describe, expect, it } from 'vitest';
import { setRetiredTools } from './retiredTools.svelte';
import {
  buildCliOptions, cliOptionTabs, findBadExtraArgs, savedCliOptionTools, seedCliOptions,
} from './cliOptions';

afterEach(() => setRetiredTools([]));

describe('seedCliOptions', () => {
  it('defaults: yolo from the legacy global, codex --no-daemon on, no args, korean off', () => {
    const seeded = seedCliOptions({}, true);
    expect(seeded.claude).toEqual({ yolo: true, noDaemon: true, extraArgs: '', korean: false });
    expect(seeded.agy.yolo).toBe(true);
    expect(seedCliOptions({}, false).codex.yolo).toBe(false);
  });

  it('a saved value wins over the legacy global', () => {
    const seeded = seedCliOptions(
      { claude: { yolo: false, extraArgs: '--model x', korean: true }, codex: { noDaemon: false } }, true,
    );
    expect(seeded.claude).toEqual({ yolo: false, noDaemon: true, extraArgs: '--model x', korean: true });
    expect(seeded.codex.noDaemon).toBe(false);
    expect(seeded.codex.yolo).toBe(true);
  });

  it('agy never gets korean, even if saved', () => {
    expect(seedCliOptions({ agy: { korean: true } }, false).agy.korean).toBe(false);
  });
});

describe('buildCliOptions', () => {
  it('writes yolo for every CLI, noDaemon for codex only, trimmed extraArgs', () => {
    const local = seedCliOptions({}, false);
    local.claude.extraArgs = '  --model x  ';
    const out = buildCliOptions(local);
    expect(out.claude).toEqual({ extraArgs: '--model x', yolo: false });
    expect(out.codex).toEqual({ extraArgs: '', yolo: false, noDaemon: true });
    expect(out.agy).toEqual({ extraArgs: '', yolo: false });
  });

  it('writes korean only when on, and never for agy', () => {
    const local = seedCliOptions({}, false);
    local.claude.korean = true;
    local.agy.korean = true;
    const out = buildCliOptions(local);
    expect(out.claude?.korean).toBe(true);
    expect('korean' in (out.codex ?? {})).toBe(false);
    expect('korean' in (out.agy ?? {})).toBe(false);
  });

  it('leaves OpenCode out so the daemon keeps its saved entry', () => {
    expect('opencode' in buildCliOptions(seedCliOptions({}, false))).toBe(false);
  });

  it('leaves a retired CLI out', () => {
    setRetiredTools(['agy']);
    const out = buildCliOptions(seedCliOptions({}, false));
    expect(Object.keys(out).sort()).toEqual(['claude', 'codex']);
    expect(savedCliOptionTools()).toEqual(['claude', 'codex']);
  });
});

describe('cliOptionTabs', () => {
  it('lists every offered CLI', () => {
    expect(cliOptionTabs(seedCliOptions({}, false))).toEqual(['claude', 'codex', 'agy']);
  });

  it('drops a retired CLI', () => {
    setRetiredTools(['agy']);
    expect(cliOptionTabs(seedCliOptions({}, false))).toEqual(['claude', 'codex']);
  });
});

describe('findBadExtraArgs', () => {
  it('finds the first CLI whose arguments hold a shell metacharacter', () => {
    const local = seedCliOptions({}, false);
    expect(findBadExtraArgs(local)).toBeUndefined();
    local.agy.extraArgs = 'a & b';
    local.codex.extraArgs = 'a | b';
    expect(findBadExtraArgs(local)).toBe('codex');
  });

  it('flags a line break', () => {
    const local = seedCliOptions({}, false);
    local.claude.extraArgs = 'a\nb';
    expect(findBadExtraArgs(local)).toBe('claude');
  });

  it('ignores a retired CLI', () => {
    setRetiredTools(['agy']);
    const local = seedCliOptions({}, false);
    local.agy.extraArgs = 'a & b';
    expect(findBadExtraArgs(local)).toBeUndefined();
  });
});
