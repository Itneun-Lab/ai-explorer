/** What is left of a tab once it has ended, on every way a tab can end: kill,
 *  suspend, the PTY exiting by itself, a failed start, and the app
 *  quitting. Each starts from a tab with every kind of state filled in, so a
 *  forgotten piece shows as a leftover (the checks read only the public side
 *  of SessionManager). What the paths do differently — the events they send,
 *  the row they leave, what they announce — is pinned beside it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { EventLog } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager } from './SessionManager.js';
import { SignalHub } from './signalHub.js';
import type { WorkInfo } from './workState.js';

const V = '99999999-8888-4777-8666-555555555555';
const E = '\x1b';
const title = (s: string) => `${E}]0;${s}\x07`;
const REST = title('✳ 작업');
const WORK = title('◐ 작업');
const CMD_CLAUDE = title('C:\\Windows\\System32\\cmd.exe - claude');
const PASTE_ON = `${E}[?2004h`;
const AGY_FOOTER = `Gemini 3 Neon · medium · 1 task(s) · /tasks${E}[0m`;
/** Taken before any test spies on it. */
const REAL_TRY_WRITE = EventLog.prototype.tryWrite;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-sm-end-'));
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

interface Spawned {
  pty: FakePty;
  env: Record<string, string>;
  data: (d: string) => void;
  exit: (code: number) => void;
}

function harness(opts: { failSpawnAt?: number } = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const spawned: Spawned[] = [];
  const job = { pids: [101] };
  const names = new Map<number, string>([[101, 'cmd.exe'], [102, 'node.exe']]);
  const health: Array<string | null> = [];
  let n = 0;
  let calls = 0;
  let sm!: SessionManager;
  const hub = new SignalHub({ toolOf: (tab) => sm.toolOf(tab) });
  sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, _a, o) => {
      calls++;
      if (opts.failSpawnAt === calls) throw new Error('spawn failed');
      const pty: FakePty = { pid: 100 + calls, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
      const handler = <T>(f: unknown): T => (f as { mock: { calls: T[][] } }).mock.calls[0]![0] as T;
      spawned.push({
        pty, env: o.env,
        data: (d) => { handler<(x: string) => void>(pty.onData)(d); vi.advanceTimersByTime(20); },
        exit: (code) => handler<(r: { exitCode: number }) => void>(pty.onExit)({ exitCode: code }),
      });
      return pty;
    }, hooks, () => ({ assign: () => true, memberPids: () => job.pids, killConsoleMembers: () => 0, close: () => {} })),
    eventRoot: join(root, 'sessions'),
    now: () => Date.now(),
    idGen: () => `s${++n}`,
    tabRequestDir: join(root, 'tab-requests'),
    signalHub: hub,
    processNames: (pids) => new Map(pids.filter((p) => names.has(p)).map((p) => [p, names.get(p)!])),
    onLogHealth: (reason) => health.push(reason),
  });
  const mutations = { n: 0 };
  sm.onMutation(() => { mutations.n++; });
  const works: Array<{ sid: string; info: WorkInfo | null }> = [];
  sm.onWorkState((sid, info) => works.push({ sid, info }));
  const signal = (tab: string, cli: string, ev: string, data: unknown): void => {
    hub.acceptLine(JSON.stringify({ tab, cli, ev, t: 1, data }));
  };
  return { sm, store, hub, spawned, job, health, mutations, works, signal, close: () => store.close() };
}
type H = ReturnType<typeof harness>;

/** How many tabs' state objects the manager still holds (internal: the one
 *  place everything a tab remembers lives, so none left means none left). */
const heldTabs = (h: H): number => (h.sm as unknown as { registry: { size: number } }).registry.size;

/** Every public reading of a tab's state: all of it empty for an ended tab. */
function probe(h: H, id: string) {
  const sm = h.sm;
  return {
    tool: sm.toolOf(id),
    signalled: sm.isSignalled(id),
    agyContext: sm.agyContext(id),
    work: sm.workInfo(id),
    inWorkStates: sm.workStates().some((w) => w.id === id),
    draft: sm.hasDraft(id),
    draftSince: sm.draftSince(id),
    keyedAt: sm.lastKeyedAt(id),
    typedAt: sm.lastTypedAt(id),
    inputGeneration: sm.inputGeneration(id),
    cliState: sm.cliState(id),
    ready: sm.readyForInput(id, Date.now() + 3_600_000),
    everWorked: sm.everWorked(id),
    extra: sm.extraProcesses(id),
    extraList: sm.extraProcessList(id),
    shellUsers: sm.shellUsers(id),
    agyTasks: sm.agyTaskCount(id),
    busyAt: sm.lastBusyAt(id),
    live: sm.liveProcesses().some((p) => p.sessionId === id),
  };
}
const GONE: ReturnType<typeof probe> = {
  tool: null, signalled: false, agyContext: null, work: null, inWorkStates: false, draft: false, draftSince: null,
  keyedAt: null, typedAt: null, inputGeneration: 0, cliState: null, ready: false, everWorked: false, extra: null,
  extraList: null, shellUsers: null, agyTasks: 0, busyAt: null, live: false,
};

/** Every log write fails from now on (full disk, a drive that dropped out). */
function failLogWrites(): void {
  vi.spyOn(EventLog.prototype, 'tryWrite').mockImplementation(function (this: EventLog, input) {
    return { event: REAL_TRY_WRITE.call(this, input).event, error: new Error('EIO') };
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
}

/** A claude tab with all of it filled in: it started, rested, worked and
 *  finished (a baseline, "worked"), the user typed (draft, keys), a signal
 *  came (conversation id), a process started after the baseline, the log
 *  stopped being writable, a listener is subscribed and a prompt waits for
 *  the CLI to take it. */
async function loadedClaude(h: H) {
  const id = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1', tabLabel: 't' });
  const i = h.spawned.length - 1;
  const t = h.spawned[i]!;
  t.data(CMD_CLAUDE + PASTE_ON + REST);
  h.sm.write(id, 'a');
  t.data(WORK);
  vi.advanceTimersByTime(3500);
  t.data('line one');
  t.data('line two');
  t.data('line three');
  t.data(REST);
  vi.advanceTimersByTime(2500);
  h.sm.write(id, 'b');
  h.job.pids = [101, 102];
  h.signal(id, 'claude', 'SessionStart', { session_id: V });
  const events: SessionEvent[] = [];
  h.sm.subscribe(id, (ev) => { events.push(ev); });
  failLogWrites();
  h.sm.resize(id, 90, 30);
  const delivery = h.sm.deliverPrompt(id, 'a scheduled prompt');
  return { id, i, t, events, delivery, nonce: t.env['AIE_TAB_NONCE']! };
}

describe('a loaded tab (the starting point of every case below)', () => {
  it('really has all of that state before it ends', async () => {
    const h = harness();
    const { id, nonce } = await loadedClaude(h);
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(h.sm.tabNonceMatches(id, nonce)).toBe(true);
    expect(probe(h, id)).toMatchObject({
      tool: 'claude', signalled: true, inWorkStates: true, draft: true, inputGeneration: 2, cliState: 'up',
      everWorked: true, extra: ['node.exe'], live: true,
    });
    expect(heldTabs(h)).toBe(1);
    expect(probe(h, id).keyedAt).not.toBeNull();
    expect(probe(h, id).typedAt).not.toBeNull();
    expect(probe(h, id).busyAt).not.toBeNull();
    expect(h.health.at(-1)).toBe('error'); // the log stopped being writable
    expect(h.store.getSession(id)?.cliSessionId).toBe(V);
    h.close();
  });
});

type End = (h: H, tab: { id: string; t: Spawned }) => void;
const ENDS: Array<{ name: string; end: End; row: Record<string, unknown>; exitCode: number | null; announces: number }> = [
  { name: 'kill', end: (h, { id }) => h.sm.kill(id), row: { status: 'exited', exitCode: 0 }, exitCode: 0, announces: 1 },
  { name: 'suspend', end: (h, { id }) => h.sm.suspend(id), row: { status: 'orphaned', standbyAt: expect.any(Number) }, exitCode: 0, announces: 1 },
  { name: 'suspend for a restart', end: (h, { id }) => h.sm.suspend(id, 'restart'), row: { status: 'orphaned', standbyAt: null }, exitCode: 0, announces: 1 },
  { name: 'the PTY exiting by itself', end: (_h, { t }) => t.exit(7), row: { status: 'exited', exitCode: 7 }, exitCode: 7, announces: 1 },
];

describe.each(ENDS)('a tab ended by $name', ({ end, row, exitCode, announces }) => {
  it('leaves none of its state behind, and its waiting prompt ends', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    end(h, tab);
    expect(probe(h, tab.id)).toEqual(GONE);
    expect(heldTabs(h)).toBe(0);
    expect(h.hub.seen(tab.id)).toBe(false);
    expect(h.sm.tabNonceMatches(tab.id, tab.nonce)).toBe(false);
    await expect(tab.delivery).resolves.toBe('no-pty');
    h.close();
  });

  it('writes the exit event, tells its listeners, closes the log once and clears the log warning', async () => {
    const h = harness();
    const closeSpy = vi.spyOn(EventLog.prototype, 'close');
    const tab = await loadedClaude(h);
    const before = tab.events.length;
    end(h, tab);
    const exits = tab.events.slice(before).filter((e) => e.kind === 'exit');
    expect(exits.map((e) => e.payload['code'])).toEqual([exitCode]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(h.health.at(-1)).toBeNull();
    h.close();
  });

  it('leaves the row as that path does, and announces the change once', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    const mutated = h.mutations.n;
    end(h, tab);
    expect(h.store.getSession(tab.id)).toMatchObject(row);
    expect(h.mutations.n - mutated).toBe(announces);
    h.close();
  });

  it('tells work-state listeners the tab is gone', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    h.works.length = 0;
    end(h, tab);
    expect(h.works).toEqual([{ sid: tab.id, info: null }]);
    h.close();
  });

  it('ignores the PTY\'s late output and exit, and writes and resizes to the gone tab', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    end(h, tab);
    // A real PTY's exit always comes after kill()/suspend(): it must not
    // find the tab again (it would turn a suspended row into an exited one).
    const onDisk = (): number => [...h.sm.readEvents(tab.id, 1)].length;
    const rowAfterEnd = { ...h.store.getSession(tab.id)! };
    const eventsOnDisk = onDisk();
    const seen = tab.events.length;
    const writes = vi.mocked(tab.t.pty.write).mock.calls.length;
    const mutated = h.mutations.n;
    h.works.length = 0;
    vi.advanceTimersByTime(60_000);
    tab.t.data('late output');
    tab.t.exit(1);
    h.sm.write(tab.id, 'late input');
    h.sm.resize(tab.id, 10, 10);
    expect(tab.events.length).toBe(seen);
    expect(onDisk()).toBe(eventsOnDisk);
    expect(vi.mocked(tab.t.pty.write).mock.calls.length).toBe(writes);
    expect(h.store.getSession(tab.id)).toEqual(rowAfterEnd);
    expect(h.mutations.n).toBe(mutated);
    expect(h.works).toEqual([]);
    expect(probe(h, tab.id)).toEqual(GONE);
    h.close();
  });

  it('keeps its log readable from disk', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    end(h, tab);
    const kinds = [...h.sm.readEvents(tab.id, 1)].map((e) => e.kind);
    expect(kinds[0]).toBe('spawn');
    expect(kinds.at(-1)).toBe('exit');
    h.close();
  });
});

describe('what a work-state listener sees while the tab ends', () => {
  // The tab is not live any more when listeners hear that its work state is
  // gone, but the row still says running and the tab's own readings are
  // still there; the next sessions-changed comes after. Kept as it was.
  it.each([
    ['kill', (h: H, id: string) => h.sm.kill(id)],
    ['suspend', (h: H, id: string) => h.sm.suspend(id)],
    ['the PTY exiting', (h: H, id: string) => h.spawned[0]!.exit(1)],
  ])('%s', async (_name, end) => {
    const h = harness();
    const { id } = await loadedClaude(h);
    let seen: Record<string, unknown> | null = null;
    h.sm.onWorkState((sid, info) => {
      if (sid !== id || info !== null) return;
      seen = {
        status: h.store.getSession(id)?.status,
        cliState: h.sm.cliState(id), live: h.sm.liveProcesses().some((p) => p.sessionId === id),
        tool: h.sm.toolOf(id), draft: h.sm.hasDraft(id), keyed: h.sm.lastKeyedAt(id) !== null,
        inputGeneration: h.sm.inputGeneration(id),
        typedAt: h.sm.lastTypedAt(id), everWorked: h.sm.everWorked(id), extra: h.sm.extraProcesses(id),
        signalled: h.sm.isSignalled(id),
      };
    });
    end(h, id);
    expect(seen).toEqual({
      status: 'running', cliState: null, live: false,
      tool: 'claude', draft: true, keyed: true, inputGeneration: 2,
      typedAt: null, everWorked: false, extra: null, signalled: false,
    });
    h.close();
  });
});

describe('a tab ended while the database cannot take it', () => {
  it('kill: the tab is gone from memory; the exit is retried on purpose and recorded later', async () => {
    const h = harness();
    const { id } = await loadedClaude(h);
    const err = vi.spyOn(h.store, 'closeSession').mockImplementation(() => { throw new Error('database is locked'); });
    h.sm.kill(id);
    expect(probe(h, id)).toEqual(GONE);
    expect(heldTabs(h)).toBe(0);
    expect(h.store.getSession(id)?.status).toBe('running'); // nothing recorded yet
    err.mockRestore();
    vi.advanceTimersByTime(5000);
    expect(h.store.getSession(id)?.status).toBe('exited');
    h.close();
  });

  it('suspend: the throw reaches the caller after the tab was forgotten, with no announcement', async () => {
    const h = harness();
    const { id } = await loadedClaude(h);
    vi.spyOn(h.store, 'standbyOne').mockImplementation(() => { throw new Error('database is locked'); });
    const mutated = h.mutations.n;
    expect(() => h.sm.suspend(id)).toThrow('database is locked');
    expect(probe(h, id)).toEqual(GONE);
    expect(heldTabs(h)).toBe(0);
    expect(h.mutations.n).toBe(mutated);
    h.close();
  });
});

describe('a tab that cannot start', () => {
  it('forgets what the start made, leaves its row closed (-1) and does not announce', () => {
    const h = harness({ failSpawnAt: 1 });
    const closeSpy = vi.spyOn(EventLog.prototype, 'close');
    expect(() => h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 })).toThrow('spawn failed');
    expect(probe(h, 's1')).toEqual(GONE);
    expect(heldTabs(h)).toBe(0);
    expect(h.hub.seen('s1')).toBe(false);
    expect(h.store.getSession('s1')).toMatchObject({ status: 'exited', exitCode: -1 });
    expect(h.mutations.n).toBe(0);
    expect(h.works).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    // The spawn event it wrote before failing is still in the log, and no exit event was written.
    expect([...h.sm.readEvents('s1', 1)].map((e) => e.kind)).toEqual(['spawn']);
    h.close();
  });

  it('a start that fails while the log is unwritable leaves no log warning behind', () => {
    const h = harness({ failSpawnAt: 1 });
    failLogWrites();
    expect(() => h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 })).toThrow('spawn failed');
    expect(h.health).toEqual(['error', null]);
    h.close();
  });

  it('the next tab starts as usual', () => {
    const h = harness({ failSpawnAt: 1 });
    expect(() => h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 })).toThrow();
    const id = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    expect(id).toBe('s2');
    expect(h.sm.toolOf(id)).toBe('claude');
    h.close();
  });
});

describe('an agy tab', () => {
  async function loadedAgy(h: H) {
    const id = h.sm.create({ tool: 'agy' as never, cwd: join(root, 'w'), cols: 80, rows: 24 });
    const t = h.spawned[h.spawned.length - 1]!;
    t.data(`${PASTE_ON}ready ${AGY_FOOTER}`);
    expect(h.sm.agyTaskCount(id)).toBe(1); // the footer's count, until it signals
    h.signal(id, 'agy', 'title', {
      agent_state: 'working', task_count: 2, conversation_id: V,
      context_window: { context_window_size: 1000, used_percentage: 10 },
    });
    expect(h.sm.agyTaskCount(id)).toBe(2); // its own count
    expect(h.sm.agyContext(id)).toMatchObject({ used: 100, window: 1000 });
    return { id, t };
  }

  it.each([
    ['kill', (h: H, id: string, _t: Spawned) => h.sm.kill(id)],
    ['suspend', (h: H, id: string, _t: Spawned) => h.sm.suspend(id)],
    ['the PTY exiting', (_h: H, _id: string, t: Spawned) => t.exit(0)],
  ])('%s leaves no task count, context size, signal mark or work state', async (_name, end) => {
    const h = harness();
    const { id, t } = await loadedAgy(h);
    end(h, id, t);
    expect(probe(h, id)).toEqual(GONE);
    expect(h.hub.seen(id)).toBe(false);
    h.close();
  });

  it('quit leaves none either', async () => {
    const h = harness();
    const { id } = await loadedAgy(h);
    h.sm.endAllForQuit();
    expect(probe(h, id)).toEqual(GONE);
    expect(heldTabs(h)).toBe(0);
    h.close();
  });
});

describe('the app quitting', () => {
  it('forgets every tab without a word: no exit event, no work-state "gone", the rows as they were, nothing announced', async () => {
    const h = harness();
    const a = await loadedClaude(h);
    const b = await loadedClaude(h);
    const closeSpy = vi.spyOn(EventLog.prototype, 'close');
    h.store.markRunningAsOrphaned(500); // what the daemon's shutdown does first
    h.works.length = 0;
    const mutated = h.mutations.n;
    const before = a.events.length + b.events.length;
    h.sm.endAllForQuit();
    expect(heldTabs(h)).toBe(0);
    for (const tab of [a, b]) {
      expect(probe(h, tab.id)).toEqual(GONE);
      expect(h.hub.seen(tab.id)).toBe(false);
      expect(h.store.getSession(tab.id)).toMatchObject({ status: 'orphaned' });
      expect(vi.mocked(tab.t.pty.kill)).toHaveBeenCalledTimes(1);
    }
    // (a's prompt was settled while b was being loaded, as the clock ran on.)
    await expect(b.delivery).resolves.toBe('no-pty');
    expect(a.events.length + b.events.length).toBe(before);
    expect(h.works).toEqual([]);
    expect(h.mutations.n).toBe(mutated);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(h.health.at(-1)).toBeNull();
    h.close();
  });

  it('ends the PTYs only after the tabs are forgotten, so their late callbacks find nothing', async () => {
    const h = harness();
    const tab = await loadedClaude(h);
    h.store.markRunningAsOrphaned(500);
    let sawLive: boolean | null = null;
    vi.mocked(tab.t.pty.kill).mockImplementation(() => { sawLive = h.sm.liveProcesses().length > 0; });
    h.sm.endAllForQuit();
    expect(sawLive).toBe(false);
    h.close();
    expect(() => { tab.t.data('late'); tab.t.exit(1); }).not.toThrow();
  });

  it('a kill() right after finds no tab and leaves the rows alone', async () => {
    const h = harness();
    const { id } = await loadedClaude(h);
    h.store.markRunningAsOrphaned(500);
    h.sm.endAllForQuit();
    h.sm.kill(id);
    expect(h.store.getSession(id)).toMatchObject({ status: 'orphaned' });
    h.close();
  });
});
