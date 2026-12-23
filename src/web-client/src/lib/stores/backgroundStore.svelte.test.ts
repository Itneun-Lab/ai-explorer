import { describe, expect, it } from 'vitest';
import { BackgroundStore } from './backgroundStore.svelte';
import { backgroundTitle } from '../backgroundText';

describe('BackgroundStore', () => {
  it('a full list replaces what was there; changes add, update and drop', () => {
    const s = new BackgroundStore();
    s.apply({ items: [{ id: 'old', names: ['x.exe'] }] });
    s.apply({ full: true, items: [{ id: 'a', names: ['node.exe'] }, { id: 'g', gone: true }] });
    expect(s.get('old')).toBeNull();
    expect(s.get('a')).toEqual({ names: ['node.exe'] });
    s.apply({ items: [{ id: 'b', names: [], agents: 2 }, { id: 'a', names: ['bash.exe', 'node.exe'] }] });
    expect(s.get('b')).toEqual({ names: [], agents: 2 });
    expect(s.get('a')?.names).toEqual(['bash.exe', 'node.exe']);
    s.apply({ items: [{ id: 'a', gone: true }] });
    expect(s.get('a')).toBeNull();
  });
});

describe('backgroundTitle', () => {
  it('says what runs: counts the CLI reported, then the programs', () => {
    expect(backgroundTitle({ names: ['bash.exe', 'node.exe'], shells: 1 }))
      .toBe('출력 없이 백그라운드에서 실행 중\n셸 1개\nbash.exe, node.exe');
    expect(backgroundTitle({ names: [], agents: 2 })).toBe('출력 없이 백그라운드에서 실행 중\n에이전트 2개');
    expect(backgroundTitle({ names: ['pwsh.exe'], tasks: 1 })).toBe('출력 없이 백그라운드에서 실행 중\n작업 1개\npwsh.exe');
    expect(backgroundTitle({ names: ['node.exe'] })).toBe('출력 없이 백그라운드에서 실행 중\nnode.exe');
  });
});
