import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { EventLog } from '../store/EventLog.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager } from './SessionManager.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-sm-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeFakePty(): FakePty {
  return {
    pid: 4242,
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
}

function makeSm(opts?: {
  now?: () => number; idGen?: () => string;
  cliFlags?: (tool: string) => { yolo: boolean; extraFlags: string };
}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const ptys: FakePty[] = [];
  const ptyFactory = () => {
    const p = makeFakePty();
    ptys.push(p);
    return p;
  };
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(ptyFactory, hooks),
    eventRoot: join(root, 'sessions'),
    now: opts?.now ?? (() => 1000),
    idGen: opts?.idGen ?? (() => `sess-${ptys.length + 1}`),
    ...(opts?.cliFlags ? { cliFlags: opts.cliFlags } : {}),
  });
  return { sm, store, ptys, close: () => store.close() };
}

describe('SessionManager ConPTY choice', () => {
  it('runs AI CLI tabs on the bundled ConPTY and plain shells on the inbox one', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    const seen: Array<boolean | undefined> = [];
    let n = 0;
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager((_s, _a, o) => { seen.push(o.bundledConpty); return makeFakePty(); }, hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => `sess-${++n}`,
    });
    for (const tool of ['claude', 'codex', 'shell'] as const) {
      sm.create({ tool, cwd: join(root, 'w'), paneId: 'p', tabLabel: tool, cols: 80, rows: 24 });
    }
    expect(seen).toEqual([true, true, undefined]);
    store.close();
  });
});

describe('SessionManager — starting the CLI by full path', () => {
  it('uses the looked-up path on every start (new, restored, restarted) and a verbatim line', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    const calls: Array<{ args: string[]; raw: boolean | undefined }> = [];
    let n = 0;
    const exe = String.raw`C:\npm dir\claude.cmd`;
    const asked: string[] = [];
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager((_s, a, o) => { calls.push({ args: a, raw: o.rawCommandLine }); return makeFakePty(); }, hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => `s${++n}`,
      cliPath: (c) => { asked.push(c); return c === 'claude' ? exe : null; },
    });
    try {
      const a = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      sm.suspend(a);
      const b = sm.acceptRestore(a, { cols: 80, rows: 24 })!;
      sm.restart(b, { cols: 80, rows: 24 });
      sm.create({ tool: 'codex', cwd: join(root, 'w'), cols: 80, rows: 24 });
      expect(asked).toEqual(['claude', 'claude', 'claude', 'codex']);
      expect(calls[0]!.args[1]).toMatch(new RegExp(` & "${exe.replace(/\\/g, '\\\\')}"$`));
      expect(calls[1]!.args[1]).toContain(`& "${exe}" --continue || "${exe}"`);
      expect(calls[2]!.args[1]).toContain(`& "${exe}" --continue || "${exe}"`);
      expect(calls[3]!.args[1]).toMatch(/ & codex$/);
      expect(calls.every((c) => c.raw === true)).toBe(true);
    } finally { store.close(); }
  });
});

describe('SessionManager.create', () => {
  it('creates a session row, opens an EventLog, and spawns a PTY', () => {
    const { sm, store, ptys, close } = makeSm();
    const cwd = join(root, 'work', 'proj');
    const id = sm.create({
      tool: 'claude',
      cwd,
      paneId: 'pane-top-left',
      tabLabel: 'main',
      cols: 80,
      rows: 24,
    });

    expect(id).toBe('sess-1');
    const row = store.getSession(id);
    expect(row?.tool).toBe('claude');
    // create() normalizes path separators to the OS-canonical form.
    expect(row?.cwd).toBe(cwd);
    expect(row?.status).toBe('running');
    expect(ptys).toHaveLength(1);
    close();
  });

  it('list returns running sessions in lastSeenAt desc order', () => {
    let t = 1000;
    const { sm, close } = makeSm({ now: () => t });
    const a = sm.create({ tool: 'claude', cwd: join(root, 'a'), cols: 80, rows: 24 });
    t = 2000;
    const b = sm.create({ tool: 'codex', cwd: join(root, 'b'), cols: 80, rows: 24 });

    const ids = sm.list().map((s) => s.id);
    expect(ids).toEqual([b, a]);
    close();
  });

  it('get returns the SessionRow or null', () => {
    const { sm, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: join(root, 'x'), cols: 80, rows: 24 });
    expect(sm.get(id)?.tool).toBe('claude');
    expect(sm.get('missing')).toBeNull();
    close();
  });

  it('list also returns orphaned sessions (running first, then orphaned)', () => {
    const dbPath = join(root, 'session.db');
    {
      const seed = MetadataStore.open(dbPath);
      seed.createSession({ id: 's-old', tool: 'claude', cwd: join(root, 'old') }, 1000);
      seed.close();
    }
    const store = MetadataStore.open(dbPath);
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => makeFakePty(), hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 2000,
      idGen: () => 's-running',
    });
    sm.bootstrap({ dirtyHeartbeatAt: 1500 }); // marks s-old as orphaned
    sm.create({ tool: 'codex', cwd: join(root, 'new'), cols: 80, rows: 24 });
    const ids = sm.list().map((s) => s.id);
    expect(ids).toEqual(['s-running', 's-old']);
    const statuses = sm.list().map((s) => s.status);
    expect(statuses).toEqual(['running', 'orphaned']);
    store.close();
  });
});

describe('SessionManager write / resize / events', () => {
  it('write forwards to the PTY and records an input event', () => {
    const { sm, ptys, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    sm.write(id, 'hello');
    expect(ptys[0]?.write).toHaveBeenCalledWith('hello');
    const events = [...sm.readEvents(id, 1)];
    expect(events.map((e) => e.kind)).toContain('input');
    close();
  });

  it('readTail gives the end of a running tab\'s log, as written so far', () => {
    const { sm, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    sm.resize(id, 100, 30);
    sm.write(id, 'x'.repeat(5000));
    const all = [...sm.readEvents(id, 1)];
    const whole = sm.readTail(id, 1024 * 1024)!;
    expect(whole.complete).toBe(true);
    expect(whole.events.map((e) => e.seq)).toEqual(all.map((e) => e.seq));
    // A window smaller than the last line holds nothing of it.
    const small = sm.readTail(id, 1000)!;
    expect(small.complete).toBe(false);
    expect(small.events).toEqual([]);
    expect(sm.readTail('nope', 1000)).toBeNull();
    close();
  });

  it('resize forwards and records a resize event', () => {
    const { sm, ptys, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    sm.resize(id, 120, 30);
    expect(ptys[0]?.resize).toHaveBeenCalledWith(120, 30);
    const events = [...sm.readEvents(id, 1)];
    expect(events.find((e) => e.kind === 'resize')?.payload).toMatchObject({ cols: 120, rows: 30 });
    close();
  });

  it('PTY data is written as output events via the event log', async () => {
    vi.useFakeTimers();
    try {
      const { sm, ptys, close } = makeSm();
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const dataHandler = (ptys[0]!.onData as unknown as {
        mock: { calls: [(d: string) => void][] };
      }).mock.calls[0]?.[0]!;
      dataHandler('hello world');
      vi.advanceTimersByTime(20);
      const events = [...sm.readEvents(id, 1)];
      expect(events.find((e) => e.kind === 'output')?.payload).toMatchObject({ data: 'hello world' });
      close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SessionManager kill', () => {
  it('killing a running session writes exit and updates the DB', () => {
    const { sm, store, ptys, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    sm.kill(id);
    // PTY kill was forwarded
    expect(ptys[0]?.kill).toHaveBeenCalled();
    // DB row reflects exit
    expect(store.getSession(id)?.status).toBe('exited');
    close();
  });

  it('kill is a no-op for unknown id', () => {
    const { sm, close } = makeSm();
    expect(() => sm.kill('missing')).not.toThrow();
    close();
  });
});

describe('SessionManager bootstrap', () => {
  it('marks all DB-running sessions as orphaned with the carried heartbeat', () => {
    const dbPath = join(root, 'session.db');
    const eventRoot = join(root, 'sessions');
    // Seed the DB directly with a running row (simulating a previous daemon)
    {
      const seed = MetadataStore.open(dbPath);
      seed.createSession({ id: 's-old', tool: 'claude', cwd: 'D:/a' }, 1000);
      seed.close();
    }
    const store = MetadataStore.open(dbPath);
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) =>
        new PtyManager(() => makeFakePty(), hooks),
      eventRoot,
      now: () => 9999,
      idGen: () => 's-new',
    });
    sm.bootstrap({ dirtyHeartbeatAt: 5000 });
    expect(store.getSession('s-old')?.status).toBe('orphaned');
    expect(store.getSession('s-old')?.closedAt).toBe(5000);
    store.close();
  });

  it('bootstrap sweeps leftover running rows to orphaned even without a dirty heartbeat (좀비/스테일 정리)', () => {
    // At startup THIS process owns no PTYs, so a leftover 'running' row is a
    // dead prior process's — a dirty shutdown OR a zombie from a partially
    // failed create(). Both must become 'orphaned' (click-to-restore), never
    // stay 'running' (loads forever). closed_at falls back to now() when no
    // dirty heartbeat is known.
    const dbPath = join(root, 'session.db');
    {
      const seed = MetadataStore.open(dbPath);
      seed.createSession({ id: 's-x', tool: 'claude', cwd: 'D:/a' }, 1000);
      seed.close();
    }
    const store = MetadataStore.open(dbPath);
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => makeFakePty(), hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 9999,
      idGen: () => 's',
    });
    sm.bootstrap({});
    expect(store.getSession('s-x')?.status).toBe('orphaned');
    expect(store.getSession('s-x')?.closedAt).toBe(9999);
    store.close();
  });
});

describe('SessionManager.acceptRestore', () => {
  it('respawns from an orphaned session in the same cwd with the same tool', () => {
    const dbPath = join(root, 'session.db');
    const eventRoot = join(root, 'sessions');
    const oldCwd = join(root, 'work', 'proj');
    {
      const seed = MetadataStore.open(dbPath);
      seed.createSession({
        id: 's-old', tool: 'claude', cwd: oldCwd,
        paneId: 'pane-top-left', tabLabel: 'main',
      }, 1000);
      seed.close();
    }
    const store = MetadataStore.open(dbPath);
    const ptys: FakePty[] = [];
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) =>
        new PtyManager(() => { const p = makeFakePty(); ptys.push(p); return p; }, hooks),
      eventRoot,
      now: () => 9999,
      idGen: () => 's-new',
    });
    sm.bootstrap({ dirtyHeartbeatAt: 5000 });

    store.updatePinnedAt('s-old', 1234);
    store.updateTabNote('s-old', '시험 기준: docs/a.md');
    const newId = sm.acceptRestore('s-old', { cols: 80, rows: 24 });
    expect(newId).toBe('s-new');

    const newRow = store.getSession('s-new');
    expect(newRow?.tool).toBe('claude');
    expect(newRow?.cwd).toBe(oldCwd);
    expect(newRow?.paneId).toBe('pane-top-left');
    expect(newRow?.tabLabel).toBe('main');
    expect(newRow?.status).toBe('running');
    // A pinned tab stays pinned (same pin order) across restore.
    expect(newRow?.pinnedAt).toBe(1234);
    expect(newRow?.tabNote).toBe('시험 기준: docs/a.md');

    // Old orphan is consumed so it stops appearing in future restore offers.
    expect(store.getSession('s-old')?.status).toBe('exited');

    // A PTY was spawned
    expect(ptys).toHaveLength(1);
    store.close();
  });

  it('returns null when the old id is not orphaned', () => {
    const { sm, close } = makeSm();
    const live = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    expect(sm.acceptRestore(live, { cols: 80, rows: 24 })).toBeNull();
    close();
  });
});

describe('SessionManager 탭 순서', () => {
  it('a restored or restarted tab keeps its place; a new tab goes last', () => {
    let n = 0;
    let t = 1000;
    const { sm, store, close } = makeSm({ idGen: () => `s${++n}`, now: () => t });
    try {
      const cwd = join(root, 'w');
      const [a, b, c] = ['A', 'B', 'C'].map((tabLabel) =>
        sm.create({ tool: 'claude', cwd, cols: 80, rows: 24, paneId: 'p', tabLabel }));
      const place = (id: string): number => store.getSession(id)!.tabOrder!;
      const before = [a!, b!, c!].map(place);
      sm.suspend(b!);
      t = 2000;
      const b2 = sm.acceptRestore(b!, { cols: 80, rows: 24 })!;
      expect(place(b2)).toBe(before[1]);
      t = 3000;
      const a2 = sm.restart(a!, { cols: 80, rows: 24 })!;
      expect(place(a2)).toBe(before[0]);
      const tabs = sm.list().sort((x, y) => x.tabOrder! - y.tabOrder!).map((s) => s.tabLabel);
      expect(tabs).toEqual(['A', 'B', 'C']);
      // A tab opened after them still goes last.
      const d = sm.create({ tool: 'claude', cwd, cols: 80, rows: 24, paneId: 'p', tabLabel: 'D' });
      expect(place(d)).toBeGreaterThan(Math.max(...before));
    } finally { close(); }
  });
});

describe('SessionManager.restart', () => {
  it('kills the running PTY, spawns a fresh one with the same metadata + resume', () => {
    let counter = 0;
    const { sm, store, ptys, close } = makeSm({
      idGen: () => `sess-${++counter}`,
    });
    // Under the per-test temp root — create() mkdirs the cwd, so a fixed
    // path would leave stray folders on the real drive.
    const cwd = join(root, 'work', 'proj');
    const oldId = sm.create({
      tool: 'claude',
      cwd,
      cols: 80,
      rows: 24,
      paneId: 'pane-top-left',
      tabLabel: 'my-tab',
    });
    expect(ptys).toHaveLength(1);
    sm.setNote(oldId, '이 탭 메모');

    const newId = sm.restart(oldId, { cols: 100, rows: 30 });
    expect(newId).not.toBeNull();
    expect(newId).not.toBe(oldId);

    // Old PTY killed
    expect(ptys[0]?.kill).toHaveBeenCalled();
    // New PTY spawned (so we now have 2 entries; the second is live)
    expect(ptys).toHaveLength(2);

    // New session preserves metadata
    const newRow = store.getSession(newId as string);
    expect(newRow?.tool).toBe('claude');
    expect(newRow?.cwd).toBe(cwd);
    expect(newRow?.paneId).toBe('pane-top-left');
    expect(newRow?.tabLabel).toBe('my-tab');
    expect(newRow?.status).toBe('running');
    expect(newRow?.tabNote).toBe('이 탭 메모');

    // Old session now exited so the tab list doesn't double up
    expect(store.getSession(oldId)?.status).toBe('exited');

    close();
  });

  it('returns null when the id does not exist', () => {
    const { sm, close } = makeSm();
    expect(sm.restart('nonexistent', { cols: 80, rows: 24 })).toBeNull();
    close();
  });

  it('returns null when the session is orphaned (use acceptRestore instead)', () => {
    // Seed an orphaned row directly in the DB. SessionManager.kill won't
    // help because the session has no live PTY; restart() must reject so
    // the caller routes through acceptRestore instead.
    const { sm, store, close } = makeSm();
    store.createSession(
      { id: 's-orphan', tool: 'claude', cwd: '/x', paneId: null, tabLabel: null },
      100,
    );
    store.markRunningAsOrphaned(200);
    expect(store.getSession('s-orphan')?.status).toBe('orphaned');
    expect(sm.restart('s-orphan', { cols: 80, rows: 24 })).toBeNull();
    close();
  });
});

describe('SessionManager event subscription', () => {
  it('delivers output events to subscribers in real time', () => {
    const { sm, ptys, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    const received: string[] = [];
    sm.subscribe(id, (e) => { if (e.kind === 'output') received.push((e.payload['data'] as string) ?? ''); });
    const dataHandler = (ptys[0]!.onData as unknown as {
      mock: { calls: [(d: string) => void][] };
    }).mock.calls[0]?.[0]!;
    dataHandler('hello');
    return new Promise<void>((r) => setTimeout(() => {
      expect(received).toContain('hello');
      close();
      r();
    }, 20));
  });

  it('unsubscribe stops further delivery', () => {
    const { sm, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    let calls = 0;
    const off = sm.subscribe(id, () => { calls++; });
    sm.write(id, 'a');           // input event fires synchronously through emit
    expect(calls).toBe(1);
    off();
    sm.write(id, 'b');
    expect(calls).toBe(1);
    close();
  });

  it('emits exit events on kill', () => {
    const { sm, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    const kinds: string[] = [];
    sm.subscribe(id, (e) => kinds.push(e.kind));
    sm.kill(id);
    expect(kinds).toContain('exit');
    close();
  });
});

describe('SessionManager.lastBusyAt', () => {
  const settle = () => new Promise<void>((r) => setTimeout(r, 20)); // past PtyManager's 8 ms batch

  it('counts visible output only, and forgets a killed tab', async () => {
    let t = 1000;
    const { sm, ptys, close } = makeSm({ now: () => t });
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    const data = (ptys[0]!.onData as unknown as { mock: { calls: [(d: string) => void][] } }).mock.calls[0]![0];
    for (let i = 0; i < 5; i++) { data('\x1b(B\x0f\x1b[?1003h'); await settle(); t += 200; } // mouse-move replies
    expect(sm.lastBusyAt(id)).toBeNull();
    for (const s of ['a', 'b', 'c']) { data(s); await settle(); t += 200; }
    expect(sm.lastBusyAt(id)).toBe(t - 200);
    sm.kill(id);
    expect(sm.lastBusyAt(id)).toBeNull();
    close();
  });

  it('ignores the redraw that answers a resize or a mouse report, not output after typing', async () => {
    let t = 1000;
    const { sm, ptys, close } = makeSm({ now: () => t });
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    const data = (ptys[0]!.onData as unknown as { mock: { calls: [(d: string) => void][] } }).mock.calls[0]![0];
    const burst = async (): Promise<void> => {
      for (const s of ['x', 'y', 'z']) { data(s); await settle(); t += 50; }
    };
    sm.resize(id, 100, 30); t += 20;
    await burst();
    expect(sm.lastBusyAt(id)).toBeNull();
    t += 5000;
    sm.write(id, '\x1b[<64;10;5M'); t += 20; // wheel
    await burst();
    expect(sm.lastBusyAt(id)).toBeNull();
    t += 5000;
    sm.write(id, 'hello\r'); t += 20; // a prompt: what follows is work
    await burst();
    expect(sm.lastBusyAt(id)).toBe(t - 50);
    close();
  });
});

describe('SessionManager.rename and movePane', () => {
  it('rename updates tab_label', () => {
    const { sm, store, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, tabLabel: 'old' });
    sm.rename(id, 'new-label');
    expect(store.getSession(id)?.tabLabel).toBe('new-label');
    close();
  });

  it('rename empty string is rejected', () => {
    const { sm, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    expect(() => sm.rename(id, '')).toThrow();
    close();
  });

  it('movePane updates pane_id', () => {
    const { sm, store, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, paneId: 'pane-top-left' });
    sm.movePane(id, 'pane-top-right');
    expect(store.getSession(id)?.paneId).toBe('pane-top-right');
    close();
  });
});

describe('SessionManager BatchJobInterceptor integration', () => {
  it('intercepts "Terminate batch job (Y/N)?" and replies with N automatically', () => {
    vi.useFakeTimers();
    try {
      const { sm, ptys, close } = makeSm();
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const dataHandler = (ptys[0]!.onData as unknown as {
        mock: { calls: [(d: string) => void][] };
      }).mock.calls[0]?.[0]!;

      // Simulate the prompt appearing
      dataHandler('Some output...\nTerminate batch job (Y/N)?');
      vi.advanceTimersByTime(20);

      // Check that PTY.write was called with 'N\r'
      expect(ptys[0]?.write).toHaveBeenCalledWith('N\r');

      close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not intercept other output', () => {
    vi.useFakeTimers();
    try {
      const { sm, ptys, close } = makeSm();
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const dataHandler = (ptys[0]!.onData as unknown as {
        mock: { calls: [(d: string) => void][] };
      }).mock.calls[0]?.[0]!;

      // Get initial write call count
      const initialWriteCalls = (ptys[0]!.write as unknown as {
        mock: { calls: string[][] };
      }).mock.calls.length;

      // Send normal output
      dataHandler('hello world');
      vi.advanceTimersByTime(20);

      // write should not have been called again (no auto-reply)
      const finalWriteCalls = (ptys[0]!.write as unknown as {
        mock: { calls: string[][] };
      }).mock.calls.length;
      expect(finalWriteCalls).toBe(initialWriteCalls);

      close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up interceptor state on session exit', () => {
    vi.useFakeTimers();
    try {
      const { sm, ptys, close } = makeSm();
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const dataHandler = (ptys[0]!.onData as unknown as {
        mock: { calls: [(d: string) => void][] };
      }).mock.calls[0]?.[0]!;

      // Send data to populate the interceptor buffer
      dataHandler('Some data');
      vi.advanceTimersByTime(20);

      // Kill the session
      sm.kill(id);

      // Session should be marked as exited in the store
      const row = sm.get(id);
      expect(row?.status).toBe('exited');

      close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SessionManager.suspend', () => {
  it('kills the PTY and marks the session orphaned (not exited)', () => {
    const { sm, store, ptys, close } = makeSm();
    const id = sm.create({ tool: 'claude', cwd: join(root, 'p'), cols: 80, rows: 24 });
    sm.suspend(id);
    expect(ptys[0]!.kill).toHaveBeenCalledTimes(1);
    expect(store.getSession(id)?.status).toBe('orphaned');
    close();
  });

  it('leaves a suspended session restorable via acceptRestore', () => {
    const { sm, store, close } = makeSm();
    const id = sm.create({
      tool: 'claude', cwd: join(root, 'p'),
      paneId: 'pane-top-left', tabLabel: 'main', cols: 80, rows: 24,
    });
    sm.suspend(id);
    const newId = sm.acceptRestore(id, { cols: 80, rows: 24 });
    expect(newId).not.toBeNull();
    expect(store.getSession(newId!)?.status).toBe('running');
    expect(store.getSession(newId!)?.tabLabel).toBe('main');
    // old orphan consumed by acceptRestore → exited
    expect(store.getSession(id)?.status).toBe('exited');
    close();
  });

  it('is a no-op for an unknown session id', () => {
    const { sm, close } = makeSm();
    expect(() => sm.suspend('missing')).not.toThrow();
    close();
  });
});

describe('SessionManager.endAllForQuit', () => {
  const exitOf = (pty: FakePty) => (pty.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } })
    .mock.calls[0]?.[0]!;
  const dataOf = (pty: FakePty) => (pty.onData as unknown as { mock: { calls: [(d: string) => void][] } })
    .mock.calls[0]?.[0]!;

  it('ends every tab but leaves the rows restorable', () => {
    const { sm, store, ptys, close } = makeSm({ idGen: (() => { let n = 0; return () => `q-${++n}`; })() });
    const a = sm.create({ tool: 'claude', cwd: join(root, 'a'), cols: 80, rows: 24 });
    const b = sm.create({ tool: 'shell', cwd: join(root, 'b'), cols: 80, rows: 24 });
    store.markRunningAsOrphaned(500); // what the daemon's shutdown does first
    sm.endAllForQuit();
    expect(ptys.map((p) => (p.kill as ReturnType<typeof vi.fn>).mock.calls.length)).toEqual([1, 1]);
    expect(store.getSession(a)?.status).toBe('orphaned');
    expect(store.getSession(b)?.status).toBe('orphaned');
    expect(sm.liveProcesses()).toEqual([]);
    close();
  });

  it("the PTYs' late exit/data callbacks don't touch the store (already closed by then)", () => {
    const { sm, store, ptys, close } = makeSm();
    sm.create({ tool: 'shell', cwd: join(root, 'a'), cols: 80, rows: 24 });
    store.markRunningAsOrphaned(500);
    sm.endAllForQuit();
    close();
    expect(() => {
      dataOf(ptys[0]!)('late output');
      exitOf(ptys[0]!)({ exitCode: 1 });
    }).not.toThrow();
  });

  it('is harmless with no tabs open', () => {
    const { sm, close } = makeSm();
    expect(() => sm.endAllForQuit()).not.toThrow();
    close();
  });
});

describe('SessionManager — Settings › CLI 설정 flags', () => {
  const spawnArgs = (sm: SessionManager, id: string): string => {
    const ev = [...sm.readEvents(id, 1)].find((e) => e.kind === 'spawn');
    return String((ev?.payload['args'] as string[] | undefined)?.join(' ') ?? '');
  };

  it('cliFlags is authoritative over the request yoloMode and adds extra flags', () => {
    const { sm, close } = makeSm({ cliFlags: (t) => ({ yolo: t === 'codex', extraFlags: t === 'codex' ? '--no-daemon' : '' }) });
    try {
      const codex = sm.create({ tool: 'codex', cwd: join(root, 'a'), cols: 80, rows: 24, yoloMode: false });
      expect(spawnArgs(sm, codex)).toContain('codex --no-daemon --dangerously-bypass-approvals-and-sandbox');
      const claude = sm.create({ tool: 'claude', cwd: join(root, 'b'), cols: 80, rows: 24, yoloMode: true });
      expect(spawnArgs(sm, claude)).not.toContain('--dangerously-skip-permissions');
    } finally { close(); }
  });

  it('without cliFlags the request yoloMode still applies (back-compat)', () => {
    const { sm, close } = makeSm();
    try {
      const id = sm.create({ tool: 'claude', cwd: join(root, 'c'), cols: 80, rows: 24, yoloMode: true });
      expect(spawnArgs(sm, id)).toContain('claude --dangerously-skip-permissions');
    } finally { close(); }
  });
});

describe('SessionManager 세로탭 그룹', () => {
  it('creates a tab straight into a group slot', () => {
    const { sm, store, close } = makeSm();
    const id = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'pane-right', groupId: 'g1', groupSlot: 1 });
    const row = store.getSession(id)!;
    expect([row.groupId, row.groupSlot, row.paneId]).toEqual(['g1', 1, 'pane-right']);
    close();
  });

  it('a restored or restarted tab keeps its group and slot', () => {
    let n = 0;
    const { sm, store, close } = makeSm({ idGen: () => `s${++n}` });
    const a = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, groupId: 'g1', groupSlot: 3 });
    sm.suspend(a);
    const b = sm.acceptRestore(a, { cols: 80, rows: 24 })!;
    expect([store.getSession(b)?.groupId, store.getSession(b)?.groupSlot]).toEqual(['g1', 3]);
    const c = sm.restart(b, { cols: 80, rows: 24 })!;
    expect([store.getSession(c)?.groupId, store.getSession(c)?.groupSlot]).toEqual(['g1', 3]);
    close();
  });

  it('applyGroupMoves applies every move and notifies once', () => {
    let n = 0;
    const { sm, store, close } = makeSm({ idGen: () => `s${++n}` });
    const a = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, groupId: 'g1', groupSlot: 0 });
    const b = sm.create({ tool: 'shell', cwd: join(root, 'w2'), cols: 80, rows: 24 });
    const seen = vi.fn();
    sm.onMutation(seen);
    sm.applyGroupMoves([{ id: a, groupId: null, slot: null }, { id: b, groupId: 'g1', slot: 0 }]);
    expect(store.getSession(a)?.groupId).toBeNull();
    expect([store.getSession(b)?.groupId, store.getSession(b)?.groupSlot]).toEqual(['g1', 0]);
    expect(seen).toHaveBeenCalledTimes(1);
    close();
  });

  it('deleteGroup releases its tabs and notifies', () => {
    const { sm, store, close } = makeSm();
    store.createGroup({ id: 'g1', name: 'A', layout: 'four', sortOrder: 1 }, 1);
    const a = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, groupId: 'g1', groupSlot: 0 });
    const seen = vi.fn();
    sm.onMutation(seen);
    expect(sm.deleteGroup('g1')).toBe(true);
    expect(store.getSession(a)?.groupId).toBeNull();
    expect(seen).toHaveBeenCalledTimes(1);
    close();
  });
});

describe('SessionManager partial failures', () => {
  function makeFailingSm(failSpawn: () => boolean) {
    const store = MetadataStore.open(join(root, 'session.db'));
    const ptys: FakePty[] = [];
    let n = 0;
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => {
        if (failSpawn()) throw new Error('ConPTY start failed');
        const p = makeFakePty();
        ptys.push(p);
        return p;
      }, hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => `sess-${++n}`,
    });
    return { sm, store, ptys, close: () => store.close() };
  }

  it('a PTY that fails to start leaves no running tab behind', () => {
    const { sm, store, close } = makeFailingSm(() => true);
    expect(() => sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 })).toThrow(/ConPTY/);
    expect(sm.list()).toEqual([]);
    expect(store.getSession('sess-1')?.status).toBe('exited');
    close();
  });

  it('a restore whose PTY fails keeps the orphan to try again, without piling up tabs', () => {
    let fail = false;
    const { sm, store, close } = makeFailingSm(() => fail);
    const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    store.markRunningAsOrphaned(2000);
    fail = true;
    expect(() => sm.acceptRestore(id, { cols: 80, rows: 24 })).toThrow();
    expect(() => sm.acceptRestore(id, { cols: 80, rows: 24 })).toThrow();
    expect(sm.list().map((r) => [r.id, r.status])).toEqual([[id, 'orphaned']]);
    close();
  });

  it('a restart whose new PTY fails keeps the tab as a restorable placeholder', () => {
    let fail = false;
    const { sm, store, ptys, close } = makeFailingSm(() => fail);
    const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24, tabLabel: 'mine' });
    sm.setPinned(id, true);
    fail = true;
    expect(() => sm.restart(id, { cols: 80, rows: 24 })).toThrow();
    expect(ptys[0]?.kill).toHaveBeenCalled();
    const row = store.getSession(id);
    expect(row).toMatchObject({ status: 'orphaned', tabLabel: 'mine' });
    expect(row?.pinnedAt).not.toBeNull();
    expect(sm.list().map((r) => r.id)).toEqual([id]);
    close();
  });

  it('a database that cannot record an exit or a last-seen time does not break the tab flow', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    const ptys: FakePty[] = [];
    let t = 1000;
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => { const p = makeFakePty(); ptys.push(p); return p; }, hooks),
      eventRoot: join(root, 'sessions'),
      now: () => (t += 5000),
      idGen: () => 'sess-1',
    });
    try {
      const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      const events: string[] = [];
      sm.subscribe(id, (ev) => events.push(ev.kind));
      const mutations = vi.fn();
      sm.onMutation(mutations);
      let lastSeenTries = 0;
      store.updateLastSeen = () => { lastSeenTries++; throw new Error('SQLITE_BUSY'); };
      store.closeSession = () => { throw new Error('SQLITE_FULL'); };
      const onData = (ptys[0]!.onData as unknown as { mock: { calls: [(d: string) => void][] } }).mock.calls[0]![0];
      const onExit = (ptys[0]!.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } }).mock.calls[0]![0];
      onData('hello');
      // The exit flushes the batched output first, then ends the tab.
      expect(() => onExit({ exitCode: 0 })).not.toThrow();
      expect(lastSeenTries).toBe(1);
      expect(events).toEqual(['output', 'exit']);
      expect(mutations).toHaveBeenCalled();
      expect(sm.liveProcesses()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('an exit the database could not take is recorded later, or when the tab is closed', () => {
    vi.useFakeTimers();
    const store = MetadataStore.open(join(root, 'session.db'));
    const ptys: FakePty[] = [];
    let n = 0;
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => { const p = makeFakePty(); ptys.push(p); return p; }, hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => `sess-${++n}`,
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const realClose = store.closeSession.bind(store);
      let dbDown = true;
      store.closeSession = (...a) => { if (dbDown) throw new Error('SQLITE_FULL'); realClose(...a); };
      const exitOf = (i: number) => (ptys[i]!.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } }).mock.calls[0]![0];

      // 1. Retried on its own once the database takes writes again.
      const a = sm.create({ tool: 'claude', cwd: join(root, 'a'), cols: 80, rows: 24 });
      exitOf(0)({ exitCode: 3 });
      expect(store.getSession(a)?.status).toBe('running');
      dbDown = false;
      vi.advanceTimersByTime(5000);
      expect(store.getSession(a)).toMatchObject({ status: 'exited', exitCode: 3 });

      // 2. A tab left that way can still be closed (탭 닫기) or suspended (세션 닫기).
      dbDown = true;
      const b = sm.create({ tool: 'claude', cwd: join(root, 'b'), cols: 80, rows: 24 });
      const c = sm.create({ tool: 'claude', cwd: join(root, 'c'), cols: 80, rows: 24 });
      exitOf(1)({ exitCode: 0 });
      exitOf(2)({ exitCode: 0 });
      dbDown = false;
      sm.kill(b);
      sm.suspend(c);
      expect(store.getSession(b)?.status).toBe('exited');
      expect(store.getSession(c)?.status).toBe('orphaned');

      // 3. A long outage that uses up one tab's tries leaves a later failure its own.
      dbDown = true;
      const d = sm.create({ tool: 'claude', cwd: join(root, 'd'), cols: 80, rows: 24 });
      exitOf(3)({ exitCode: 0 });
      vi.advanceTimersByTime(5000 * 6);
      expect(store.getSession(d)?.status).toBe('running');
      const e = sm.create({ tool: 'claude', cwd: join(root, 'e'), cols: 80, rows: 24 });
      exitOf(4)({ exitCode: 0 });
      dbDown = false;
      vi.advanceTimersByTime(5000);
      expect(store.getSession(e)?.status).toBe('exited');
      expect(store.getSession(d)?.status).toBe('running'); // its tries are used up: closing it or the next start settles it
    } finally {
      errSpy.mockRestore();
      vi.useRealTimers();
      sm.endAllForQuit();
      store.close();
    }
  });

  it('a successful restart still retires the old tab', () => {
    const { sm, store, close } = makeFailingSm(() => false);
    const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const next = sm.restart(id, { cols: 80, rows: 24 })!;
    expect(store.getSession(id)?.status).toBe('exited');
    expect(sm.list().map((r) => r.id)).toEqual([next]);
    close();
  });

  it('a log that cannot be written (full disk, dropped drive) does not stop the tab', () => {
    const { sm, store, ptys, close } = makeFailingSm(() => false);
    const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const seen: string[] = [];
    sm.subscribe(id, (ev) => { seen.push(`${ev.kind}:${ev.seq}`); });
    const real = EventLog.prototype.tryWrite;
    const spy = vi.spyOn(EventLog.prototype, 'tryWrite').mockImplementation(function (this: EventLog, input) {
      const r = real.call(this, input);
      return { event: r.event, error: new Error('ENOSPC: no space left on device') };
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      sm.write(id, 'hi');
      expect(ptys[0]?.write).toHaveBeenCalledWith('hi');
      sm.resize(id, 100, 30);
      expect(ptys[0]?.resize).toHaveBeenCalledWith(100, 30);
      const onData = vi.mocked(ptys[0]!.onData).mock.calls[0]![0];
      const onExit = vi.mocked(ptys[0]!.onExit).mock.calls[0]![0];
      onData('out');
      onExit({ exitCode: 3 });
      expect(seen.map((s) => s.split(':')[0])).toEqual(['input', 'resize', 'output', 'exit']);
      // Still numbered in order, so a live screen keeps them.
      const seqs = seen.map((s) => Number(s.split(':')[1]));
      expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
      expect(store.getSession(id)).toMatchObject({ status: 'exited', exitCode: 3 });
      // Reported once per tab, not once per event.
      expect(errSpy.mock.calls.filter((c) => String(c[0]).includes('log write failed'))).toHaveLength(1);
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
    close();
  });

  it('closing a tab whose log cannot be written still closes it', () => {
    const { sm, store, close } = makeFailingSm(() => false);
    const id = sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const real = EventLog.prototype.tryWrite;
    const spy = vi.spyOn(EventLog.prototype, 'tryWrite').mockImplementation(function (this: EventLog, input) {
      return { event: real.call(this, input).event, error: new Error('EIO') };
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      sm.kill(id);
      expect(store.getSession(id)?.status).toBe('exited');
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
    close();
  });
});
