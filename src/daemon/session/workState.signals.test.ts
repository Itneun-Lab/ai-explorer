import { describe, expect, it, vi } from 'vitest';
import {
  WorkStateTracker, backgroundOf, LATE_INPUT_MS, LATE_STOP_MS, MIN_RUN_MS, SETTLE_MS, type WorkInfo,
} from './workState.js';
import type { CliSignal } from './signalHub.js';

/** Manual clock + timers, as in workState.test.ts. */
function harness(shellsRun: (sid: string, shells: number) => boolean = () => false) {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const tr = new WorkStateTracker({
    shellsRun,
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ at: now + ms, fn, id }); return id; },
    clearTimer: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
  });
  const events: Array<[string, WorkInfo | null]> = [];
  tr.onChange((sid, info) => events.push([sid, info]));
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.fn();
    }
    now = end;
  };
  return { tr, events, advance, at: () => now };
}

const title = (s: string): string => `\x1b]0;${s}\x07`;
const WORK_A = title('◐ 작업');
const WORK_B = title('◑ 작업');
const REST = title('✳ 작업');
const CODEX_WORK = title('⠋ project');
const CODEX_REST = title('project');

const claude = (ev: string, data: Record<string, unknown> = {}): CliSignal =>
  ({ tab: 's', cli: 'claude', ev, t: 0, data });
const codexNotify = (): CliSignal =>
  ({ tab: 's', cli: 'codex', ev: 'notify', t: 0, data: { type: 'agent-turn-complete', 'thread-id': 'x' } });
const agy = (data: Record<string, unknown>): CliSignal => ({ tab: 's', cli: 'agy', ev: 'title', t: 0, data });

type H = ReturnType<typeof harness>;

/** A claude tab that has signalled (SessionStart) and rests. */
function claudeTab(): H {
  const h = harness();
  h.tr.track('s', 'claude');
  h.tr.note('s', REST);
  h.tr.signal('s', claude('SessionStart', { source: 'startup' }));
  return h;
}

/** A run of `ms` of title spinner, ending with the rest title (not settled yet). */
function run(h: H, ms: number, between?: () => void): void {
  h.tr.note('s', WORK_A);
  h.advance(ms / 2);
  between?.();
  h.advance(ms / 2);
  h.tr.note('s', REST);
}

describe('backgroundOf', () => {
  it('counts running shells and agents of a Stop', () => {
    expect(backgroundOf({ background_tasks: [
      { type: 'shell', status: 'running' }, { type: 'shell', status: 'running' }, { type: 'shell', status: 'completed' },
      { type: 'agent', status: 'running' }, { type: 'subagent', status: 'running' }, { type: 'monitor', status: 'running' },
    ] })).toEqual({ shells: 2, agents: 2 });
    expect(backgroundOf({})).toEqual({ shells: 0, agents: 0 });
    expect(backgroundOf({ background_tasks: 'x' })).toEqual({ shells: 0, agents: 0 });
  });
});

describe('claude tab that signals', () => {
  it('marks the tab with its first signal', () => {
    const h = harness();
    h.tr.track('s', 'claude');
    expect(h.tr.isSignalled('s')).toBe(false);
    h.tr.signal('s', claude('SessionStart'));
    expect(h.tr.isSignalled('s')).toBe(true);
    h.tr.clearSignalled('s');
    expect(h.tr.isSignalled('s')).toBe(false);
  });

  it('a normal turn: working, Stop, done with the length', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    const start = h.at();
    h.advance(6000);
    h.tr.signal('s', claude('Stop', { background_tasks: [] }));
    h.advance(300);
    const stop = h.at();
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toEqual({ state: 'done', since: stop, runMs: stop - start });
  });

  it('a stop without Stop or PermissionRequest after Esc / Ctrl+C is an interrupt: idle, never done', () => {
    const h = claudeTab();
    run(h, 8000, () => h.tr.noteInterrupt('s'));
    h.advance(SETTLE_MS);
    const info = h.tr.get('s')!;
    expect(info.state).toBe('idle');
    expect(info.runMs).toBe(8000);
    expect(h.events.map(([, i]) => i?.state)).not.toContain('done');
  });

  it('a Stop of an earlier turn does not make this stop a done', () => {
    const h = claudeTab();
    run(h, 6000, () => h.tr.signal('s', claude('Stop')));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    h.advance(20_000);
    run(h, 6000, () => h.tr.noteInterrupt('s'));   // interrupted
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('PermissionRequest makes the stop an input, however short the run', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    h.advance(1500);
    h.tr.signal('s', claude('PermissionRequest', { tool_name: 'Write' }));
    h.advance(200);
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('a permission answered, then a Stop: done, not input', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    h.advance(1000);
    h.tr.signal('s', claude('PermissionRequest'));
    h.advance(1500);            // answered; the work goes on
    h.advance(4000);
    h.tr.signal('s', claude('Stop'));
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('a PermissionRequest that comes after the settle turns done into input', () => {
    const h = claudeTab();
    run(h, 6000, () => h.tr.signal('s', claude('Stop')));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    h.advance(1000);
    h.tr.signal('s', claude('PermissionRequest'));
    expect(h.tr.get('s')?.state).toBe('input');
    // …but not long after
    const h2 = claudeTab();
    run(h2, 6000, () => h2.tr.signal('s', claude('Stop')));
    h2.advance(SETTLE_MS + LATE_INPUT_MS + 1);
    h2.tr.signal('s', claude('PermissionRequest'));
    expect(h2.tr.get('s')?.state).toBe('done');
  });

  it('a Stop that comes late (after a settle that took it for an Esc) still ends done', () => {
    const h = claudeTab();
    run(h, 8000, () => h.tr.noteInterrupt('s'));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
    h.advance(3000);
    h.tr.signal('s', claude('Stop', { background_tasks: [{ type: 'shell', status: 'running' }] }));
    expect(h.tr.get('s')).toMatchObject({ state: 'done', runMs: 8000, background: 1 });
    // not after LATE_STOP_MS
    const h2 = claudeTab();
    run(h2, 8000, () => h2.tr.noteInterrupt('s'));
    h2.advance(SETTLE_MS + LATE_STOP_MS + 1);
    h2.tr.signal('s', claude('Stop'));
    expect(h2.tr.get('s')?.state).toBe('idle');
  });

  it('a short run with a Stop stays idle (not work), like a codex blink', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    h.advance(MIN_RUN_MS - 1000);
    h.tr.signal('s', claude('Stop'));
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'idle', runMs: MIN_RUN_MS - 1000 });
  });

  it('background shells and agents come from Stop.background_tasks', () => {
    const h = claudeTab();
    run(h, 6000, () => h.tr.signal('s', claude('Stop', {
      background_tasks: [{ type: 'shell', status: 'running' }, { type: 'shell', status: 'running' }, { type: 'agent', status: 'running' }],
    })));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 2, agents: 1 });
  });

  it('reads no screen text: a quoted prompt or a shells line is not a cue', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    h.advance(6000);
    h.tr.signal('s', claude('Stop', { background_tasks: [] }));
    h.tr.note('s', '\x1b[1mDo you want to proceed?\x1b[0m · 3 shells · 2 background agents to finish');
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done' });
    expect(h.tr.get('s')?.background).toBeUndefined();
    expect(h.tr.get('s')?.agents).toBeUndefined();
  });
});

describe('a tab that never signalled', () => {
  it('is judged as before: the screen\'s prompt makes the input, and a bare stop is done', () => {
    const h = harness();
    h.tr.track('s', 'claude');
    h.tr.note('s', REST);
    h.tr.note('s', WORK_A);
    h.advance(6000);
    h.tr.note('s', 'Do you want to proceed?');
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');

    const g = harness();
    g.tr.track('s', 'claude');
    g.tr.note('s', REST);
    g.tr.note('s', WORK_A);
    g.advance(6000);
    g.tr.note('s', '· 2 shells · ');
    g.tr.note('s', REST);
    g.advance(SETTLE_MS);
    expect(g.tr.get('s')).toMatchObject({ state: 'done', background: 2 });
  });

  it('a signal of another CLI than the tab\'s is ignored', () => {
    const h = harness();
    h.tr.track('s', 'claude');
    h.tr.signal('s', codexNotify());
    expect(h.tr.isSignalled('s')).toBe(false);
  });

  it('after the CLI exits the tab reads the screen again', () => {
    const h = claudeTab();
    h.tr.clearSignalled('s');
    h.tr.note('s', WORK_A);
    h.advance(6000);
    h.tr.note('s', 'Do you want to proceed?');
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });
});

describe('codex tab with notify', () => {
  it('is marked by its first notify and still reads its prompts from the screen', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.signal('s', codexNotify());
    expect(h.tr.isSignalled('s')).toBe(true);
    h.tr.note('s', CODEX_WORK);
    h.advance(6000);
    h.tr.note('s', 'Would you like to run the following command?');
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('a run with its notify is done, as the title said', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.signal('s', codexNotify());
    h.tr.note('s', CODEX_WORK);
    h.advance(6000);
    h.tr.signal('s', codexNotify());
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('a run that ended with no notify (Esc, a failed turn) is idle, not done', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.signal('s', codexNotify());        // an earlier turn
    h.advance(500);
    h.tr.note('s', CODEX_WORK);
    h.advance(3000);
    h.tr.noteInterrupt('s');                 // Esc
    h.advance(3000);
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'idle', runMs: 6000 });
  });

  it('a notify just after a settle that took it for an Esc turns it done', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.signal('s', codexNotify());
    h.advance(500);
    h.tr.note('s', CODEX_WORK);
    h.tr.noteInterrupt('s');
    h.advance(6000);
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
    h.advance(1000);
    h.tr.signal('s', codexNotify());
    expect(h.tr.get('s')).toMatchObject({ state: 'done', runMs: 6000 });
    // one that comes far too late is another turn's
    h.advance(LATE_STOP_MS + 1000);
    h.tr.signal('s', codexNotify());
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('before its first notify a codex tab is judged as before (a bare stop is done)', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.note('s', CODEX_WORK);
    h.advance(6000);
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });
});

describe('agy tab (no title: its state makes the runs)', () => {
  function agyTab(): H {
    const h = harness();
    h.tr.track('s', 'agy');
    h.tr.signal('s', agy({ agent_state: 'authenticating' }));
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    return h;
  }

  it('marks the tab, and a resting agy is resting', () => {
    const h = agyTab();
    expect(h.tr.isSignalled('s')).toBe(true);
    expect(h.tr.titleState('s')).toMatchObject({ cliSeen: true, resting: true });
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('working → idle is a run: done after the settle', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    expect(h.tr.get('s')?.state).toBe('working');
    expect(h.tr.titleState('s')?.resting).toBe(false);
    const start = h.at();
    h.advance(5000);
    h.tr.signal('s', agy({ agent_state: 'working' }));   // every 0.6 s
    h.advance(600);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    const stop = h.at();
    expect(h.tr.get('s')?.state).toBe('working');          // settling
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toEqual({ state: 'done', since: stop, runMs: stop - start });
  });

  it('a short run is not work (idle with its length)', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(1200);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'idle', runMs: 1200 });
  });

  it('working again within the settle window is the same run', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(4000);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(900);
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(4000);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    expect(h.events.map(([, i]) => i?.state)).toEqual(['idle', 'working', 'done']);
  });

  it('tool_confirmation_pending makes the stop an input; answering goes on working', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(4000);
    h.tr.signal('s', agy({ agent_state: 'working', tool_confirmation_pending: true }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
    expect(h.tr.titleState('s')?.resting).toBe(false);
    h.advance(3000);
    h.tr.signal('s', agy({ agent_state: 'working' }));
    expect(h.tr.get('s')?.state).toBe('working');
  });

  it('as agy 1.5.31 reports a command waiting for approval: tool_use + pending, then working → idle', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(3000);
    h.tr.signal('s', agy({ agent_state: 'tool_use', tool_confirmation_pending: true }));
    expect(h.tr.get('s')?.state).toBe('working');          // settling
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'input' });
    h.advance(15_000);
    h.tr.signal('s', agy({ agent_state: 'working' }));     // approved
    expect(h.tr.get('s')?.state).toBe('working');
    h.advance(5000);
    h.tr.signal('s', agy({ agent_state: 'idle', task_count: 1 }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    expect(h.tr.agyTaskCount('s')).toBe(1);
  });

  it('a tool_use without the pending flag is a tool at work, still the run', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(3000);
    h.tr.signal('s', agy({ agent_state: 'tool_use' }));
    h.advance(SETTLE_MS + 500);
    expect(h.tr.get('s')?.state).toBe('working');
    h.advance(1000);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('a state nobody has seen changes nothing: it neither ends the run nor starts one', () => {
    const h = agyTab();
    h.tr.signal('s', agy({ agent_state: 'quantum' }));
    expect(h.tr.get('s')?.state).toBe('idle');
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(4000);
    h.tr.signal('s', agy({ agent_state: 'quantum' }));
    h.advance(SETTLE_MS + 1000);
    expect(h.tr.get('s')?.state).toBe('working');
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('task_count is what it says; absent is none', () => {
    const h = agyTab();
    expect(h.tr.agyTaskCount('s')).toBe(0);
    h.tr.signal('s', agy({ agent_state: 'idle', task_count: 2 }));
    expect(h.tr.agyTaskCount('s')).toBe(2);
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    expect(h.tr.agyTaskCount('s')).toBe(0);
  });

  it('screen text and titles do not make its runs', () => {
    const h = agyTab();
    h.tr.note('s', CODEX_WORK);
    h.tr.note('s', 'Do you want to proceed?');
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('cmd\'s title tells that agy exited', () => {
    const h = agyTab();
    h.tr.note('s', title('C:\\WINDOWS\\system32\\cmd.exe'));
    expect(h.tr.titleState('s')).toMatchObject({ shellTitle: true, resting: true });
  });
});

describe('a stop with no end signal and no Esc / Ctrl+C (an API error…)', () => {
  it('claude: still done, as before signals', () => {
    const h = claudeTab();
    run(h, 8000);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', runMs: 8000 });
  });

  it('claude: an Esc of an earlier run does not make this one an interrupt', () => {
    const h = claudeTab();
    h.tr.noteInterrupt('s');
    h.advance(1000);
    run(h, 8000);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('codex: still done', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_REST);
    h.tr.signal('s', codexNotify());
    h.advance(500);
    h.tr.note('s', CODEX_WORK);
    h.advance(6000);
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });
});

describe('agy Esc', () => {
  it('working → idle after Esc is an interrupt, not done', () => {
    const h = harness();
    h.tr.track('s', 'agy');
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.tr.signal('s', agy({ agent_state: 'working' }));
    h.advance(5000);
    h.tr.noteInterrupt('s');
    h.tr.signal('s', agy({ agent_state: 'idle' }));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
    expect(h.events.map(([, i]) => i?.state)).not.toContain('done');
  });
});

describe('a claude stop with work left running (unfinished)', () => {
  const shell = { type: 'shell', status: 'running' };
  const stop = (h: H, ...tasks: unknown[]) => (): void => { h.tr.signal('s', claude('Stop', { background_tasks: tasks })); };
  /** claudeTab with a shell that does work (true) or serves (false). */
  function tab(shellsRun = true): H {
    const h = harness(() => shellsRun);
    h.tr.track('s', 'claude');
    h.tr.note('s', REST);
    h.tr.signal('s', claude('SessionStart', { source: 'startup' }));
    return h;
  }

  it('shells at work make the stop unfinished; servers alone do not; agents always do', () => {
    const h = tab();
    run(h, 6000, stop(h, shell));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 1, unfinished: true });
    const s = tab(false);
    run(s, 6000, stop(s, shell));
    s.advance(SETTLE_MS);
    expect(s.tr.get('s')).toMatchObject({ state: 'done', background: 1 });
    expect(s.tr.get('s')?.unfinished).toBeUndefined();
    const a = tab(false);
    run(a, 6000, stop(a, { type: 'subagent', status: 'running' }));
    a.advance(SETTLE_MS);
    expect(a.tr.get('s')).toMatchObject({ state: 'done', agents: 1, unfinished: true });
  });

  it('claude takes the work up again: that stop is the finish, however short its run', () => {
    const h = tab();
    run(h, 6000, stop(h, shell));
    h.advance(SETTLE_MS + 60_000);
    run(h, MIN_RUN_MS - 1000, stop(h));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', runMs: MIN_RUN_MS - 1000 });
    expect(h.tr.get('s')?.unfinished).toBeUndefined();
    // Told once: the next short run is a blink again.
    h.advance(60_000);
    run(h, MIN_RUN_MS - 1000, stop(h));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('a short run that leaves another shell is unfinished still; an Esc is idle', () => {
    const h = tab();
    run(h, 6000, stop(h, shell, shell));
    h.advance(SETTLE_MS + 60_000);
    run(h, 1000, stop(h, shell));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 1, unfinished: true });
    run(h, 6000, () => h.tr.noteInterrupt('s'));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('finish() tells the same stop again as finished, once, and only while it stands', () => {
    const h = tab();
    run(h, 6000, stop(h, shell));
    h.advance(SETTLE_MS);
    const since = h.tr.get('s')!.since;
    h.events.length = 0;
    h.tr.finish('s', since - 1, false);
    expect(h.events).toEqual([]);
    h.tr.finish('s', since, false);
    h.tr.finish('s', since, false);
    expect(h.events).toEqual([['s', { state: 'done', since, runMs: 6000 }]]);

    const again = tab();
    run(again, 6000, stop(again, shell));
    again.advance(SETTLE_MS);
    const at = again.tr.get('s')!.since;
    again.tr.note('s', WORK_A);
    again.tr.finish('s', at, false);
    expect(again.tr.get('s')?.state).toBe('working');
  });

  it('servers left keep the shell count for the notice', () => {
    const h = tab();
    run(h, 6000, stop(h, shell));
    h.advance(SETTLE_MS);
    h.tr.finish('s', h.tr.get('s')!.since, true);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 1 });
    expect(h.tr.get('s')?.unfinished).toBeUndefined();
  });

  it('processes that cannot be read: finished, as before', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness(() => { throw new Error('no access'); });
    h.tr.track('s', 'claude');
    h.tr.note('s', REST);
    run(h, 6000, stop(h, shell));
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 1 });
    expect(h.tr.get('s')?.unfinished).toBeUndefined();
    err.mockRestore();
  });

  it('a Stop that comes after the stop was told as finished does not take it back', () => {
    const h = tab();
    run(h, 6000);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    h.events.length = 0;
    stop(h, shell)();
    expect(h.events).toEqual([]);
  });

  it('a late Stop with a shell, and a prompt after an unfinished stop', () => {
    const h = tab();
    run(h, 8000, () => h.tr.noteInterrupt('s'));
    h.advance(SETTLE_MS + 1000);
    stop(h, shell)();
    expect(h.tr.get('s')).toMatchObject({ state: 'done', unfinished: true });
    h.tr.signal('s', claude('PermissionRequest'));
    expect(h.tr.get('s')?.state).toBe('input');
    expect(h.tr.get('s')?.unfinished).toBeUndefined();
  });
});

describe('Esc after a permission that was answered', () => {
  it('is an interrupt (idle), not a question still waiting', () => {
    const h = claudeTab();
    h.tr.note('s', WORK_A);
    h.advance(3000);
    h.tr.signal('s', claude('PermissionRequest', { tool_name: 'Bash' }));
    h.tr.note('s', REST);
    h.advance(1200);                 // answered within the settle time: the same run goes on
    h.tr.note('s', WORK_A);
    h.advance(20_000);
    h.tr.noteInterrupt('s');
    h.tr.note('s', REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
    expect(h.events.map(([, i]) => i?.state)).not.toContain('input');
  });

  it('a question asked after the key is still a question', () => {
    const h = claudeTab();
    run(h, 8000, () => {
      h.tr.noteInterrupt('s');
      h.advance(500);
      h.tr.signal('s', claude('PermissionRequest', { tool_name: 'Bash' }));
    });
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });
});
