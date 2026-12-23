import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../session/PtyManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { createClientConnection } from './gateway.js';
import type { Notice, ScheduleEvent } from '../schedule/ScheduleService.js';
import type { BackgroundItem } from '../session/BackgroundMonitor.js';

function fakePty(): FakePty & { emit?: (data: string) => void } {
  const p: FakePty & { emit?: (data: string) => void } = {
    pid: 1, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {},
    onData: (cb) => { p.emit = cb; },
  };
  return p;
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-ws-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

async function start() {
  const store = MetadataStore.open(join(root, 'session.db'));
  const ptyHolders: FakePty[] = [];
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => {
      const p = fakePty(); ptyHolders.push(p); return p;
    }, hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1, idGen: () => 's-1',
  });
  return { sm, ptyHolders, cleanup: async () => { store.close(); } };
}

describe('createClientConnection', () => {
  it('resize message forwards to SessionManager', async () => {
    const { sm, cleanup } = await start();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });
      conn.handleMessage(JSON.stringify({ t: 'attach', sid: id, fromSeq: 1 }));
      conn.handleMessage(JSON.stringify({ t: 'resize', sid: id, cols: 120, rows: 32 }));
      expect(got.find((m) => m['kind'] === 'resize')?.['payload']).toMatchObject({ cols: 120, rows: 32 });
      conn.dispose();
    } finally { await cleanup(); }
  });

  it('a log that cannot be read still ends the replay and lets live output through', async () => {
    const { sm, cleanup } = await start();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const realRead = sm.readEvents.bind(sm);
      sm.readEvents = () => { throw new Error('EIO: drive gone'); };
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });
      conn.handleMessage(JSON.stringify({ t: 'attach', sid: id, fromSeq: 1 }));
      expect(got.some((m) => m['t'] === 'replay-end' && m['sid'] === id)).toBe(true);

      sm.write(id, 'live-input');
      const inputs = got.filter((m) => m['kind'] === 'input')
        .map((m) => (m['payload'] as Record<string, unknown>)['data']);
      expect(inputs).toContain('live-input');
      sm.readEvents = realRead;
      conn.dispose();
    } finally { await cleanup(); }
  });

  it('replays old output without the terminal questions in it; output just printed keeps them', async () => {
    const { sm, ptyHolders, cleanup } = await start();
    try {
      const id = sm.create({ tool: 'codex', cwd: '.', cols: 80, rows: 24 });
      (ptyHolders[0] as ReturnType<typeof fakePty>).emit!('a\x1b[?2004$p\x1b[6nb');
      await new Promise((r) => setTimeout(r, 50)); // PtyManager hands output on in batches
      const replayed = (): string => {
        const got: Array<Record<string, unknown>> = [];
        const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });
        conn.handleMessage(JSON.stringify({ t: 'attach', sid: id, fromSeq: 1 }));
        conn.dispose();
        return got.filter((m) => m['kind'] === 'output')
          .map((m) => (m['payload'] as Record<string, unknown>)['data']).join('');
      };
      // the event was logged at t=1 (the test clock)
      vi.useFakeTimers();
      vi.setSystemTime(500);
      expect(replayed()).toContain('a\x1b[?2004$p\x1b[6nb');
      vi.setSystemTime(60_000);
      const late = replayed();
      expect(late).toContain('ab');
      expect(late).not.toContain('\x1b[6n');
    } finally { vi.useRealTimers(); await cleanup(); }
  });

  it('replays history, streams live events, forwards writes, and stops after dispose', async () => {
    const { sm, cleanup } = await start();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      sm.write(id, 'past-input');
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });

      conn.handleMessage(JSON.stringify({ t: 'attach', sid: id, fromSeq: 1 }));
      expect(got.some((m) => m['t'] === 'replay-end' && m['sid'] === id)).toBe(true);

      conn.handleMessage(JSON.stringify({ t: 'write', sid: id, data: 'live-input' }));
      const inputs = got.filter((m) => m['kind'] === 'input')
        .map((m) => (m['payload'] as Record<string, unknown>)['data']);
      expect(inputs).toEqual(expect.arrayContaining(['past-input', 'live-input']));

      conn.handleMessage('not json');
      expect(got.some((m) => m['t'] === 'error' && m['code'] === 'bad_message')).toBe(true);

      conn.dispose();
      const before = got.length;
      sm.write(id, 'after-dispose');
      expect(got.length).toBe(before);
    } finally { await cleanup(); }
  });

  it('sends work state: every tab on connect, then each change, then gone', async () => {
    const { sm, ptyHolders, cleanup } = await start();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });
      const work = () => got.filter((m) => m.t === 'work-state');
      expect(work()[0]).toEqual({ t: 'work-state', full: true, items: [{ id, state: 'idle', since: 1 }] });
      // The fake PTY's data callback: PtyManager batches output, so wait a beat.
      const out = (ptyHolders[0] as FakePty & { emit?: (d: string) => void }).emit!;
      out('\x1b]0;◐ task\x07');
      await new Promise((r) => setTimeout(r, 50));
      expect(work().at(-1)).toEqual({ t: 'work-state', items: [{ id, state: 'working', since: 1 }] });
      sm.kill(id);
      expect(work().at(-1)).toEqual({ t: 'work-state', items: [{ id, gone: true }] });
      conn.dispose();
    } finally { await cleanup(); }
  });

  it('sends a claude/codex tab opened after connecting as watched (idle)', async () => {
    const { sm, cleanup } = await start();
    try {
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw)) });
      const id = sm.create({ tool: 'codex', cwd: '.', cols: 80, rows: 24 });
      expect(got.filter((m) => m.t === 'work-state').at(-1))
        .toEqual({ t: 'work-state', items: [{ id, state: 'idle', since: 1 }] });
      conn.dispose();
    } finally { await cleanup(); }
  });

  it('schedules: queued notices first, then changes and notices; a schedule’s reopen as session-replaced', () => {
    const store = MetadataStore.open(join(root, 'sched.db'));
    let n = 0;
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1, idGen: () => `s-${++n}`,
      // A schedule reopens only on the tab's own conversation: give it one.
      conversations: { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => '11111111-2222-4333-8444-555555555555' },
    });
    try {
      const listeners = new Set<(e: ScheduleEvent) => void>();
      const schedules = {
        clientConnected: (): Notice[] => [{ kind: 'missed', name: '야간', label: '탭' }],
        onEvent: (cb: (e: ScheduleEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      };
      const a = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm, schedules }, { send: (raw) => got.push(JSON.parse(raw)) });
      const mine = () => got.filter((m) => m.t !== 'work-state');
      expect(mine()).toEqual([{ t: 'schedule-notice', kind: 'missed', name: '야간', label: '탭' }]);

      for (const cb of listeners) cb({ t: 'changed' });
      for (const cb of listeners) cb({ t: 'notice', kind: 'failed', name: '야간', label: null, reason: '이유' });
      expect(mine().slice(1)).toEqual([
        { t: 'schedules-changed' },
        { t: 'schedule-notice', kind: 'failed', name: '야간', label: null, reason: '이유' },
      ]);

      // The client's own restart is not sent; a schedule's is, before its sessions-changed.
      got.length = 0;
      const b = sm.restart(a, { cols: 80, rows: 24 })!;
      expect(mine()).toEqual([{ t: 'sessions-changed' }]);
      got.length = 0;
      const c = sm.restart(b, { cols: 80, rows: 24 }, 'schedule')!;
      expect(mine()).toEqual([{ t: 'session-replaced', oldId: b, newId: c }, { t: 'sessions-changed' }]);

      conn.dispose();
      expect(listeners.size).toBe(0);
      got.length = 0;
      sm.restart(c, { cols: 80, rows: 24 }, 'schedule');
      expect(got).toEqual([]);
    } finally {
      sm.endAllForQuit();
      store.close();
    }
  });

  it('background marks: the full list on connect, then each change; none after dispose', async () => {
    const { sm, cleanup } = await start();
    try {
      const listeners = new Set<(id: string, item: BackgroundItem | null) => void>();
      const background = {
        snapshot: (): BackgroundItem[] => [{ id: 'a', names: ['node.exe'] }],
        onChange: (cb: (id: string, item: BackgroundItem | null) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      };
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm, background }, { send: (raw) => got.push(JSON.parse(raw)) });
      const mine = () => got.filter((m) => m.t === 'background');
      expect(mine()).toEqual([{ t: 'background', full: true, items: [{ id: 'a', names: ['node.exe'] }] }]);
      for (const cb of listeners) cb('b', { id: 'b', names: [], agents: 1 });
      for (const cb of listeners) cb('a', null);
      expect(mine().slice(1)).toEqual([
        { t: 'background', items: [{ id: 'b', names: [], agents: 1 }] },
        { t: 'background', items: [{ id: 'a', gone: true }] },
      ]);
      conn.dispose();
      expect(listeners.size).toBe(0);
    } finally { await cleanup(); }
  });

  it('context size: the full list on connect, then each change; none after dispose', async () => {
    const { sm, cleanup } = await start();
    try {
      type Item = { id: string; used: number | null; window: number | null; at: number };
      const listeners = new Set<(item: Item) => void>();
      const context = {
        snapshot: (): Item[] => [{ id: 'a', used: 5, window: 200_000, at: 1 }],
        onChange: (cb: (item: Item) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      };
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm, context }, { send: (raw) => got.push(JSON.parse(raw)) });
      const mine = () => got.filter((m) => m.t === 'context');
      expect(mine()).toEqual([{ t: 'context', full: true, items: [{ id: 'a', used: 5, window: 200_000, at: 1 }] }]);
      for (const cb of listeners) cb({ id: 'a', used: null, window: null, at: 0 });
      expect(mine().slice(1)).toEqual([{ t: 'context', items: [{ id: 'a', used: null, window: null, at: 0 }] }]);
      conn.dispose();
      expect(listeners.size).toBe(0);
    } finally { await cleanup(); }
  });

  it('standby offers (확인 후): the list on connect, then each change; none after dispose', async () => {
    const { sm, cleanup } = await start();
    try {
      const listeners = new Set<(items: Array<{ id: string; since: number }>) => void>();
      const standbyOffers = {
        offers: () => [{ id: 'a', since: 5 }],
        onOffers: (cb: (items: Array<{ id: string; since: number }>) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      };
      const got: Array<Record<string, unknown>> = [];
      const conn = createClientConnection({ sm, standbyOffers }, { send: (raw) => got.push(JSON.parse(raw)) });
      const mine = () => got.filter((m) => m.t === 'standby-offers');
      expect(mine()).toEqual([{ t: 'standby-offers', items: [{ id: 'a', since: 5 }] }]);
      for (const cb of listeners) cb([]);
      expect(mine().slice(1)).toEqual([{ t: 'standby-offers', items: [] }]);
      // Not one terminal's message: no sid.
      expect(mine().every((m) => !('sid' in m))).toBe(true);
      conn.dispose();
      expect(listeners.size).toBe(0);
    } finally { await cleanup(); }
  });

  it('sends no standby offers without the monitor (older callers, tests)', async () => {
    const { sm, cleanup } = await start();
    try {
      const got: string[] = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw).t) });
      expect(got).not.toContain('standby-offers');
      conn.dispose();
    } finally { await cleanup(); }
  });

  it('broadcasts sessions-changed on session mutations', async () => {
    const { sm, cleanup } = await start();
    try {
      const got: string[] = [];
      const conn = createClientConnection({ sm }, { send: (raw) => got.push(JSON.parse(raw).t) });
      sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      expect(got).toContain('sessions-changed');
      conn.dispose();
    } finally { await cleanup(); }
  });
});
