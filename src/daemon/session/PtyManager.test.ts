import { describe, expect, it, vi } from 'vitest';
import { PtyManager, type PtyFactory, type FakePty } from './PtyManager.js';

function makeFakePty(): FakePty {
  return {
    pid: 1234,
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
}

describe('PtyManager spawn + kill', () => {
  it('spawn creates a PTY via the factory and returns its id', () => {
    const pty = makeFakePty();
    const factory: PtyFactory = vi.fn(() => pty);
    const m = new PtyManager(factory, { onData: vi.fn(), onExit: vi.fn() });

    const id = m.spawn({
      shell: 'cmd.exe',
      args: ['/k'],
      cwd: 'D:/work',
      cols: 80,
      rows: 24,
    });

    expect(id).toMatch(/^pty-\d+$/);
    expect(factory).toHaveBeenCalledWith(
      'cmd.exe', ['/k'],
      expect.objectContaining({ cwd: 'D:/work', cols: 80, rows: 24 }),
    );
  });

  it('passes a verbatim command line request through to the factory', () => {
    const factory: PtyFactory = vi.fn(() => makeFakePty());
    const m = new PtyManager(factory, { onData: vi.fn(), onExit: vi.fn() });
    m.spawn({ shell: 'cmd.exe', args: ['/k', 'x'], cwd: '.', cols: 80, rows: 24, rawCommandLine: true });
    m.spawn({ shell: 'cmd.exe', args: ['/k', 'x'], cwd: '.', cols: 80, rows: 24 });
    const opts = (factory as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[2] as { rawCommandLine?: boolean }).rawCommandLine);
    expect(opts).toEqual([true, undefined]);
  });

  it('kill calls pty.kill and removes it from the manager', () => {
    const pty = makeFakePty();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit: vi.fn() });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

    m.kill(id);
    expect(pty.kill).toHaveBeenCalled();
    // Killing again is a no-op (already removed)
    expect(() => m.kill(id)).not.toThrow();
  });

  it('killAll kills every active session', () => {
    const ptys = [makeFakePty(), makeFakePty(), makeFakePty()];
    let i = 0;
    const m = new PtyManager(() => ptys[i++]!, { onData: vi.fn(), onExit: vi.fn() });
    m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    m.killAll();
    for (const p of ptys) expect(p.kill).toHaveBeenCalled();
  });
});

describe('PtyManager write + resize', () => {
  it('write forwards bytes to the PTY (filtered for focus-in/out escapes)', () => {
    const pty = makeFakePty();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit: vi.fn() });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

    m.write(id, 'hello\x1b[I\x1b[Oworld');
    expect(pty.write).toHaveBeenCalledWith('helloworld');
  });

  it('write is a no-op for an unknown id', () => {
    const m = new PtyManager(() => makeFakePty(), { onData: vi.fn(), onExit: vi.fn() });
    expect(() => m.write('missing', 'x')).not.toThrow();
  });

  it('resize forwards to the PTY', () => {
    const pty = makeFakePty();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit: vi.fn() });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    m.resize(id, 120, 30);
    expect(pty.resize).toHaveBeenCalledWith(120, 30);
  });
});

describe('PtyManager data/exit callbacks', () => {
  it('hooks onData / onExit when spawning', () => {
    const pty = makeFakePty();
    const onData = vi.fn();
    const onExit = vi.fn();
    const m = new PtyManager(() => pty, { onData, onExit });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

    expect(pty.onData).toHaveBeenCalledOnce();
    expect(pty.onExit).toHaveBeenCalledOnce();

    // Simulate node-pty calling back with data
    const dataHandler = (pty.onData as unknown as { mock: { calls: [(d: string) => void][] } })
      .mock.calls[0]?.[0]!;
    dataHandler('hello');

    // 8 ms batching: not flushed yet
    expect(onData).not.toHaveBeenCalled();
  });

  it('flushes batched data after the batch window', async () => {
    vi.useFakeTimers();
    try {
      const pty = makeFakePty();
      const onData = vi.fn();
      const m = new PtyManager(() => pty, { onData, onExit: vi.fn() });
      const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

      const dataHandler = (pty.onData as unknown as { mock: { calls: [(d: string) => void][] } })
        .mock.calls[0]?.[0]!;
      dataHandler('ab');
      dataHandler('cd');
      vi.advanceTimersByTime(10);
      expect(onData).toHaveBeenCalledTimes(1);
      expect(onData).toHaveBeenCalledWith(id, 'abcd');
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits a single big PTY burst at 64KB chunk boundaries', async () => {
    vi.useFakeTimers();
    try {
      const pty = makeFakePty();
      const onData = vi.fn();
      const m = new PtyManager(() => pty, { onData, onExit: vi.fn() });
      const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

      const dataHandler = (pty.onData as unknown as { mock: { calls: [(d: string) => void][] } })
        .mock.calls[0]?.[0]!;
      // 200KB in a single PTY data event — the kind of burst a large diff dump produces.
      const big = 'x'.repeat(200_000);
      dataHandler(big);

      // The cap triggers synchronous flushes at the 64KB boundary, so the
      // first three chunks land immediately without waiting for the 8ms timer.
      // The 4th (8KB residual) waits for the timer.
      expect(onData).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(10);
      expect(onData).toHaveBeenCalledTimes(4);

      const chunks = onData.mock.calls.map((c) => (c as [string, string])[1]);
      expect(chunks.map((c) => c.length)).toEqual([64_000, 64_000, 64_000, 8_000]);
      expect(chunks.join('')).toBe(big);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never splits a UTF-16 surrogate pair across two chunks', async () => {
    vi.useFakeTimers();
    try {
      const pty = makeFakePty();
      const onData = vi.fn();
      const m = new PtyManager(() => pty, { onData, onExit: vi.fn() });
      const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

      const dataHandler = (pty.onData as unknown as { mock: { calls: [(d: string) => void][] } })
        .mock.calls[0]?.[0]!;
      // Land a non-BMP code point (rocket emoji = U+1F680, 2 UTF-16 code units)
      // exactly on the chunk boundary. Naive slicing would split the pair and
      // both halves would render as � on xterm.
      const lead = 'a'.repeat(63_999);
      const data = `${lead}🚀${'b'.repeat(10)}`;
      dataHandler(data);
      vi.advanceTimersByTime(10);

      const chunks = onData.mock.calls.map((c) => (c as [string, string])[1]);
      // First chunk should stop at 63_999 (back off from the surrogate),
      // second chunk gets the full 🚀 + tail.
      expect(chunks[0]?.length).toBe(63_999);
      expect(chunks[1]?.startsWith('🚀')).toBe(true);
      expect(chunks.join('')).toBe(data);
    } finally {
      vi.useRealTimers();
    }
  });

  it('onExit fires immediately with exit code and clears the entry', () => {
    const pty = makeFakePty();
    const onExit = vi.fn();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });

    const exitHandler = (pty.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } })
      .mock.calls[0]?.[0]!;
    exitHandler({ exitCode: 0 });
    expect(onExit).toHaveBeenCalledWith(id, 0);

    // Writing after exit is a no-op
    m.write(id, 'x');
    expect(pty.write).not.toHaveBeenCalled();
  });
});

describe('PtyManager releases the PTY library resources', () => {
  // node-pty keeps a worker thread per terminal that it doesn't always end
  // itself (see realPtyFactory.releaseConoutWorker).
  it('releases after closing the tab', () => {
    const pty = { ...makeFakePty(), release: vi.fn() };
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit: vi.fn() });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    m.kill(id);
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(pty.release).toHaveBeenCalledOnce();
  });

  it('releases when the shell exits on its own', () => {
    const pty = { ...makeFakePty(), release: vi.fn() };
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit: vi.fn() });
    m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    const exitHandler = (pty.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } })
      .mock.calls[0]?.[0]!;
    exitHandler({ exitCode: 0 });
    expect(pty.release).toHaveBeenCalledOnce();
  });

  it('a failing release never breaks closing the tab', () => {
    const pty = { ...makeFakePty(), release: vi.fn(() => { throw new Error('boom'); }) };
    const onExit = vi.fn();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit });
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    expect(() => m.kill(id)).not.toThrow();
    m.write(id, 'x');
    expect(pty.write).not.toHaveBeenCalled();
  });
});

describe('PtyManager ends what a tab started', () => {
  const fakeJob = () => ({
    memberPids: vi.fn(() => []), assign: vi.fn(() => true), killConsoleMembers: vi.fn(() => 1), close: vi.fn(),
  });
  const exitOf = (pty: FakePty) => (pty.onExit as unknown as { mock: { calls: [(r: { exitCode: number }) => void][] } })
    .mock.calls[0]?.[0]!;

  it('when the shell exits on its own (e.g. `exit`), not only when the tab closes', () => {
    const pty = makeFakePty();
    const job = fakeJob();
    const onExit = vi.fn();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit }, () => job);
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    exitOf(pty)({ exitCode: 0 });
    expect(job.killConsoleMembers).toHaveBeenCalledOnce();
    expect(job.close).toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledWith(id, 0);
  });

  it('a failing cleanup on exit still reports the exit', () => {
    const pty = makeFakePty();
    const job = { ...fakeJob(), killConsoleMembers: vi.fn(() => { throw new Error('denied'); }) };
    const onExit = vi.fn();
    const m = new PtyManager(() => pty, { onData: vi.fn(), onExit }, () => job);
    const id = m.spawn({ shell: 's', args: [], cwd: '.', cols: 80, rows: 24 });
    expect(() => exitOf(pty)({ exitCode: 3 })).not.toThrow();
    expect(onExit).toHaveBeenCalledWith(id, 3);
  });
});

describe('PtyManager.processIds', () => {
  const job = (pids: () => number[]) => ({
    memberPids: vi.fn(pids), assign: vi.fn(() => true), killConsoleMembers: vi.fn(() => 0), close: vi.fn(),
  });
  const spawnArgs = { shell: 's', args: [], cwd: '.', cols: 80, rows: 24 };

  it("returns the job's members", () => {
    const m = new PtyManager(() => makeFakePty(), { onData: vi.fn(), onExit: vi.fn() }, () => job(() => [1234, 5678]));
    const id = m.spawn(spawnArgs);
    expect(m.processIds(id)).toEqual({ pids: [1234, 5678], tracked: true });
  });

  it('falls back to the shell alone without a job, or when the job fails', () => {
    const noJob = new PtyManager(() => makeFakePty(), { onData: vi.fn(), onExit: vi.fn() });
    expect(noJob.processIds(noJob.spawn(spawnArgs))).toEqual({ pids: [1234], tracked: false });

    const broken = new PtyManager(() => makeFakePty(), { onData: vi.fn(), onExit: vi.fn() },
      () => job(() => { throw new Error('query failed'); }));
    expect(broken.processIds(broken.spawn(spawnArgs))).toEqual({ pids: [1234], tracked: false });
  });

  it('is null for an unknown or closed tab', () => {
    const m = new PtyManager(() => makeFakePty(), { onData: vi.fn(), onExit: vi.fn() });
    const id = m.spawn(spawnArgs);
    m.kill(id);
    expect(m.processIds(id)).toBeNull();
    expect(m.processIds('nope')).toBeNull();
  });
});
