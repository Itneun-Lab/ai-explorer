import { describe, expect, it, vi } from 'vitest';
import { IdleSuspendMonitor, type IdleSuspendConfig } from './IdleSuspendMonitor.js';
import type { PaneRow, SessionRow } from '../types/session.js';
import type { WorkInfo } from './workState.js';

const TEN_MIN = 10 * 60_000;
const cfgOn: IdleSuspendConfig = { enabled: true, minutes: 10 };

function row(over: Partial<SessionRow>): SessionRow {
  return {
    id: 'a', tool: 'claude', cwd: 'D:/p', command: 'claude', profile: null,
    paneId: 'pane-top-left', tabLabel: 'main', cliSessionId: null,
    status: 'running', exitCode: null, createdAt: 0, lastSeenAt: 0, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, standbyAt: null, tabOrder: null, tabNote: null, model: null, effort: null,
    ...over,
  };
}

function pane(activeSessionId: string | null, paneId = 'pane-top-left'): PaneRow {
  return { paneId, tool: null, activeSessionId };
}

function makeMonitor(opts: {
  running: SessionRow[];
  panes: PaneRow[];
  now: number;
  config?: IdleSuspendConfig;
  isVisible?: (id: string) => boolean;
  work?: (id: string) => WorkInfo | null;
  everWorked?: (id: string) => boolean;
  extra?: (id: string) => string[] | null;
  typedAt?: (id: string) => number | null;
  /** The user's claude flags pick the conversation (conversationOf → null). */
  flagsChoose?: boolean;
  inBackground?: (id: string) => boolean;
  /** false = 세로탭 그룹 is the screen style (pane actives are not on screen). */
  panesShown?: boolean;
  /** Tabs on screen may go to 대기 (the notice was answered). Default false. */
  visibleStandby?: boolean;
  draft?: (id: string) => boolean;
  cliState?: (id: string) => 'starting' | 'up' | 'gone' | null;
  shellUsers?: (id: string) => string[] | null;
}) {
  const suspend = vi.fn();
  const standby = vi.fn();
  const store = {
    listSessions: (status: string): SessionRow[] => (status === 'running' ? opts.running : []),
    listPanes: (): PaneRow[] => opts.panes,
  };
  // SessionManager.conversationOf's rule (flags aside).
  const conversationOf = (s: Pick<SessionRow, 'tool' | 'command' | 'cliSessionId'>): string | null => {
    if (opts.flagsChoose || (s.tool !== 'claude' && s.tool !== 'codex')) return null;
    if ((s.command ?? s.tool).toLowerCase() !== s.tool) return null;
    return s.cliSessionId && /^[0-9a-f-]{36}$/i.test(s.cliSessionId) ? s.cliSessionId : null;
  };
  const monitor = new IdleSuspendMonitor({
    store: store as never,
    sm: {
      suspend,
      standby,
      workInfo: opts.work ?? (() => null),
      everWorked: opts.everWorked ?? (() => false),
      extraProcesses: opts.extra ?? (() => []),
      conversationOf,
      lastTypedAt: opts.typedAt ?? (() => null),
      hasDraft: opts.draft ?? (() => false),
      cliState: opts.cliState ?? (() => 'up'),
      shellUsers: opts.shellUsers ?? (() => []),
    },
    now: () => opts.now,
    getConfig: () => opts.config ?? cfgOn,
    intervalMs: 60_000,
    ...(opts.isVisible ? { isVisible: opts.isVisible } : {}),
    ...(opts.inBackground ? { inBackground: opts.inBackground } : {}),
    ...(opts.panesShown !== undefined ? { panesShown: () => opts.panesShown! } : {}),
    ...(opts.visibleStandby !== undefined ? { visibleStandby: () => opts.visibleStandby! } : {}),
  });
  return { monitor, suspend, standby };
}

describe('IdleSuspendMonitor.tick', () => {
  it('세로탭 그룹: a pane\'s active tab that is off screen is not spared', () => {
    // The panes table still names an active tab per 영역별 pane, but under
    // 세로탭 그룹 only the reported screen is shown.
    const id = '11111111-2222-3333-4444-555555555555';
    const { monitor, suspend, standby } = makeMonitor({
      running: [row({ id: 'a' }), row({ id: 'b', cliSessionId: id })],
      panes: [pane('a'), pane('b', 'pane-top-right')],
      now: 3 * TEN_MIN,
      isVisible: (x) => x === 'on-screen',
      panesShown: false,
      everWorked: () => true,
      work: () => ({ state: 'done', since: TEN_MIN, background: 0 }) as WorkInfo,
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledWith('a');
    expect(standby).toHaveBeenCalledWith('b');
  });

  it('세로탭 그룹: a tab on the reported screen is still spared', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a' }), row({ id: 'b' })],
      panes: [pane('a')],
      now: TEN_MIN,
      isVisible: (x) => x === 'b',
      panesShown: false,
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledWith('a');
  });

  it('영역별 탭: a pane\'s active tab is spared (on screen)', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a' })],
      panes: [pane('a')],
      now: TEN_MIN,
      panesShown: true,
    });
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('spares a tab on the 세로탭 그룹 screen even when it is not the active tab of its pane', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a' }), row({ id: 'b' })],
      panes: [pane('other')],
      now: TEN_MIN,
      isVisible: (id) => id === 'a',
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledWith('b');
  });

  it('suspends a hidden, quiet, settled session', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', createdAt: 0, lastSeenAt: 0 })],
      panes: [pane('other')], // active tab is 'other', so 'a' is hidden
      now: TEN_MIN, // now-lastSeenAt == now-createdAt == threshold (>= passes)
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledWith('a');
  });

  it('spares the active (visible) tab', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', createdAt: 0, lastSeenAt: 0 })],
      panes: [pane('a')], // 'a' IS the active tab in its pane
      now: TEN_MIN,
    });
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('spares a busy background tab with fresh last_seen_at', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', createdAt: 0, lastSeenAt: TEN_MIN })], // just produced output
      panes: [pane('other')],
      now: TEN_MIN, // now-lastSeenAt == 0 → not quiet
    });
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('spares a freshly-created/restored tab with recent created_at', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', createdAt: TEN_MIN - 1000, lastSeenAt: 0 })], // created 1s ago, stale last_seen_at copied from old orphan
      panes: [pane('other')],
      now: TEN_MIN, // quiet (now-lastSeenAt>=threshold) but NOT settled (now-createdAt<threshold)
    });
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('does nothing when disabled', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', createdAt: 0, lastSeenAt: 0 })],
      panes: [pane('other')],
      now: TEN_MIN,
      config: { enabled: false, minutes: 10 },
    });
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('spares a tab with the background mark, under either rule (agy tasks, claude agents)', () => {
    const U = '11111111-2222-4333-8444-555555555555';
    const NOW = 100 * 60_000;
    const { monitor, suspend, standby } = makeMonitor({
      running: [
        row({ id: 'agy', tool: 'agy' as never, command: 'agy', createdAt: 0, lastSeenAt: 0 }),
        row({ id: 'cl', cliSessionId: U, createdAt: 0, lastSeenAt: 0 }),
        row({ id: 'quiet', tool: 'agy' as never, command: 'agy', createdAt: 0, lastSeenAt: 0 }),
      ],
      panes: [pane('other')],
      now: NOW,
      // The claude tab rests past the threshold with nothing it started left
      // as a process: only its background agents keep it.
      work: () => ({ state: 'done', since: 0, runMs: 5000, agents: 1 }),
      everWorked: () => true,
      inBackground: (id) => id === 'agy' || id === 'cl',
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledWith('quiet');
    expect(standby).not.toHaveBeenCalled();
  });

  it('treats a session with no pane as hidden', () => {
    const { monitor, suspend } = makeMonitor({
      running: [row({ id: 'a', paneId: null, createdAt: 0, lastSeenAt: 0 })],
      panes: [],
      now: TEN_MIN,
    });
    monitor.tick();
    expect(suspend).toHaveBeenCalledWith('a');
  });
});

describe('IdleSuspendMonitor — 대기 전환 (claude/codex with a conversation id)', () => {
  const U = '11111111-2222-4333-8444-555555555555';
  const NOW = 100 * 60_000;
  const conv = (over: Partial<SessionRow> = {}): SessionRow =>
    row({ id: 'a', cliSessionId: U, createdAt: 0, lastSeenAt: NOW, ...over });
  const done = (since: number, background?: number): WorkInfo =>
    ({ state: 'done', since, runMs: 5000, ...(background ? { background } : {}) });
  const hidden = [pane('other')];

  it('done for the set minutes, nothing left running: 대기 (output since doesn’t matter)', () => {
    const t = makeMonitor({ running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - TEN_MIN), everWorked: () => true });
    t.monitor.tick();
    expect(t.standby).toHaveBeenCalledWith('a');
    expect(t.suspend).not.toHaveBeenCalled();
  });

  it('not yet: done too recently, a background shell, a new process, or processes unreadable', () => {
    const cases: Array<Parameters<typeof makeMonitor>[0]> = [
      { running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - TEN_MIN + 1), everWorked: () => true },
      { running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - TEN_MIN, 1), everWorked: () => true },
      { running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - TEN_MIN), everWorked: () => true, extra: () => ['node.exe'] },
      { running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - TEN_MIN), everWorked: () => true, extra: () => null },
    ];
    for (const c of cases) {
      const t = makeMonitor(c);
      t.monitor.tick();
      expect(t.standby).not.toHaveBeenCalled();
      expect(t.suspend).not.toHaveBeenCalled();
    }
  });

  it('never while working or waiting for the user, and the old rule doesn’t apply either', () => {
    for (const state of ['working', 'input'] as const) {
      const t = makeMonitor({
        running: [conv({ lastSeenAt: 0 })], panes: hidden, now: NOW,
        work: () => ({ state, since: 0 }), everWorked: () => true,
      });
      t.monitor.tick();
      expect(t.standby).not.toHaveBeenCalled();
      expect(t.suspend).not.toHaveBeenCalled();
    }
  });

  it('a short blink after work (idle again) counts from that time, with the process check', () => {
    const idle: WorkInfo = { state: 'idle', since: NOW - TEN_MIN };
    const t = makeMonitor({ running: [conv()], panes: hidden, now: NOW, work: () => idle, everWorked: () => true });
    t.monitor.tick();
    expect(t.standby).toHaveBeenCalledWith('a');
    const u = makeMonitor({ running: [conv()], panes: hidden, now: NOW, work: () => idle, everWorked: () => true, extra: () => ['node.exe'] });
    u.monitor.tick();
    expect(u.standby).not.toHaveBeenCalled();
  });

  it('never worked since it started: the old quiet-and-settled rule, but as 대기', () => {
    const idle: WorkInfo = { state: 'idle', since: 0 };
    const quiet = makeMonitor({ running: [conv({ lastSeenAt: 0 })], panes: hidden, now: NOW, work: () => idle });
    quiet.monitor.tick();
    expect(quiet.standby).toHaveBeenCalledWith('a');
    const busy = makeMonitor({ running: [conv({ lastSeenAt: NOW - 1000 })], panes: hidden, now: NOW, work: () => idle });
    busy.monitor.tick();
    expect(busy.standby).not.toHaveBeenCalled();
    expect(busy.suspend).not.toHaveBeenCalled();
  });

  it('a visible tab goes to 대기 too once it has no work (영역별 활성 탭, 세로탭 화면)', () => {
    const active = makeMonitor({
      running: [conv()], panes: [pane('a')], now: NOW, work: () => done(0), everWorked: () => true, visibleStandby: true,
    });
    active.monitor.tick();
    expect(active.standby).toHaveBeenCalledWith('a');
    const onScreen = makeMonitor({
      running: [conv()], panes: hidden, now: NOW, work: () => done(0), everWorked: () => true,
      isVisible: (x) => x === 'a', panesShown: false, visibleStandby: true,
    });
    onScreen.monitor.tick();
    expect(onScreen.standby).toHaveBeenCalledWith('a');
  });

  it('until the notice is answered, a visible tab is left as before (hidden ones still go)', () => {
    const t = makeMonitor({
      running: [conv(), conv({ id: 'b' })], panes: [pane('a')], now: NOW,
      work: () => done(0), everWorked: () => true, visibleStandby: false,
    });
    t.monitor.tick();
    expect(t.standby).toHaveBeenCalledTimes(1);
    expect(t.standby).toHaveBeenCalledWith('b');
  });

  it('a visible tab still waits for its work, a question, typing, a draft and its processes', () => {
    const base = { running: [conv()], panes: [pane('a')], now: NOW, everWorked: () => true, visibleStandby: true };
    const cases: Array<Parameters<typeof makeMonitor>[0]> = [
      { ...base, work: () => ({ state: 'working', since: 0 }) },
      { ...base, work: () => ({ state: 'input', since: 0 }) },
      { ...base, work: () => done(NOW - TEN_MIN + 1) },
      { ...base, work: () => done(0), typedAt: () => NOW - 1000 },
      { ...base, work: () => done(0), draft: () => true },
      { ...base, work: () => done(0), extra: () => ['node.exe'] },
      { ...base, work: () => done(0), inBackground: () => true },
    ];
    for (const c of cases) {
      const t = makeMonitor(c);
      t.monitor.tick();
      expect(t.standby).not.toHaveBeenCalled();
      expect(t.suspend).not.toHaveBeenCalled();
    }
  });

  it('a tab that never worked: typing, a draft, or a program left after the CLI exited holds it off', () => {
    const idle: WorkInfo = { state: 'idle', since: 0 };
    const base = { running: [conv({ lastSeenAt: 0 })], panes: hidden, now: NOW, work: () => idle };
    const cases: Array<Parameters<typeof makeMonitor>[0]> = [
      { ...base, typedAt: () => NOW - 1000 },
      { ...base, draft: () => true },
      { ...base, cliState: () => 'gone', shellUsers: () => ['node.exe'] },
      { ...base, cliState: () => 'gone', shellUsers: () => null },
    ];
    for (const c of cases) {
      const t = makeMonitor(c);
      t.monitor.tick();
      expect(t.standby).not.toHaveBeenCalled();
    }
    const empty = makeMonitor({ ...base, cliState: () => 'gone', shellUsers: () => [] });
    empty.monitor.tick();
    expect(empty.standby).toHaveBeenCalledWith('a');
  });

  it('a visible tab without 대기 (no id) is still never ended', () => {
    const t = makeMonitor({
      running: [conv({ cliSessionId: null, lastSeenAt: 0 })], panes: [pane('a')], now: NOW,
      work: () => done(0), everWorked: () => true, visibleStandby: true,
    });
    t.monitor.tick();
    expect(t.standby).not.toHaveBeenCalled();
    expect(t.suspend).not.toHaveBeenCalled();
  });

  it('tabs without an id, other tools and command overrides keep the old rule', () => {
    const rows = [
      row({ id: 'noid', cliSessionId: null }),
      row({ id: 'bad', cliSessionId: 'x' }),
      row({ id: 'sh', tool: 'shell', command: null, cliSessionId: U }),
      row({ id: 'dev', command: 'claude-dev', cliSessionId: U }),
    ];
    const t = makeMonitor({ running: rows, panes: hidden, now: TEN_MIN, work: () => done(0), everWorked: () => true });
    t.monitor.tick();
    expect(t.standby).not.toHaveBeenCalled();
    expect(t.suspend.mock.calls.map((c) => c[0])).toEqual(['noid', 'bad', 'sh', 'dev']);
  });

  it('something typed in the last minutes (a prompt being written) holds it off', () => {
    const typing = makeMonitor({
      running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - 3 * TEN_MIN), everWorked: () => true,
      typedAt: () => NOW - TEN_MIN + 1,
    });
    typing.monitor.tick();
    expect(typing.standby).not.toHaveBeenCalled();
    expect(typing.suspend).not.toHaveBeenCalled();
    const typedLongAgo = makeMonitor({
      running: [conv()], panes: hidden, now: NOW, work: () => done(NOW - 3 * TEN_MIN), everWorked: () => true,
      typedAt: () => NOW - TEN_MIN,
    });
    typedLongAgo.monitor.tick();
    expect(typedLongAgo.standby).toHaveBeenCalledWith('a');
  });

  it('flags that pick the conversation (--continue): no 대기, the old rule', () => {
    const t = makeMonitor({
      running: [conv({ lastSeenAt: 0 })], panes: hidden, now: NOW, work: () => done(0), everWorked: () => true,
      flagsChoose: true,
    });
    t.monitor.tick();
    expect(t.standby).not.toHaveBeenCalled();
    expect(t.suspend).toHaveBeenCalledWith('a');
  });

  it('one tab failing does not stop the scan', () => {
    const t = makeMonitor({
      running: [conv({ id: 'x' }), conv({ id: 'y' })], panes: hidden, now: NOW,
      work: (id) => { if (id === 'x') throw new Error('boom'); return done(0); }, everWorked: () => true,
    });
    t.monitor.tick();
    expect(t.standby).toHaveBeenCalledWith('y');
  });
});
