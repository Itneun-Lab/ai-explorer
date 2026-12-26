import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import type { SessionRow } from '../types/session.js';
import type { RecordState } from '../session/conversations.js';
import type { CliState, DeliverResult, ReplaceOrigin } from '../session/SessionManager.js';
import type { WorkInfo, WorkState } from '../session/workState.js';
import { pasteBytes } from '../session/promptInput.js';
import { ScheduleStore } from './ScheduleStore.js';
import { ScheduleService, type ScheduleEvent, type ScheduleSessions } from './ScheduleService.js';
import {
  BUSY_RECHECK_MS, CLOCK_BACK_HOLD_MS, FIRST_TICK_AFTER_CLIENT_MS, FIRST_TICK_NO_CLIENT_MS, MAX_SCHEDULES, MAX_WAIT_MS, START_CHECK_MS,
  TICK_MS, WATCH_AFTER_DONE_MS,
} from './constants.js';

const U = '11111111-2222-4333-8444-555555555555';
const at = (s: string) => new Date(s).getTime();

/** A stand-in for SessionManager: tab rows and what it knows about them. */
class FakeSm implements ScheduleSessions {
  rows = new Map<string, SessionRow>();
  cli = new Map<string, CliState>();
  work = new Map<string, WorkState>();
  /** When a tab's work state began (default 0: long ago). */
  workSince = new Map<string, number>();
  keyed = new Map<string, number>();
  draft = new Set<string>();
  /** When a tab's draft was last touched (default 0: long ago). */
  draftAt = new Map<string, number>();
  worked = new Set<string>();
  /** WorkInfo.background per tab. */
  bg = new Map<string, number>();
  /** extraProcesses per tab (default []). */
  extra = new Map<string, string[] | null>();
  notReady = new Set<string>();
  deliverResult: DeliverResult = 'sent';
  delivered: Array<{ id: string; paste: string }> = [];
  /** Runs while a delivery settles (before the Enter checks). */
  duringDelivery: (() => void) | null = null;
  deliverThrows = false;
  users = new Map<string, string[] | null>();
  reopened: Array<{ how: string; old: string; origin: ReplaceOrigin }> = [];
  failReopen = false;
  private n = 0;
  private replacedCbs = new Set<(o: string, n: string, origin: ReplaceOrigin) => void>();
  private workCbs = new Set<(sid: string, info: WorkInfo | null) => void>();

  addRow(over: Partial<SessionRow> = {}): SessionRow {
    const row: SessionRow = {
      id: `t${++this.n}`, tool: 'claude', cwd: 'D:\\work\\proj', command: 'claude', profile: null, paneId: 'p1',
      tabLabel: '야간', cliSessionId: U, status: 'running', exitCode: null, createdAt: 0, lastSeenAt: 0,
      closedAt: null, pinnedAt: null, groupId: null, groupSlot: null, standbyAt: null, tabOrder: null, tabNote: null, model: null, effort: null, ...over,
    };
    this.rows.set(row.id, row);
    if (row.status === 'running') this.cli.set(row.id, 'up');
    return row;
  }

  workInfo(id: string): WorkInfo | null {
    const s = this.work.get(id);
    const since = this.workSince.get(id) ?? 0;
    const background = this.bg.get(id);
    const info: WorkInfo | null = s ? { state: s, since } : (this.rows.get(id)?.status === 'running' ? { state: 'idle', since } : null);
    return info && background !== undefined ? { ...info, background } : info;
  }
  cliState(id: string): CliState | null { return this.rows.get(id)?.status === 'running' ? (this.cli.get(id) ?? 'up') : null; }
  lastKeyedAt(id: string): number | null { return this.keyed.get(id) ?? null; }
  hasDraft(id: string): boolean { return this.draft.has(id); }
  draftSince(id: string): number | null { return this.draft.has(id) ? (this.draftAt.get(id) ?? 0) : null; }
  everWorked(id: string): boolean { return this.worked.has(id); }
  extraProcesses(id: string): string[] | null { return this.extra.has(id) ? this.extra.get(id)! : []; }
  readyForInput(id: string): boolean { return this.rows.get(id)?.status === 'running' && !this.notReady.has(id) && this.cliState(id) === 'up'; }
  async deliverPrompt(id: string, paste: string, stillWanted: () => boolean = () => true): Promise<DeliverResult> {
    this.delivered.push({ id, paste });
    await Promise.resolve();
    if (this.deliverThrows) throw new Error('write failed');
    this.duringDelivery?.();
    if (this.deliverResult === 'sent' && !stillWanted()) return 'cancelled';
    return this.deliverResult;
  }
  shellUsers(id: string): string[] | null { return this.users.has(id) ? this.users.get(id)! : []; }
  conversationOf(row: Pick<SessionRow, 'tool' | 'command' | 'cliSessionId'>): string | null { return row.cliSessionId; }
  onReplaced(cb: (o: string, n: string, origin: ReplaceOrigin) => void): () => void { this.replacedCbs.add(cb); return () => this.replacedCbs.delete(cb); }
  onWorkState(cb: (sid: string, info: WorkInfo | null) => void): () => void { this.workCbs.add(cb); return () => this.workCbs.delete(cb); }

  private replace(how: string, oldId: string, origin: ReplaceOrigin, from: SessionRow['status']): string | null {
    const old = this.rows.get(oldId);
    if (!old || old.status !== from) return null;
    if (this.failReopen) throw new Error('spawn failed');
    this.reopened.push({ how, old: oldId, origin });
    const { id: _old, ...rest } = old;
    const fresh = this.addRow({ ...rest, status: 'running', standbyAt: null });
    this.draft.delete(oldId);
    old.status = 'exited';
    this.cli.delete(oldId);
    this.work.delete(oldId);
    for (const cb of this.replacedCbs) cb(oldId, fresh.id, origin);
    return fresh.id;
  }
  acceptRestore(id: string, _d: unknown, origin: ReplaceOrigin = 'client') { return this.replace('restore', id, origin, 'orphaned'); }
  restart(id: string, _d: unknown, origin: ReplaceOrigin = 'client') { return this.replace('restart', id, origin, 'running'); }
  reopenExited(id: string, _d: unknown, origin: ReplaceOrigin = 'schedule') { return this.replace('recreate', id, origin, 'exited'); }

  setWork(id: string, state: WorkState | null): void {
    if (state === null) this.work.delete(id); else this.work.set(id, state);
    for (const cb of this.workCbs) cb(id, state === null ? null : { state, since: Date.now() });
  }
}

let dir: string;
let meta: MetadataStore;
let store: ScheduleStore;
let sm: FakeSm;
let records: { claude: RecordState; codex: RecordState };
let blocked: string | null;
/** While set, preparing a CLI (prepareStart) waits for it. */
let gate: Promise<void> | null;
let svc: ScheduleService;
let events: ScheduleEvent[];
let idn = 0;

/** Set: runs restart a CLI whose draft sat this long (대기 전환's minutes). */
let staleDraftMs: number | undefined;
let bgTabs: Set<string>;

function make(): ScheduleService {
  return new ScheduleService({
    ...(staleDraftMs !== undefined ? { staleDraftMs: () => staleDraftMs! } : {}),
    inBackground: (id) => bgTabs.has(id),
    store,
    sessions: { getSession: (id: string) => sm.rows.get(id) ?? null },
    sm,
    records: { claude: () => records.claude, codex: () => records.codex },
    prepareStart: async () => { if (gate) await gate; return blocked; },
    win32Input: true,
    now: () => Date.now(),
    idGen: () => `sch${++idn}`,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at('2026-12-07T21:00'));
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-svc-'));
  meta = MetadataStore.open(join(dir, 'session.db'));
  store = new ScheduleStore(meta.handle);
  sm = new FakeSm();
  records = { claude: 'present', codex: 'present' };
  blocked = null;
  staleDraftMs = undefined;
  bgTabs = new Set();
  gate = null;
  events = [];
  svc = make();
});

afterEach(() => {
  svc.stop();
  meta.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** Start the service with a client listening and the first check done. */
async function startWithClient(): Promise<void> {
  svc.start();
  svc.onEvent((e) => events.push(e));
  svc.clientConnected();
  await vi.advanceTimersByTimeAsync(FIRST_TICK_AFTER_CLIENT_MS);
}

const addDaily = (tab: string, time = '22:03', name = '야간 시험') => {
  const r = svc.add({ name, prompt: '빌드하고 시험해줘', daily: time }, tab);
  if (!r.ok) throw new Error(r.message);
  return r.schedule.id;
};

const notices = () => events.filter((e) => e.t === 'notice');

describe('adding', () => {
  it('adds for a claude/codex tab with a known conversation; same request again gives the same schedule', () => {
    const t = sm.addRow();
    svc.onEvent((e) => events.push(e));
    const a = svc.add({ name: '야간', prompt: '\uFEFF시험\r\n', daily: '22:03', days: ['mon', 'fri'] }, t.id);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.existed).toBe(false);
    expect(a.schedule).toMatchObject({ name: '야간', prompt: '시험', when: { kind: 'daily', timeHm: '22:03', days: (1 << 1) | (1 << 5) } });
    expect(a.schedule.nextAt).toBe(at('2026-12-07T22:03')); // a Monday
    expect(a.schedule.target).toEqual({ sessionId: t.id, label: '야간', state: 'running' });
    const again = svc.add({ name: '야간', prompt: '시험', daily: '22:03', days: ['fri', 'mon'] }, t.id);
    expect(again.ok && again.existed && again.schedule.id).toBe(a.schedule.id);
    expect(store.count()).toBe(1);
    expect(notices()).toEqual([{ t: 'notice', kind: 'added', name: '야간', label: '야간' }]);
  });

  it('refuses bad input', () => {
    const t = sm.addRow();
    const bad = (input: Parameters<ScheduleService['add']>[0]) => {
      const r = svc.add(input, t.id);
      return r.ok ? 'ok' : r.error;
    };
    expect(bad({ name: '', prompt: 'p', daily: '22:03' })).toBe('bad-request');
    expect(bad({ name: 'x'.repeat(61), prompt: 'p', daily: '22:03' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: '  ', daily: '22:03' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'x'.repeat(8001), daily: '22:03' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', daily: '22:03', at: '2026-12-08 10:00' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', daily: '7:00' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', daily: '07:00', days: ['someday'] })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', at: '2026-12-07 20:00' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', at: '2027-02-07 20:00' })).toBe('bad-request');
    expect(bad({ name: 'n', prompt: 'p', at: '2026-12-08 10:00' })).toBe('ok');
  });

  it('refuses tabs it could not reopen on the same conversation, and over the limit', () => {
    const shell = sm.addRow({ tool: 'shell', command: 'shell' });
    const noId = sm.addRow({ cliSessionId: null });
    expect(svc.add({ name: 'n', prompt: 'p', daily: '22:03' }, shell.id)).toMatchObject({ ok: false, error: 'unsupported-tab' });
    expect(svc.add({ name: 'n', prompt: 'p', daily: '22:03' }, noId.id)).toMatchObject({ ok: false, error: 'unsupported-tab' });
    expect(svc.add({ name: 'n', prompt: 'p', daily: '22:03' }, 'nope')).toMatchObject({ ok: false, error: 'unsupported-tab' });
    const t = sm.addRow();
    for (let i = 0; i < MAX_SCHEDULES; i++) addDaily(t.id, '22:03', `n${i}`);
    expect(svc.add({ name: 'more', prompt: 'p', daily: '22:03' }, t.id)).toMatchObject({ ok: false, error: 'limit' });
  });
});

describe('running on time', () => {
  it('delivers to a resting tab at its time, logs it and watches the work end', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    await startWithClient();
    expect(sm.delivered).toHaveLength(0);
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toEqual([{ id: t.id, paste: '\x1b[200~빌드하고 시험해줘\x1b[201~' }]);
    expect(store.listRuns(5)[0]).toMatchObject({ scheduleId: id, outcome: 'delivered', sessionId: t.id, slotAt: at('2026-12-07T22:03') });
    // Delivered, the work not ended yet: no longer "running" (지금 실행 is free),
    // but still followed — the panel says 작업 중, not 끝을 확인하지 못함.
    expect(svc.list()[0]).toMatchObject({ running: null, watching: true });
    sm.setWork(t.id, 'working');
    expect(svc.list()[0]?.watching).toBe(true);
    sm.setWork(t.id, 'done');
    expect(store.listRuns(5)[0]).toMatchObject({ workState: 'done' });
    // A question drawn right after: input.
    sm.setWork(t.id, 'input');
    expect(store.listRuns(5)[0]).toMatchObject({ workState: 'input' });
    expect(svc.list()[0]?.watching).toBe(false);
    // Same slot never again.
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    expect(sm.delivered).toHaveLength(1);
  });

  it('waits while the tab works, then delivers at a 10-minute check — not the moment the work ends', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.work.set(t.id, 'working');
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(0);
    expect(svc.list()[0]?.running).toEqual({ waitingReason: '작업 중 · 22:13에 다시 확인' });
    // Still working at the first check: the next one.
    await vi.advanceTimersByTimeAsync(BUSY_RECHECK_MS);
    expect(svc.list()[0]?.running?.waitingReason).toMatch(/^작업 중 · 22:23에 다시 확인$/);
    sm.work.set(t.id, 'done');
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('지금은 쉬는 중 · 22:23에 다시 확인');
    await vi.advanceTimersByTimeAsync(BUSY_RECHECK_MS);
    expect(sm.delivered).toHaveLength(1);
  });

  it('a start-up spinner blink is not work: no 10-minute hold', async () => {
    const t = sm.addRow({ tool: 'codex', command: 'codex' });
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    sm.work.set(t.id, 'working');
    sm.workSince.set(t.id, Date.now() + TICK_MS - 1000); // the spinner appeared a moment before the check
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(svc.list()[0]?.running?.waitingReason).toBe('작업 중');
    sm.work.set(t.id, 'idle');
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
  });

  it('waits for recent keys and a draft', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    sm.keyed.set(t.id, Date.now());
    sm.draft.add(t.id);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(svc.list()[0]?.running?.waitingReason).toBe('최근에 입력한 내용이 있음');
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(svc.list()[0]?.running?.waitingReason).toBe('입력창에 쓰다 만 글이 있는 것 같음');
    sm.draft.delete(t.id);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
  });

  describe('a stale draft (대기 전환\'s minutes untouched)', () => {
    const TEN = 10 * 60_000;
    async function staleTab(setup: (id: string) => void = () => {}) {
      staleDraftMs = TEN;
      svc = make();
      const t = sm.addRow();
      const id = addDaily(t.id);
      await startWithClient();
      sm.draft.add(t.id);
      setup(t.id);
      vi.setSystemTime(at('2026-12-07T22:03'));
      sm.draftAt.set(t.id, Date.now() - TEN + 2 * TICK_MS); // touched 10 minutes ago at the 2nd tick
      await vi.advanceTimersByTimeAsync(TICK_MS);
      return { t, id };
    }

    it('waits while fresh, then restarts the CLI on the same conversation and delivers into the new tab', async () => {
      const { t, id } = await staleTab();
      expect(sm.reopened).toHaveLength(0);
      expect(svc.list()[0]?.running?.waitingReason).toBe('입력창에 쓰다 만 글이 있는 것 같음');
      await vi.advanceTimersByTimeAsync(TICK_MS * 2);
      expect(sm.reopened).toEqual([{ how: 'restart', old: t.id, origin: 'schedule' }]);
      const newId = store.get(id)!.sessionId;
      await vi.advanceTimersByTimeAsync(TICK_MS);
      expect(sm.delivered).toEqual([{ id: newId, paste: expect.any(String) }]);
      expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'delivered', reason: '입력창의 오래된 쓰다 만 글을 지우려고 CLI를 다시 시작함' });
    });

    it.each([
      ['the background mark', (id: string) => { bgTabs.add(id); }, '백그라운드 작업이 있어 다시 시작하지 않음'],
      ['background work in its status line', (id: string) => { sm.bg.set(id, 1); }, '백그라운드 작업이 있어 다시 시작하지 않음'],
      ['a process the CLI left', (id: string) => { sm.worked.add(id); sm.extra.set(id, ['node.exe']); }, '탭에서 다른 프로그램이 실행 중(node.exe)이라 다시 시작하지 않음'],
      ['processes it can\'t list', (id: string) => { sm.worked.add(id); sm.extra.set(id, null); }, '탭의 프로세스를 확인할 수 없어 다시 시작하지 않음'],
    ])('not restarted with %s', async (_what, setup, reason) => {
      await staleTab(setup);
      await vi.advanceTimersByTimeAsync(TICK_MS * 2);
      expect(sm.reopened).toHaveLength(0);
      expect(svc.list()[0]?.running?.waitingReason).toBe(`입력창에 오래된 쓰다 만 글이 있는 것 같음 · ${reason}`);
    });

    it('a tab that worked with nothing extra left is restarted', async () => {
      const { t } = await staleTab((id) => { sm.worked.add(id); });
      await vi.advanceTimersByTimeAsync(TICK_MS * 2);
      expect(sm.reopened).toMatchObject([{ how: 'restart', old: t.id }]);
    });

    it('the remote web still only waits on a stale draft', async () => {
      const { t } = await staleTab();
      vi.setSystemTime(Date.now() + TEN);
      expect(svc.outsideBlock(t.id, null)).toBe('입력창에 쓰다 만 글이 있는 것 같음');
    });
  });

  it('skips after 3 hours of waiting (checked before anything else)', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.work.set(t.id, 'working');
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    vi.setSystemTime(at('2026-12-07T22:03') + MAX_WAIT_MS + 1);
    sm.work.set(t.id, 'done'); // would deliver, but expiry comes first
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(0);
    expect(store.listRuns(5)[0]).toMatchObject({ outcome: 'skipped' });
    expect(notices().at(-1)).toMatchObject({ kind: 'skipped', name: '야간 시험' });
  });

  it('notes a slot missed while the app was off, once', async () => {
    const t = sm.addRow();
    vi.setSystemTime(at('2026-12-05T10:00'));
    addDaily(t.id);
    vi.setSystemTime(at('2026-12-07T21:00'));
    await startWithClient();
    const runs = store.listRuns(10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: 'missed', slotAt: at('2026-12-06T22:03') });
    expect(notices().at(-1)).toMatchObject({ kind: 'missed' });
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(store.listRuns(10)).toHaveLength(1);
  });

  it('a one-time schedule turns off after its run; run now does not turn it off', async () => {
    const t = sm.addRow();
    const r = svc.add({ name: '한 번', prompt: 'p', at: '2026-12-07 22:00' }, t.id);
    if (!r.ok) throw new Error(r.message);
    await startWithClient();
    expect(svc.runNow(r.schedule.id).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    expect(store.get(r.schedule.id)?.enabled).toBe(true);
    expect(store.listRuns(1)[0]?.manual).toBe(true);
    sm.setWork(t.id, null); // tab gone: watch ends
    vi.setSystemTime(at('2026-12-07T22:00'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(2);
    expect(store.get(r.schedule.id)?.enabled).toBe(false);
  });
});

describe('reopening on the same conversation', () => {
  async function dueNow() {
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
  }

  it('a closed tab: restore (as the schedule), then deliver to the new row', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    t.status = 'orphaned';
    await startWithClient();
    await dueNow();
    expect(sm.reopened).toEqual([{ how: 'restore', old: t.id, origin: 'schedule' }]);
    const newId = store.get(id)!.sessionId;
    expect(newId).not.toBe(t.id);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toEqual([{ id: newId, paste: expect.any(String) }]);
  });

  it('a running tab whose CLI exited: restart', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    await startWithClient();
    await dueNow();
    expect(sm.reopened[0]).toMatchObject({ how: 'restart' });
  });

  it('a CLI that exited while its shell runs something: restarted at a 10-minute check, 2 minutes after it ended', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    sm.users.set(t.id, ['npm.exe']);
    await startWithClient();
    await dueNow();
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('탭의 셸에서 다른 프로그램이 실행 중(npm.exe) · 22:13에 다시 확인');
    // The program ends a minute before the check.
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    sm.users.set(t.id, []);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('탭의 셸에서 실행하던 프로그램이 끝난 지 2분이 안 됨');
    // Past the check, but it ended under 2 minutes ago: wait for that, not another 10.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sm.reopened).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000 + TICK_MS);
    expect(sm.reopened[0]).toMatchObject({ how: 'restart' });
  });

  it('a shell program that ended well before the check: restarted at the check', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    sm.users.set(t.id, ['npm.exe']);
    await startWithClient();
    await dueNow();
    await vi.advanceTimersByTimeAsync(60_000);
    sm.users.set(t.id, []);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('지금은 쉬는 중 · 22:13에 다시 확인');
    await vi.advanceTimersByTimeAsync(6 * 60_000 + TICK_MS);
    expect(sm.reopened[0]).toMatchObject({ how: 'restart' });
  });

  it('a tab this run reopened is not held for 10 minutes by work in it', async () => {
    const t = sm.addRow({ tool: 'codex', command: 'codex' });
    const id = addDaily(t.id);
    t.status = 'orphaned';
    await startWithClient();
    await dueNow();
    const newId = store.get(id)!.sessionId;
    sm.work.set(newId, 'working'); // long enough to count as work
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(svc.list()[0]?.running?.waitingReason).toBe('작업 중');
    sm.work.set(newId, 'done');
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toEqual([{ id: newId, paste: expect.any(String) }]);
  });

  it('a program seen only while the CLI was being prepared still sets the 10-minute check', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    await startWithClient();
    await dueNow();
    sm.users.set(t.id, ['npm.exe']);
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toMatch(/^탭의 셸에서 다른 프로그램이 실행 중\(npm\.exe\) · 22:13에 다시 확인$/);
    sm.users.set(t.id, []); // ends before the next tick
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('지금은 쉬는 중 · 22:13에 다시 확인');
  });

  it('keys typed while a short command runs do not hide it: restart waits 2 minutes after it ends', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    sm.keyed.set(t.id, Date.now()); // the command was typed and entered
    sm.users.set(t.id, ['npm.exe']);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(svc.list()[0]?.running?.waitingReason).toMatch(/실행 중\(npm\.exe\) · 22:13에 다시 확인$/);
    await vi.advanceTimersByTimeAsync(110_000);
    sm.users.set(t.id, []); // ends just before the keys' 2 minutes are up
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(sm.reopened).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(sm.reopened[0]).toMatchObject({ how: 'restart' });
  });

  it('decides again once the CLI is prepared: keys typed into the shell meanwhile stop the restart', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.cli.set(t.id, 'gone');
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    await startWithClient();
    await dueNow();
    sm.keyed.set(t.id, Date.now());
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('최근에 입력한 내용이 있음');
  });

  it.each([
    ['removed', (id: string) => svc.remove(id), '예약을 지웠습니다'],
    ['turned off', (id: string) => svc.setEnabled(id, false), '예약을 껐습니다'],
  ] as const)('%s while its tab is being reopened: stops there', async (_what, act, reason) => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    t.status = 'orphaned';
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    await startWithClient();
    await dueNow();
    expect(act(id).ok).toBe(true);
    open();
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(sm.reopened).toHaveLength(0);
    expect(sm.delivered).toHaveLength(0);
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'skipped', reason });
  });

  it('a tab closed for good: recreate', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    t.status = 'exited';
    await startWithClient();
    await dueNow();
    expect(sm.reopened[0]).toMatchObject({ how: 'recreate' });
  });

  it('no record of the conversation: fails instead of a new one', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    t.status = 'orphaned';
    records.claude = 'absent';
    await startWithClient();
    await dueNow();
    expect(sm.reopened).toHaveLength(0);
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'failed', reason: '이전 대화 기록이 없어 다시 열지 않았습니다' });
    expect(notices().at(-1)).toMatchObject({ kind: 'failed' });
  });

  it('a CLI update in progress: waits, then reopens', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    t.status = 'orphaned';
    blocked = 'CLI 업데이트 중';
    await startWithClient();
    await dueNow();
    expect(sm.reopened).toHaveLength(0);
    expect(svc.list()[0]?.running?.waitingReason).toBe('CLI 업데이트 중');
    blocked = null;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.reopened).toHaveLength(1);
  });

  it('a reopen that throws or returns nothing fails the run', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    t.status = 'orphaned';
    sm.failReopen = true;
    await startWithClient();
    await dueNow();
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'failed' });
    expect(store.listRuns(1)[0]?.reason).toContain('다시 열지 못했습니다');
  });

  it('a reopened CLI that never gets ready fails after 2 minutes', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    t.status = 'orphaned';
    await startWithClient();
    await dueNow();
    const newId = sm.reopened.length ? [...sm.rows.keys()].at(-1)! : '';
    sm.notReady.add(newId);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + TICK_MS * 2);
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'failed', reason: '다시 연 CLI가 2분 안에 준비되지 않았습니다' });
  });

  it('follows a tab the user reopened (new row id)', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    t.status = 'orphaned';
    await startWithClient();
    const newId = sm.acceptRestore(t.id, {}, 'client')!;
    expect(store.get(id)?.sessionId).toBe(newId);
    expect(events.some((e) => e.t === 'changed')).toBe(true);
  });
});

describe('one run per tab', () => {
  it('a second schedule on the same tab waits until the first one’s work ends', async () => {
    const t = sm.addRow();
    addDaily(t.id, '22:03', 'A');
    addDaily(t.id, '22:03', 'B');
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    expect(svc.list().find((s) => s.name === 'B')?.running?.waitingReason).toBe('같은 탭의 다른 예약 차례');
    sm.setWork(t.id, 'working');
    sm.setWork(t.id, 'done');
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1); // still watching for a late question
    await vi.advanceTimersByTimeAsync(WATCH_AFTER_DONE_MS + TICK_MS);
    expect(sm.delivered).toHaveLength(2);
  });

  it('a prompt that never starts work frees the tab after the start check', async () => {
    const t = sm.addRow();
    addDaily(t.id, '22:03', 'A');
    addDaily(t.id, '22:03', 'B');
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.advanceTimersByTimeAsync(START_CHECK_MS + TICK_MS);
    expect(sm.delivered).toHaveLength(2);
    const a = store.listRuns(5).find((r) => r.scheduleName === 'A');
    expect(a).toMatchObject({ outcome: 'delivered' });
    expect(a?.reason).toContain('작업이 시작되지 않았습니다');
    expect(svc.list().find((s) => s.name === 'A')?.watching).toBe(false);
    expect(svc.list().find((s) => s.name === 'B')?.watching).toBe(true);
  });

  it('a run too short to be work stops being followed, with no end in the log', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    sm.setWork(t.id, 'working');
    sm.setWork(t.id, 'idle');
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'delivered', workState: null });
    expect(svc.list()[0]?.watching).toBe(false);
  });
});

describe('delivery failures', () => {
  it.each([
    ['interrupted', 'Enter를 보내지 않았습니다'],
    ['no-pty', '탭이 닫혔습니다'],
    ['cli-gone', 'CLI가 종료되었습니다'],
    ['slow-echo', '30초'],
    ['busy', '작업을 시작했거나 질문을 띄워'],
  ] as const)('%s', async (result, text) => {
    const t = sm.addRow();
    addDaily(t.id);
    sm.deliverResult = result;
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'failed' });
    expect(store.listRuns(1)[0]?.reason).toContain(text);
  });

  it('removed while its prompt is being typed: no Enter (skipped, not failed)', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    sm.duringDelivery = () => { svc.remove(id); };
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    expect(store.listRuns(1)[0]).toMatchObject({ outcome: 'skipped' });
    expect(store.listRuns(1)[0]?.reason).toContain('예약을 지웠습니다');
    expect(notices().filter((n) => n.t === 'notice' && n.kind !== 'added')).toHaveLength(0);
  });

  it('a delivery that throws ends its run and frees the tab for the next one', async () => {
    const t = sm.addRow();
    addDaily(t.id, '22:03', 'A');
    addDaily(t.id, '22:03', 'B');
    sm.deliverThrows = true;
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(store.listRuns(5).find((r) => r.scheduleName === 'A')).toMatchObject({ outcome: 'failed' });
    sm.deliverThrows = false;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(store.listRuns(5).find((r) => r.scheduleName === 'B')).toMatchObject({ outcome: 'delivered' });
  });
});

describe('start-up', () => {
  it('runs left waiting become failed; the first check waits for a client', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    store.insertRun({ scheduleId: id, scheduleName: '야간 시험', targetLabel: null, slotAt: 1, manual: false, startedAt: 1,
      deliveredAt: null, sessionId: t.id, outcome: 'waiting', reason: null, workState: null, workEndAt: null });
    vi.setSystemTime(at('2026-12-07T22:03'));
    svc.start();
    expect(store.listRuns(5)[0]).toMatchObject({ outcome: 'failed', reason: '앱이 종료되어 중단됨' });
    await vi.advanceTimersByTimeAsync(FIRST_TICK_NO_CLIENT_MS - 1000);
    expect(sm.delivered).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sm.delivered).toHaveLength(1);
  });

  it('notices made with no client are kept (20 at most) and handed to the next one', () => {
    const t = sm.addRow();
    for (let i = 0; i < 22; i++) addDaily(t.id, '22:03', `n${i}`);
    const q = svc.clientConnected();
    expect(q).toHaveLength(20);
    expect(q[0]).toMatchObject({ kind: 'added', name: 'n2' });
    expect(svc.clientConnected()).toHaveLength(0);
  });
});

describe('management scope', () => {
  it('a tab can only touch its own schedules; the panel can touch all', () => {
    const a = sm.addRow();
    const b = sm.addRow();
    const sa = addDaily(a.id);
    const sb = addDaily(b.id);
    expect(svc.list(a.id).map((s) => s.id)).toEqual([sa]);
    expect(svc.remove(sb, a.id)).toMatchObject({ ok: false, error: 'not-found' });
    expect(svc.setEnabled(sb, false, a.id)).toMatchObject({ ok: false, error: 'not-found' });
    expect(svc.runNow(sb, a.id)).toMatchObject({ ok: false, error: 'not-found' });
    expect(svc.setEnabled(sb, false).ok).toBe(true);
    expect(svc.remove(sb).ok).toBe(true);
    expect(svc.list().map((s) => s.id)).toEqual([sa]);
  });

  it('turning a schedule back on skips the slots passed while off', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    svc.setEnabled(id, false);
    vi.setSystemTime(at('2026-12-07T22:05'));
    svc.setEnabled(id, true);
    await startWithClient();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(0);
    expect(store.listRuns(5)).toHaveLength(0);
  });

  it('run now while a run is under way: busy', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    sm.work.set(t.id, 'working');
    expect(svc.runNow(id).ok).toBe(true);
    expect(svc.runNow(id)).toMatchObject({ ok: false, error: 'busy' });
  });
});

describe('prompts from outside (the remote web)', () => {
  const idle = () => sm.addRow();

  it('no row, a shell tab, a tab a schedule holds', async () => {
    expect(svc.outsideBlock('nope', null)).toBe('탭을 찾을 수 없습니다');
    const shell = sm.addRow({ tool: 'shell' });
    expect(svc.outsideBlock(shell.id, null)).toBe('지시는 Claude·Codex 탭만 됩니다');
    const t = idle();
    expect(svc.outsideBlock(t.id, null)).toBeNull();
    expect(svc.holdOf(t.id)).toBeNull();
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    // a scheduled delivery in flight holds the tab
    let seen: [string | null, string | null] | null = null;
    sm.duringDelivery = () => { seen = [svc.outsideBlock(t.id, null), svc.holdOf(t.id)]; };
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(seen).toEqual(['예약이 이 탭에 프롬프트를 넣는 중입니다', 'using']);
    // delivered: the run still keeps the tab while it follows the work
    expect(svc.holdOf(t.id)).toBe('watching');
    expect(svc.outsideBlock(t.id, null)).toBe('예약으로 넣은 작업이 끝나기를 기다리는 중입니다');
  });

  it('not running or CLI gone', () => {
    const closed = sm.addRow({ status: 'orphaned' });
    expect(svc.outsideBlock(closed.id, null)).toBe('대기 중이거나 닫힌 탭은 원격에서 지시할 수 없습니다');
    const gone = idle();
    sm.cli.set(gone.id, 'gone');
    expect(svc.outsideBlock(gone.id, null)).toBe('대기 중이거나 닫힌 탭은 원격에서 지시할 수 없습니다');
  });

  it('working, waiting for input, keys, draft, not ready', () => {
    const t = idle();
    sm.work.set(t.id, 'working');
    expect(svc.outsideBlock(t.id, null)).toBe('작업 중입니다. 끝난 뒤 보낼 수 있습니다');
    sm.workSince.set(t.id, Date.now() - 24 * 3600_000); // busy variant
    expect(svc.outsideBlock(t.id, null)).toBe('작업 중입니다. 끝난 뒤 보낼 수 있습니다');
    sm.work.set(t.id, 'input');
    expect(svc.outsideBlock(t.id, null)).toBe('승인·질문을 기다리는 중입니다. 번호를 입력해 보내세요');
    sm.work.delete(t.id);
    sm.keyed.set(t.id, Date.now() - 1000);
    expect(svc.outsideBlock(t.id, null)).toBe('최근에 입력한 내용이 있음');
    sm.keyed.delete(t.id);
    sm.draft.add(t.id);
    expect(svc.outsideBlock(t.id, null)).toBe('입력창에 쓰다 만 글이 있는 것 같음');
    sm.draft.delete(t.id);
    sm.notReady.add(t.id);
    expect(svc.outsideBlock(t.id, null)).toBe('CLI 준비 중');
  });

  it('keys at or before ownKeysAt are its own; later keys still block', () => {
    const t = idle();
    const k = Date.now() - 1000;
    sm.keyed.set(t.id, k);
    sm.draft.add(t.id);
    expect(svc.outsideBlock(t.id, k)).toBeNull();
    expect(svc.outsideBlock(t.id, k + 500)).toBeNull();
    expect(svc.outsideBlock(t.id, k - 1)).toBe('최근에 입력한 내용이 있음');
    expect(svc.outsideBlock(t.id, null)).toBe('최근에 입력한 내용이 있음');
  });

  it('delivers like a schedule and releases the tab', async () => {
    const t = idle();
    const r = await svc.deliverOutside(t.id, '  안녕\r\n', null);
    expect(r).toEqual({ ok: true });
    expect(sm.delivered).toHaveLength(1);
    expect(sm.delivered[0]).toEqual({ id: t.id, paste: pasteBytes('claude', '  안녕\r\n', true) });
    expect(svc.holdOf(t.id)).toBeNull();
    const c = sm.addRow({ tool: 'codex' });
    await svc.deliverOutside(c.id, 'x', null);
    expect(sm.delivered[1]?.paste).toBe(pasteBytes('codex', 'x', true));
  });

  it('empty and too long text; blocked tab', async () => {
    const t = idle();
    expect(await svc.deliverOutside(t.id, ' \n ', null)).toEqual({ ok: false, reason: '보낼 글이 없습니다' });
    expect(await svc.deliverOutside(t.id, 'a'.repeat(8001), null)).toEqual({ ok: false, reason: '글이 너무 깁니다(8000자까지)' });
    expect((await svc.deliverOutside(t.id, 'a'.repeat(8000), null)).ok).toBe(true);
    sm.work.set(t.id, 'working');
    expect(await svc.deliverOutside(t.id, 'hi', null)).toEqual({ ok: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    expect(sm.delivered).toHaveLength(1);
  });

  it('a schedule run for the same tab waits while it is in flight, and goes after', async () => {
    const t = idle();
    const id = addDaily(t.id);
    let waiting: string | null | undefined;
    sm.duringDelivery = () => {
      svc.runNow(id);
      svc.tick();
      waiting = svc.list().find((s) => s.id === id)?.running?.waitingReason;
      expect(svc.holdOf(t.id)).toBe('using');
    };
    expect(await svc.deliverOutside(t.id, 'hi', null)).toEqual({ ok: true });
    expect(waiting).toBe('같은 탭의 다른 예약 차례');
    expect(svc.holdOf(t.id)).toBeNull();
    sm.duringDelivery = null;
    svc.tick();
    expect(sm.delivered).toHaveLength(2);
  });

  it.each([
    ['interrupted', '넣는 사이 입력이 있어 Enter를 보내지 않았습니다'],
    ['no-pty', '넣는 사이 탭이 닫혔습니다'],
    ['cli-gone', '넣는 사이 CLI가 종료되었습니다'],
    ['slow-echo', '붙여넣기가 30초 안에 끝나지 않아 Enter를 보내지 않았습니다'],
    ['busy', '넣는 사이 CLI가 작업을 시작했거나 질문을 띄워 Enter를 보내지 않았습니다'],
  ] as const)('failure %s gives its message and releases the tab', async (result, text) => {
    const t = idle();
    sm.deliverResult = result;
    const r = await svc.deliverOutside(t.id, 'hi', null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(text);
    expect(svc.holdOf(t.id)).toBeNull();
  });

  it('releases the tab when delivery throws', async () => {
    const t = idle();
    sm.deliverThrows = true;
    await expect(svc.deliverOutside(t.id, 'hi', null)).rejects.toThrow('write failed');
    expect(svc.holdOf(t.id)).toBeNull();
  });
});

describe('runs cut off by the last app exit', () => {
  it('are told to the first client, and a one-time schedule says it was turned off', async () => {
    const t = sm.addRow();
    sm.setWork(t.id, 'working');
    addDaily(t.id);
    const once = svc.add({ name: '한 번만', prompt: 'x', at: '2026-12-07 22:03' }, t.id);
    if (!once.ok) throw new Error(once.message);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(store.listRuns(5).map((r) => r.outcome)).toEqual(['waiting', 'waiting']);
    svc.stop();

    svc = make();
    svc.start();
    const told = svc.clientConnected();
    expect(told).toHaveLength(2);
    expect(told.every((n) => n.kind === 'failed')).toBe(true);
    expect(told.find((n) => n.name === '야간 시험')).toMatchObject({ label: '야간', reason: '앱이 종료되어 중단됨' });
    expect(told.find((n) => n.name === '한 번만')?.reason).toMatch(/앱이 종료되어 중단됨.*꺼/);
    expect(store.get(once.schedule.id)?.enabled).toBe(false);
  });
});

describe('the PC clock went ahead and came back', () => {
  /** The 22:03 slot of 2027-12-07 runs while the clock is a year ahead. */
  async function ranAYearAhead(): Promise<void> {
    const t = sm.addRow();
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2027-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.advanceTimersByTimeAsync(START_CHECK_MS + WATCH_AFTER_DONE_MS);
    expect(sm.delivered).toHaveLength(1);
  }

  it('the schedule runs again at its next time, with nothing noted as missed', async () => {
    await ranAYearAhead();
    vi.setSystemTime(at('2026-12-08T09:00'));
    await vi.advanceTimersByTimeAsync(CLOCK_BACK_HOLD_MS + 2 * TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    vi.setSystemTime(at('2026-12-08T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(2);
    expect(store.listRuns(10).some((r) => r.outcome === 'missed')).toBe(false);
  });

  it('a clock put back a little after a run does not run that slot twice', async () => {
    const t = sm.addRow();
    addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    vi.setSystemTime(at('2026-12-07T21:40'));
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(sm.delivered).toHaveLength(1);
  });

  it('a clock that is wrong only for a moment (behind, then right again) changes nothing', async () => {
    const t = sm.addRow();
    const id = addDaily(t.id);
    await startWithClient();
    vi.setSystemTime(at('2026-12-07T22:03'));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    const mark = store.get(id)?.lastSlotAt;
    vi.setSystemTime(at('2020-01-01T00:00'));
    await vi.advanceTimersByTimeAsync(60_000);
    vi.setSystemTime(at('2026-12-07T22:06'));
    await vi.advanceTimersByTimeAsync(CLOCK_BACK_HOLD_MS + 2 * TICK_MS);
    expect(sm.delivered).toHaveLength(1);
    expect(store.get(id)?.lastSlotAt).toBe(mark);
    expect(store.listRuns(10).some((r) => r.outcome === 'missed')).toBe(false);
  });
});
