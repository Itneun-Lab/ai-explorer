import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager, type ConversationDeps } from './SessionManager.js';
import type { RecordState } from './conversations.js';
import { WorkStateTracker } from './workState.js';

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-conv-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fakePty(): FakePty {
  return { pid: 1, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
}

function setup(opts: {
  canName?: boolean;
  record?: RecordState | (() => RecordState);
  extraFlags?: string;
  noConversations?: boolean;
} = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const lines: string[] = [];
  let n = 0;
  const conversations: ConversationDeps = {
    claudeCanName: () => opts.canName ?? true,
    claudeRecord: () => {
      const r = opts.record ?? 'present';
      return typeof r === 'function' ? r() : r;
    },
    newId: () => V,
  };
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, a) => { lines.push(a[1]!.replace(/^.* & /, '')); return fakePty(); }, hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s${++n}`,
    cliFlags: () => ({ yolo: false, extraFlags: opts.extraFlags ?? '' }),
    ...(opts.noConversations ? {} : { conversations }),
  });
  const cwd = join(root, 'w');
  /** An orphaned tab of `tool` whose conversation id is `id`. */
  const orphan = (tool: 'claude' | 'codex' | 'shell', id: string | null): string => {
    store.createSession({ id: `o-${tool}`, tool, cwd, cliSessionId: id }, 500);
    store.markRunningAsOrphaned(600);
    return `o-${tool}`;
  };
  return { sm, store, lines, cwd, orphan, close: () => store.close() };
}

describe('SessionManager — conversation ids', () => {
  it('a new claude tab gets a new id by --session-id and keeps it on its row', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.lines[0]).toBe(`claude --session-id ${V}`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(V);
    } finally { t.close(); }
  });

  it('no id when claude may not take one (old or unknown version)', () => {
    const t = setup({ canName: false });
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.lines[0]).toBe('claude');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
    } finally { t.close(); }
  });

  it('no id when the extra flags pick the conversation themselves', () => {
    const t = setup({ extraFlags: '--model x -c' });
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.lines[0]).toBe('claude --model x -c');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      t.sm.suspend(id);
      t.store.setCliSessionId(id, U);
      t.sm.acceptRestore(id, { cols: 80, rows: 24 });
      expect(t.lines[1]).toBe('claude --model x -c --continue || claude --model x -c');
    } finally { t.close(); }
  });

  it('codex, shell and command overrides start as before', () => {
    const t = setup();
    try {
      const a = t.sm.create({ tool: 'codex', cwd: t.cwd, cols: 80, rows: 24 });
      const b = t.sm.create({ tool: 'shell', cwd: t.cwd, cols: 80, rows: 24 });
      const c = t.sm.create({ tool: 'claude', command: 'claude-dev', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.lines[0]).toBe('codex');
      expect(t.lines[2]).toBe('claude-dev');
      for (const id of [a, b, c]) expect(t.store.getSession(id)?.cliSessionId).toBeNull();
    } finally { t.close(); }
  });

  it('reopening a claude tab resumes its own conversation, else a new one under the same id', () => {
    const t = setup({ record: 'present' });
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe(`claude --resume ${U} || claude --session-id ${U}`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('unsure whether claude has a record: tries --resume first', () => {
    const t = setup({ record: 'unknown' });
    try {
      t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 });
      expect(t.lines[0]).toBe(`claude --resume ${U} || claude --session-id ${U}`);
    } finally { t.close(); }
  });

  it('no record of it (nothing was sent): a new conversation under the same id, never --continue', () => {
    const t = setup({ record: 'absent' });
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe(`claude --session-id ${U}`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('no record and claude may not take ids: a fresh claude, the id dropped', () => {
    const t = setup({ record: 'absent', canName: false });
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe('claude');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
    } finally { t.close(); }
  });

  it('a record but claude may not take ids: --resume U, else a fresh claude', () => {
    const t = setup({ record: 'present', canName: false });
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe(`claude --resume ${U} || claude`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('a tab with no id (from before this version) reopens as before', () => {
    const t = setup();
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', null), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe('claude --continue || claude');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
    } finally { t.close(); }
  });

  it('↻ on a codex tab resumes its own conversation', () => {
    const t = setup();
    try {
      const a = t.sm.create({ tool: 'codex', cwd: t.cwd, cols: 80, rows: 24 });
      t.store.setCliSessionId(a, U);
      const b = t.sm.restart(a, { cols: 80, rows: 24 })!;
      expect(t.lines[1]).toBe(`codex resume ${U} || codex`);
      expect(t.store.getSession(b)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('↻ on a claude tab keeps its id', () => {
    const t = setup();
    try {
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      const b = t.sm.restart(a, { cols: 80, rows: 24 })!;
      expect(t.lines[1]).toBe(`claude --resume ${V} || claude --session-id ${V}`);
      expect(t.store.getSession(b)?.cliSessionId).toBe(V);
    } finally { t.close(); }
  });

  it('a record check that throws falls back to the old start', () => {
    const t = setup({ record: () => { throw new Error('boom'); } });
    try {
      const id = t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 })!;
      expect(t.lines[0]).toBe('claude --continue || claude');
      expect(t.store.getSession(id)?.status).toBe('running');
    } finally { t.close(); }
  });

  it('a malformed stored id is ignored', () => {
    const t = setup();
    try {
      t.sm.acceptRestore(t.orphan('claude', 'not-a-uuid'), { cols: 80, rows: 24 });
      expect(t.lines[0]).toBe('claude --continue || claude');
    } finally { t.close(); }
  });

  it('a closed tab reopens on its conversation as a plain running tab (standby_at not carried over)', () => {
    const t = setup({ record: 'present' });
    try {
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      t.sm.suspend(a);
      expect(t.store.getSession(a)).toMatchObject({ status: 'orphaned', standbyAt: 1000, cliSessionId: V });
      const b = t.sm.acceptRestore(a, { cols: 80, rows: 24 })!;
      expect(t.lines[1]).toBe(`claude --resume ${V} || claude --session-id ${V}`);
      expect(t.store.getSession(b)).toMatchObject({ status: 'running', standbyAt: null, cliSessionId: V });
      expect(t.store.getSession(a)?.status).toBe('exited');
      // Closed by 유휴 탭 자동 종료: the same as by the user.
      t.sm.suspend(b, 'idle');
      expect(t.store.getSession(b)).toMatchObject({ status: 'orphaned', standbyAt: 1000 });
    } finally { t.close(); }
  });

  it('claudeNewConversation: a second claude tab on a folder is safe only when the new tab gets an id of its own', () => {
    const ok = setup();
    const old = setup({ canName: false });
    const own = setup({ extraFlags: '--model x -c' });
    const unaware = setup({ noConversations: true });
    try {
      expect(ok.sm.claudeNewConversation()).toEqual({ available: true, reason: null });
      expect(old.sm.claudeNewConversation()).toEqual({ available: false, reason: 'version' });
      expect(own.sm.claudeNewConversation()).toEqual({ available: false, reason: 'own-flags' });
      expect(unaware.sm.claudeNewConversation()).toEqual({ available: false, reason: 'version' });
      // "available" is what a new tab really does (planConversation): an id of its own.
      ok.sm.create({ tool: 'claude', cwd: ok.cwd, cols: 80, rows: 24 });
      expect(ok.lines[0]).toBe(`claude --session-id ${V}`);
    } finally { ok.close(); old.close(); own.close(); unaware.close(); }
  });

  it('claudeNewConversation: a gate that throws is "not available", not an error', () => {
    const t = setup();
    try {
      const sm = new SessionManager({
        store: t.store,
        makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
        eventRoot: join(root, 'sessions'),
        now: () => 1000,
        idGen: () => 'x1',
        conversations: { claudeCanName: () => { throw new Error('boom'); }, claudeRecord: () => 'present', newId: () => V },
      });
      expect(sm.claudeNewConversation()).toEqual({ available: false, reason: 'version' });
    } finally { t.close(); }
  });

  it('conversationOf: the id a reopen would start on, none when the user’s claude flags pick the conversation', () => {
    const t = setup();
    const f = setup({ extraFlags: '--model x --continue' });
    try {
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.sm.conversationOf(t.store.getSession(a)!)).toBe(V);
      expect(t.sm.conversationOf({ tool: 'codex', command: 'codex', cliSessionId: U })).toBe(U);
      expect(t.sm.conversationOf({ tool: 'codex', command: 'codex-dev', cliSessionId: U })).toBeNull();
      expect(t.sm.conversationOf({ tool: 'shell', command: null, cliSessionId: U })).toBeNull();
      expect(t.sm.conversationOf({ tool: 'claude', command: 'claude', cliSessionId: 'x' })).toBeNull();
      // A tab the tracker gave an id, while flags choose the conversation.
      expect(f.sm.conversationOf({ tool: 'claude', command: 'claude', cliSessionId: U })).toBeNull();
      expect(f.sm.conversationOf({ tool: 'codex', command: 'codex', cliSessionId: U })).toBe(U);
    } finally { t.close(); f.close(); }
  });

  it('without the conversation deps (tests, older callers) nothing changes', () => {
    const t = setup({ noConversations: true });
    try {
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 });
      expect(t.lines).toEqual(['claude', 'claude --continue || claude']);
      expect(t.store.getSession(a)?.cliSessionId).toBeNull();
    } finally { t.close(); }
  });
});

describe('SessionManager — a tab schedule reopens on the tab’s own conversation or not at all', () => {
  it('resume with no fallback (a failed resume must not become a fresh conversation)', () => {
    const t = setup({ record: 'present' });
    try {
      t.sm.acceptRestore(t.orphan('claude', U), { cols: 80, rows: 24 }, 'schedule');
      t.sm.acceptRestore(t.orphan('codex', U), { cols: 80, rows: 24 }, 'schedule');
      expect(t.lines).toEqual([`claude --resume ${U}`, `codex resume ${U}`]);
    } finally { t.close(); }
  });

  it('restart and reopenExited too; the client’s own reopen keeps its fallback', () => {
    const t = setup({ record: 'present' });
    try {
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      const b = t.sm.restart(a, { cols: 80, rows: 24 }, 'schedule')!;
      t.sm.kill(b);
      t.sm.reopenExited(b, { cols: 80, rows: 24 }, 'schedule');
      const c = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      t.sm.restart(c, { cols: 80, rows: 24 });
      expect(t.lines.slice(1)).toEqual([
        `claude --resume ${V}`, `claude --resume ${V}`,
        `claude --session-id ${V}`, `claude --resume ${V} || claude --session-id ${V}`,
      ]);
    } finally { t.close(); }
  });

  it.each([
    ['no record', 'absent' as const],
    ['the record check failing', (): RecordState => { throw new Error('boom'); }],
  ])('nothing to resume (%s): null, and the old tab is left as it was', (_what, record) => {
    const t = setup({ record });
    try {
      const o = t.orphan('claude', U);
      expect(t.sm.acceptRestore(o, { cols: 80, rows: 24 }, 'schedule')).toBeNull();
      expect(t.store.getSession(o)?.status).toBe('orphaned');
      const a = t.sm.create({ tool: 'claude', cwd: t.cwd, cols: 80, rows: 24 });
      expect(t.sm.restart(a, { cols: 80, rows: 24 }, 'schedule')).toBeNull();
      expect(t.store.getSession(a)?.status).toBe('running'); // its shell was not ended
      expect(t.lines).toHaveLength(1);
    } finally { t.close(); }
  });
});

describe('SessionManager — the processes a tab had when it first worked (유휴 탭 자동 종료)', () => {
  const settle = () => new Promise<void>((r) => setTimeout(r, 20)); // past PtyManager's 8 ms batch
  const NAMES = new Map([
    [10, 'cmd.exe'], [11, 'claude.exe'], [12, 'node.exe'], [13, 'conhost.exe'],
    [14, 'codex-code-mode-host.exe'], [15, 'OpenConsole.exe'], [16, ''],
  ]);

  function withJob(job: boolean) {
    const store = MetadataStore.open(join(root, 'session.db'));
    const ptys: FakePty[] = [];
    const state = { pids: [10, 11] };
    let n = 0;
    // The work-state clock and settle timers, moved by hand.
    const clock = { now: 1000 };
    let timers: Array<() => void> = [];
    const workState = new WorkStateTracker({
      now: () => clock.now,
      setTimer: (fn) => { timers.push(fn); return fn; },
      clearTimer: (h) => { timers = timers.filter((f) => f !== h); },
    });
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(
        () => { const p = fakePty(); ptys.push(p); return p; },
        hooks,
        () => (job ? { assign: () => true, memberPids: () => state.pids, killConsoleMembers: () => 0, close: () => {} } : null),
      ),
      eventRoot: join(root, 'sessions'),
      now: () => clock.now,
      idGen: () => `s${++n}`,
      workState,
      processNames: (pids) => new Map(pids.filter((p) => NAMES.has(p)).map((p) => [p, NAMES.get(p)!])),
    });
    const output = (i: number) => (ptys[i]!.onData as unknown as { mock: { calls: [(d: string) => void][] } }).mock.calls[0]![0];
    /** The stop that was settling counts now. */
    const settleStop = (): void => { const due = timers; timers = []; for (const f of due) f(); };
    /** A run of `ms` on tab `i`: spinner, then rest, then the stop settles. */
    const run = async (i: number, ms: number, spin = '\x1b]0;◐ Working\x07', rest = '\x1b]0;✳ Done\x07'): Promise<void> => {
      output(i)(spin);
      await settle();
      clock.now += ms;
      output(i)(rest);
      await settle();
      settleStop();
    };
    return { sm, store, state, clock, output, run, settleStop, close: () => store.close() };
  }

  it('nothing to compare until the tab first works; then what it started since, CLI helpers left out', async () => {
    const t = withJob(true);
    try {
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      expect(t.sm.everWorked(id)).toBe(false);
      expect(t.sm.extraProcesses(id)).toBeNull();
      t.output(0)('\x1b]0;◐ Working\x07');
      await settle();
      expect(t.sm.workInfo(id)?.state).toBe('working');
      expect(t.sm.everWorked(id)).toBe(false); // counts once the run ends as work
      expect(t.sm.extraProcesses(id)).toEqual([]);
      t.state.pids = [10, 11, 13, 14, 15];
      expect(t.sm.extraProcesses(id)).toEqual([]);
      t.state.pids = [10, 11, 12, 99];
      expect(t.sm.extraProcesses(id)).toEqual(['node.exe']); // 99 ended meanwhile
      t.state.pids = [10, 16];
      expect(t.sm.extraProcesses(id)).toEqual(['pid 16']); // unnamed counts
      t.state.pids = [10, 11];
      t.clock.now += 5000;
      t.output(0)('\x1b]0;✳ Done\x07');
      await settle();
      t.settleStop();
      expect(t.sm.workInfo(id)?.state).toBe('done');
      expect(t.sm.everWorked(id)).toBe(true);
      // Later work doesn't move the baseline (a dev server from the first
      // run must not become part of it).
      t.state.pids = [10, 11, 12];
      await t.run(0, 5000);
      expect(t.sm.extraProcesses(id)).toEqual(['node.exe']);
      t.sm.kill(id);
      expect(t.sm.everWorked(id)).toBe(false);
      expect(t.sm.extraProcesses(id)).toBeNull();
    } finally { t.close(); }
  });

  it('a start-up blink too short to be work drops its snapshot: the first real run takes it again', async () => {
    const t = withJob(true);
    try {
      const id = t.sm.create({ tool: 'codex', cwd: join(root, 'w'), cols: 80, rows: 24 });
      await t.run(0, 800, '\x1b]0;⠋ codex\x07', '\x1b]0;codex\x07');
      expect(t.sm.workInfo(id)).toMatchObject({ state: 'idle', runMs: 800 });
      expect(t.sm.everWorked(id)).toBe(false);
      expect(t.sm.extraProcesses(id)).toBeNull();
      t.state.pids = [10, 11, 12]; // a helper codex starts after the blink
      await t.run(0, 6000, '\x1b]0;⠋ codex\x07', '\x1b]0;codex\x07');
      expect(t.sm.everWorked(id)).toBe(true);
      expect(t.sm.extraProcesses(id)).toEqual([]);
      // Once it has worked, a later blink keeps the snapshot.
      await t.run(0, 500, '\x1b]0;⠋ codex\x07', '\x1b]0;codex\x07');
      expect(t.sm.everWorked(id)).toBe(true);
      expect(t.sm.extraProcesses(id)).toEqual([]);
    } finally { t.close(); }
  });

  it('remembers when the user last typed, not mouse or focus reports', () => {
    const t = withJob(true);
    try {
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      expect(t.sm.lastTypedAt(id)).toBeNull();
      t.sm.write(id, '\x1b[I');
      t.sm.write(id, '\x1b[<0;10;5M');
      expect(t.sm.lastTypedAt(id)).toBeNull();
      t.clock.now = 7000;
      t.sm.write(id, 'h');
      expect(t.sm.lastTypedAt(id)).toBe(7000);
      t.sm.kill(id);
      expect(t.sm.lastTypedAt(id)).toBeNull();
      const sh = t.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
      t.sm.write(sh, 'x');
      expect(t.sm.lastTypedAt(sh)).toBeNull();
    } finally { t.close(); }
  });

  it('a tab whose processes can’t be listed (no Job Object) can’t be compared', async () => {
    const t = withJob(false);
    try {
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      await t.run(0, 5000);
      expect(t.sm.everWorked(id)).toBe(true);
      expect(t.sm.extraProcesses(id)).toBeNull();
    } finally { t.close(); }
  });

  it('a plain shell tab is never compared', async () => {
    const t = withJob(true);
    try {
      const id = t.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
      t.output(0)('\x1b]0;◐ x\x07');
      await settle();
      expect(t.sm.everWorked(id)).toBe(false);
      expect(t.sm.workInfo(id)).toBeNull();
    } finally { t.close(); }
  });
});
