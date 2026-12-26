import { describe, expect, it, vi } from 'vitest';
import { ProcessWatch, type ProcessWatchHost, type WatchedTab } from './processWatch.js';
import type { WorkInfo } from './workState.js';

const working: WorkInfo = { state: 'working', since: 1 };
const done: WorkInfo = { state: 'done', since: 2, runMs: 5000 };
const idle: WorkInfo = { state: 'idle', since: 3 };

function setup(over: { tracked?: boolean; names?: Map<number, string> | null | 'throw'; live?: boolean } = {}) {
  const tab: WatchedTab = { ptyId: 'pty-1', live: over.live ?? true, baseline: undefined, worked: false };
  const state: { pids: number[]; tracked: boolean; names: Map<number, string> | null | 'throw' } = {
    pids: [10, 11],
    tracked: over.tracked ?? true,
    names: over.names === undefined ? new Map([[10, 'cmd.exe'], [11, 'claude.exe']]) : over.names,
  };
  const processIds = vi.fn(() => ({ pids: state.pids, tracked: state.tracked }));
  const host: ProcessWatchHost = {
    pty: { processIds, shellPid: () => 10 },
    processNames: () => {
      if (state.names === 'throw') throw new Error('no access');
      return state.names;
    },
    live: (id) => (id === 't1' && tab.live ? tab : undefined),
    held: (id) => (id === 't1' ? tab : undefined),
  };
  const watch = new ProcessWatch(host);
  return { host, watch, tab, state, processIds };
}

describe('ProcessWatch baseline and worked', () => {
  it('takes the baseline when the tab first works, and keeps it through the next run', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    expect([...s.tab.baseline!]).toEqual([[10, 'cmd.exe'], [11, 'claude.exe']]);
    s.state.pids = [10, 11, 12];
    s.watch.onWork('t1', working);
    expect(s.processIds).toHaveBeenCalledTimes(1);
  });

  it('a baseline that cannot be read is null, which is still "taken"', () => {
    const s = setup({ tracked: false });
    s.watch.onWork('t1', working);
    expect(s.tab.baseline).toBeNull();
    s.watch.onWork('t1', done);
    expect(s.tab.worked).toBe(true);
    expect(s.watch.extraProcesses('t1')).toBeNull();
  });

  it('done or input after a baseline marks the tab as having worked; without a baseline it does not', () => {
    const s = setup();
    s.watch.onWork('t1', done);
    expect(s.watch.everWorked('t1')).toBe(false);
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', done);
    expect(s.watch.everWorked('t1')).toBe(true);
  });

  it('a blink too short to be work drops the baseline, unless the tab already worked', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', idle);
    expect(s.tab.baseline).toBeUndefined();
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', done);
    s.watch.onWork('t1', idle);
    expect(s.tab.baseline).toBeDefined();
  });

  it('a first run stopped with Esc is work: what it started still counts', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', { state: 'idle', since: 9000, runMs: 3000 });
    expect(s.watch.everWorked('t1')).toBe(true);
    s.state.pids = [10, 11, 12];
    s.state.names = new Map([[10, 'cmd.exe'], [11, 'claude.exe'], [12, 'node.exe']]);
    s.watch.onWork('t1', working);
    expect(s.watch.extraProcesses('t1')).toEqual(['node.exe']);
  });

  it('a run under MIN_RUN_MS is still a blink', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', { state: 'idle', since: 9000, runMs: 2999 });
    expect(s.watch.everWorked('t1')).toBe(false);
    expect(s.tab.baseline).toBeUndefined();
  });

  it('the tab ending clears both', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    s.watch.onWork('t1', done);
    s.watch.onWork('t1', null);
    expect(s.tab.baseline).toBeUndefined();
    expect(s.watch.everWorked('t1')).toBe(false);
  });

  it('ignores a tab it does not hold', () => {
    const s = setup();
    expect(() => s.watch.onWork('other', working)).not.toThrow();
    expect(s.watch.everWorked('other')).toBe(false);
  });
});

describe('ProcessWatch.extraProcesses / shellUsers', () => {
  it('lists what is there now beyond the baseline, CLI helpers and window programs left out', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    expect(s.watch.extraProcesses('t1')).toEqual([]);
    s.state.pids = [10, 11, 12, 13, 14];
    s.state.names = new Map([[10, 'cmd.exe'], [11, 'claude.exe'], [12, 'node.exe'], [13, 'conhost.exe'], [14, 'Codex-Code-Mode-Host.exe']]);
    expect(s.watch.extraProcesses('t1')).toEqual(['node.exe']);
    expect(s.watch.extraProcessList('t1')).toEqual([{ pid: 12, name: 'node.exe' }]);
  });

  it('a pid that now has another name counts, one that has ended does not', () => {
    const s = setup();
    s.watch.onWork('t1', working);
    s.state.names = new Map([[10, 'cmd.exe'], [11, 'python.exe']]);
    expect(s.watch.extraProcesses('t1')).toEqual(['python.exe']);
    s.state.names = new Map([[10, 'cmd.exe']]);
    expect(s.watch.extraProcesses('t1')).toEqual([]);
  });

  it('cannot tell (null) before the tab worked, when the job is not tracked, or the names cannot be read', () => {
    const s = setup();
    expect(s.watch.extraProcesses('t1')).toBeNull();
    s.watch.onWork('t1', working);
    s.state.tracked = false;
    expect(s.watch.extraProcesses('t1')).toBeNull();
    s.state.tracked = true;
    s.state.names = null;
    expect(s.watch.extraProcesses('t1')).toBeNull();
    s.state.names = 'throw';
    expect(s.watch.extraProcesses('t1')).toBeNull();
    expect(s.watch.shellUsers('t1')).toBeNull();
  });

  it('a tab that is not live has none', () => {
    const s = setup({ live: false });
    s.tab.baseline = new Map();
    expect(s.watch.extraProcesses('t1')).toBeNull();
    expect(s.watch.shellUsers('t1')).toBeNull();
  });

  it('shellUsers: everything but the shell itself, CLI helpers and what has ended', () => {
    const s = setup();
    s.state.pids = [10, 11, 12, 13, 14];
    s.state.names = new Map([[10, 'cmd.exe'], [11, 'claude.exe'], [12, 'OpenConsole.exe'], [14, '']]);
    expect(s.watch.shellUsers('t1')).toEqual(['claude.exe', 'pid 14']);
  });
});

describe('ProcessWatch.shellsLeft', () => {
  it('running, servers, ended, or null when the processes cannot be listed', () => {
    const s = setup();
    let trees: number | null = 0;
    s.host.serverTrees = () => trees;
    expect(s.watch.shellsLeft('t1', 1)).toBeNull();
    s.watch.onWork('t1', working);
    expect(s.watch.shellsLeft('t1', 1)).toBe('ended');
    s.state.pids = [10, 11, 12, 13];
    s.state.names = new Map([[10, 'cmd.exe'], [11, 'claude.exe'], [12, 'bash.exe'], [13, 'node.exe']]);
    expect(s.watch.shellsLeft('t1', 1)).toBe('running');
    trees = 1;
    expect(s.watch.shellsLeft('t1', 1)).toBe('servers');
    expect(s.watch.shellsLeft('t1', 2)).toBe('running'); // the other shell is no server
    trees = null;
    expect(s.watch.shellsLeft('t1', 1)).toBe('running');
  });
});
