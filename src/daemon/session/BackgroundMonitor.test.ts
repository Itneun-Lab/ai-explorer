import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_QUIET_MS, BackgroundMonitor, type BackgroundItem } from './BackgroundMonitor.js';
import type { WorkInfo } from './workState.js';

/** Just the SessionManager parts the monitor reads. */
class FakeSm {
  work = new Map<string, WorkInfo>();
  procs = new Map<string, Array<{ pid: number; name: string }> | null>();
  tasks = new Map<string, number>();
  busy = new Map<string, number>();
  users = new Map<string, string[] | null>();
  gone = new Set<string>();
  signalled = new Set<string>();
  left: 'running' | 'servers' | 'ended' | null = 'running';
  finished: Array<[string, number, boolean]> = [];
  shellsLeft(): 'running' | 'servers' | 'ended' | null { return this.left; }
  finishWork(id: string, since: number, left: boolean): void {
    this.finished.push([id, since, left]);
    const { unfinished: _u, ...rest } = this.work.get(id)!;
    this.work.set(id, rest);
  }
  private mutation: (() => void) | null = null;
  private workCb: ((sid: string, info: WorkInfo | null) => void) | null = null;
  workInfo(id: string): WorkInfo | null { return this.work.get(id) ?? null; }
  extraProcessList(id: string): Array<{ pid: number; name: string }> | null { return this.procs.get(id) ?? null; }
  agyTaskCount(id: string): number { return this.tasks.get(id) ?? 0; }
  lastBusyAt(id: string): number | null { return this.busy.get(id) ?? null; }
  shellUsers(id: string): string[] | null { return this.users.has(id) ? this.users.get(id)! : []; }
  cliState(id: string): 'starting' | 'up' | 'gone' { return this.gone.has(id) ? 'gone' : 'up'; }
  isSignalled(id: string): boolean { return this.signalled.has(id); }
  onMutation(cb: () => void): () => void { this.mutation = cb; return () => { this.mutation = null; }; }
  mutate(): void { this.mutation?.(); }
  onWorkState(cb: (sid: string, info: WorkInfo | null) => void): () => void {
    this.workCb = cb;
    return () => { this.workCb = null; };
  }
  /** The tracker reports a change (its state is set first, like the real one). */
  workChanged(id: string, info: WorkInfo | null): void {
    if (info) this.work.set(id, info); else this.work.delete(id);
    this.workCb?.(id, info);
  }
}

let sm: FakeSm;
let rows: Array<{ id: string; tool: string }>;
let now: number;
let mon: BackgroundMonitor;
let changes: Array<[string, BackgroundItem | null]>;

beforeEach(() => {
  sm = new FakeSm();
  rows = [];
  now = 1_000_000;
  mon = new BackgroundMonitor({
    sm: sm as never,
    running: () => rows as never,
    now: () => now,
    intervalMs: 5000,
  });
  changes = [];
  mon.onChange((id, item) => changes.push([id, item]));
});

const done = (over: Partial<WorkInfo> = {}): WorkInfo => ({ state: 'done', since: 0, ...over });
const scan = (n = 1): void => { for (let i = 0; i < n; i++) { now += 5000; mon.scan(); } };

describe('claude/codex tabs', () => {
  it('a process the CLI left is marked once seen on two scans; it clears when it ends', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ background: 1 }));
    sm.procs.set('c', [{ pid: 10, name: 'node.exe' }, { pid: 11, name: 'bash.exe' }]);
    scan();
    expect(mon.snapshot()).toEqual([]);
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['bash.exe', 'node.exe'], shells: 1 }]);
    scan(); // unchanged: not sent again
    expect(changes).toHaveLength(1);
    sm.procs.set('c', []);
    scan();
    expect(mon.snapshot()).toEqual([]);
    expect(changes.at(-1)).toEqual(['c', null]);
  });

  it('a tool command still exiting at the stop does not flash the mark', () => {
    rows = [{ id: 'c', tool: 'codex' }];
    sm.work.set('c', done());
    sm.procs.set('c', [{ pid: 20, name: 'pwsh.exe' }]);
    scan();
    sm.procs.set('c', [{ pid: 21, name: 'pwsh.exe' }]); // another short one
    scan();
    sm.procs.set('c', []);
    scan();
    expect(changes).toEqual([]);
  });

  it('nothing while the CLI works; the two-scan rule starts over after it', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.procs.set('c', [{ pid: 10, name: 'node.exe' }]);
    sm.work.set('c', done());
    scan(2);
    expect(mon.snapshot()).toHaveLength(1);
    sm.work.set('c', { state: 'working', since: 0 });
    scan();
    expect(mon.snapshot()).toEqual([]);
    sm.work.set('c', done());
    scan();
    expect(mon.snapshot()).toEqual([]);
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['node.exe'] }]);
  });

  it('claude background agents mark the tab with no process, until it works again', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ agents: 2 }));
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 2 }]);
    expect(mon.has('c')).toBe(true);
    sm.work.set('c', { state: 'working', since: 0 });
    scan();
    expect(mon.snapshot()).toEqual([]);
    expect(mon.has('c')).toBe(false);
  });

  it('agents after a reply too short to count (idle) mark the tab too', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', { state: 'idle', since: 0, runMs: 1500, agents: 1 });
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 1 }]);
  });

  it('the shell count from the stop shows only beside a process still seen', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ background: 1, agents: 1 }));
    sm.procs.set('c', [{ pid: 10, name: 'node.exe' }]);
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 1 }]);
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['node.exe'], agents: 1, shells: 1 }]);
    sm.procs.set('c', []); // the shell ended; the agents still run
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 1 }]);
  });

  it('the CLI gone back to cmd: its counts end with it, a process it left still shows', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ since: 500, background: 1, agents: 2 }));
    sm.procs.set('c', [{ pid: 10, name: 'node.exe' }]);
    scan(2);
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['node.exe'], agents: 2, shells: 1 }]);
    sm.gone.add('c');
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['node.exe'] }]);
    sm.procs.set('c', []);
    scan();
    expect(mon.snapshot()).toEqual([]);
    // Started again by hand: the old stop's agents stay ended…
    sm.gone.delete('c');
    scan();
    expect(mon.snapshot()).toEqual([]);
    // …until it works and stops again.
    sm.work.set('c', { state: 'working', since: 600 });
    scan();
    sm.work.set('c', done({ since: 700, agents: 1 }));
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 1 }]);
  });

  it('cleared the moment the CLI works again or its work state ends, not at the next scan', () => {
    rows = [{ id: 'c', tool: 'claude' }, { id: 'd', tool: 'codex' }];
    sm.work.set('c', done({ agents: 1 }));
    sm.work.set('d', done());
    sm.procs.set('d', [{ pid: 30, name: 'node.exe' }]);
    mon.start();
    scan(2);
    expect(mon.snapshot()).toHaveLength(2);
    sm.workChanged('c', { state: 'working', since: 0 });
    expect(mon.snapshot().map((i) => i.id)).toEqual(['d']);
    expect(changes.at(-1)).toEqual(['c', null]);
    sm.workChanged('d', done({ background: 1 })); // another stop: nothing changes here
    expect(mon.snapshot().map((i) => i.id)).toEqual(['d']);
    sm.workChanged('d', null); // the CLI exited inside the tab
    expect(mon.snapshot()).toEqual([]);
    mon.stop();
    sm.work.set('c', done({ agents: 1 }));
    scan();
    sm.workChanged('c', { state: 'working', since: 0 }); // stopped: no longer listening
    expect(mon.snapshot()).toHaveLength(1);
  });

  it('input (a question) counts processes but not the counts of a done', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', { state: 'input', since: 0 });
    sm.procs.set('c', [{ pid: 10, name: 'node.exe' }]);
    scan(2);
    expect(mon.snapshot()).toEqual([{ id: 'c', names: ['node.exe'] }]);
  });

  it('processes that cannot be listed, or a tab the CLI never worked in: nothing', () => {
    rows = [{ id: 'c', tool: 'claude' }, { id: 'd', tool: 'codex' }];
    sm.work.set('c', done());
    sm.procs.set('c', null);
    scan(2);
    expect(mon.snapshot()).toEqual([]);
  });

  it('other tools are not looked at', () => {
    rows = [{ id: 's', tool: 'shell' }, { id: 'o', tool: 'opencode' }];
    sm.users.set('s', ['node.exe']);
    scan(3);
    expect(mon.snapshot()).toEqual([]);
  });
});

describe('agy tabs', () => {
  beforeEach(() => { rows = [{ id: 'a', tool: 'agy' }]; });

  it('marked when its footer counts a task, it was not busy for a while and a process runs', () => {
    sm.tasks.set('a', 1);
    sm.users.set('a', ['agy.exe', 'pwsh.exe', 'node.exe']);
    sm.busy.set('a', now);
    scan(); // 5 s quiet
    expect(mon.snapshot()).toEqual([]);
    scan(); // 10 s quiet
    expect(mon.snapshot()).toEqual([{ id: 'a', names: ['node.exe', 'pwsh.exe'], tasks: 1 }]);
    sm.busy.set('a', now); // it works again
    scan();
    expect(mon.snapshot()).toEqual([]);
  });

  it('no task in the footer, or nothing besides agy running: nothing', () => {
    sm.busy.set('a', now - AGY_QUIET_MS);
    sm.users.set('a', ['agy.exe', 'pwsh.exe']);
    scan();
    expect(mon.snapshot()).toEqual([]);
    sm.tasks.set('a', 1);
    sm.users.set('a', ['AGY.EXE']); // a footer redraw was missed
    scan();
    expect(mon.snapshot()).toEqual([]);
  });

  it('processes that cannot be listed: the footer alone decides', () => {
    sm.tasks.set('a', 2);
    sm.users.set('a', null);
    scan(2);
    expect(mon.snapshot()).toEqual([{ id: 'a', names: [], tasks: 2 }]);
    sm.tasks.set('a', 0);
    scan();
    expect(mon.snapshot()).toEqual([]);
  });
});

describe('claude tabs that signal (Stop.background_tasks)', () => {
  beforeEach(() => { rows = [{ id: 'c', tool: 'claude' }]; });

  it('processes that cannot be listed: claude\'s own shell count makes the mark', () => {
    sm.signalled.add('c');
    sm.work.set('c', done({ background: 2 }));
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], shells: 2 }]);
    sm.work.set('c', { state: 'working', since: 1 });
    scan();
    expect(mon.snapshot()).toEqual([]);
  });

  it('a tab that does not signal is not marked by the count alone, as before', () => {
    sm.work.set('c', done({ background: 2 }));
    scan(2);
    expect(mon.snapshot()).toEqual([]);
  });

  it('processes that can be listed decide, as before: the count is only a detail of them', () => {
    sm.signalled.add('c');
    sm.work.set('c', done({ background: 2 }));
    sm.procs.set('c', []);                           // listed, and nothing is running
    scan(2);
    expect(mon.snapshot()).toEqual([]);
  });

  it('agents from the Stop mark the tab, with or without a process', () => {
    sm.signalled.add('c');
    sm.work.set('c', done({ agents: 1 }));
    sm.procs.set('c', []);
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'c', names: [], agents: 1 }]);
  });
});

describe('agy tabs that signal (task_count)', () => {
  beforeEach(() => { rows = [{ id: 'a', tool: 'agy' }]; });

  it('its state says whether it works: marked as soon as it rests, with no quiet wait', () => {
    sm.signalled.add('a');
    sm.tasks.set('a', 1);
    sm.users.set('a', ['agy.exe', 'node.exe']);
    sm.busy.set('a', now);                           // its animation still moving: not looked at
    sm.work.set('a', { state: 'working', since: 1 });
    scan();
    expect(mon.snapshot()).toEqual([]);
    sm.work.set('a', done());
    scan();
    expect(mon.snapshot()).toEqual([{ id: 'a', names: ['node.exe'], tasks: 1 }]);
  });

  it('a tab that does not signal still waits for its animation to stop', () => {
    sm.tasks.set('a', 1);
    sm.users.set('a', ['agy.exe', 'node.exe']);
    sm.busy.set('a', now);
    sm.work.set('a', done());
    scan();
    expect(mon.snapshot()).toEqual([]);
  });

  it('no task, no mark', () => {
    sm.signalled.add('a');
    sm.users.set('a', ['agy.exe', 'node.exe']);
    sm.work.set('a', done());
    scan();
    expect(mon.snapshot()).toEqual([]);
  });
});

describe('tabs that end', () => {
  it('a tab that stops running is dropped at once when the tab set changes', () => {
    rows = [{ id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ agents: 1 }));
    mon.start();
    scan();
    expect(mon.snapshot()).toHaveLength(1);
    rows = []; // ended, closed, or replaced by a reopen
    sm.mutate();
    expect(mon.snapshot()).toEqual([]);
    expect(changes.at(-1)).toEqual(['c', null]);
    mon.stop();
  });

  it('a scan drops tabs no longer running too, and a throwing tab does not stop the rest', () => {
    rows = [{ id: 'x', tool: 'claude' }, { id: 'c', tool: 'claude' }];
    sm.work.set('c', done({ agents: 1 }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    sm.workInfo = (id: string) => { if (id === 'x') throw new Error('boom'); return sm.work.get(id) ?? null; };
    scan();
    expect(mon.snapshot().map((i) => i.id)).toEqual(['c']);
    rows = [{ id: 'x', tool: 'claude' }];
    scan();
    expect(mon.snapshot()).toEqual([]);
    spy.mockRestore();
  });
});

describe('unfinished claude stops', () => {
  const left = (over: Partial<WorkInfo> = {}): WorkInfo => done({ since: 7, background: 1, unfinished: true, ...over });
  beforeEach(() => { rows = [{ id: 'c', tool: 'claude' }]; });

  it('stay while a shell works, and finish on the second scan that finds none', () => {
    sm.work.set('c', left());
    sm.left = 'running';
    scan(5);
    expect(sm.finished).toEqual([]);
    sm.left = 'ended';
    scan();
    expect(sm.finished).toEqual([]);
    scan();
    expect(sm.finished).toEqual([['c', 7, false]]);
  });

  it('a server that opened its port after the stop finishes it, with its shell kept', () => {
    sm.work.set('c', left());
    sm.left = 'servers';
    scan(2);
    expect(sm.finished).toEqual([['c', 7, true]]);
  });

  it('claude working again between the two scans starts the count over', () => {
    sm.work.set('c', left());
    sm.left = 'ended';
    mon.start();
    scan();
    sm.workChanged('c', { state: 'working', since: 8 });
    sm.workChanged('c', left());
    scan();
    mon.stop();
    expect(sm.finished).toEqual([]);
  });

  it('agents hold it until claude exits', () => {
    sm.work.set('c', left({ background: 0, agents: 1 }));
    sm.left = 'ended';
    scan(5);
    expect(sm.finished).toEqual([]);
    sm.gone.add('c');
    scan(2);
    expect(sm.finished).toEqual([['c', 7, false]]);
  });

  it('a finished stop is left alone', () => {
    sm.work.set('c', done({ background: 1 }));
    sm.left = 'ended';
    scan(3);
    expect(sm.finished).toEqual([]);
  });
});
