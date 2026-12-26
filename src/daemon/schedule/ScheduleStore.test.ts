import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MetadataStore } from '../store/MetadataStore.js';
import { ScheduleStore, type NewRun, type ScheduleRow } from './ScheduleStore.js';

let dir: string;
let meta: MetadataStore;
let store: ScheduleStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-sched-'));
  meta = MetadataStore.open(join(dir, 'session.db'));
  store = new ScheduleStore(meta.handle);
});

afterEach(() => {
  meta.close();
  rmSync(dir, { recursive: true, force: true });
});

const sched = (over: Partial<ScheduleRow> = {}): ScheduleRow => ({
  id: 's1', name: '야간 시험', sessionId: 'tab-1', targetLabel: 'ai-explorer-web',
  when: { kind: 'daily', timeHm: '22:03', days: null }, prompt: '빌드하고 시험해줘',
  enabled: true, createdAt: 1_000, lastSlotAt: null, ...over,
});

const run = (over: Partial<NewRun> = {}): NewRun => ({
  scheduleId: 's1', scheduleName: '야간 시험', targetLabel: 'ai-explorer-web', slotAt: 5_000, manual: false,
  startedAt: 5_100, deliveredAt: null, sessionId: 'tab-1', outcome: 'waiting', reason: null,
  workState: null, workEndAt: null, ...over,
});

describe('ScheduleStore', () => {
  it('adds, gets, lists in creation order, counts and removes', () => {
    store.add(sched({ id: 'b', createdAt: 2_000 }));
    store.add(sched({ id: 'a', createdAt: 1_000, when: { kind: 'once', onceAt: 9_000 } }));
    expect(store.count()).toBe(2);
    expect(store.list().map((s) => s.id)).toEqual(['a', 'b']);
    expect(store.get('a')).toEqual(sched({ id: 'a', createdAt: 1_000, when: { kind: 'once', onceAt: 9_000 } }));
    expect(store.get('b')?.when).toEqual({ kind: 'daily', timeHm: '22:03', days: null });
    expect(store.get('zz')).toBeNull();
    expect(store.remove('a')).toBe(true);
    expect(store.remove('a')).toBe(false);
    expect(store.count()).toBe(1);
  });

  it('keeps weekday masks', () => {
    store.add(sched({ when: { kind: 'daily', timeHm: '09:00', days: 0b0101010 } }));
    expect(store.get('s1')?.when).toEqual({ kind: 'daily', timeHm: '09:00', days: 0b0101010 });
  });

  it('setEnabled turns off and on; turning on moves the handled slot forward only', () => {
    store.add(sched({ lastSlotAt: 3_000 }));
    expect(store.setEnabled('s1', false)).toBe(true);
    expect(store.get('s1')?.enabled).toBe(false);
    expect(store.setEnabled('s1', true, 2_000)).toBe(true);
    expect(store.get('s1')).toMatchObject({ enabled: true, lastSlotAt: 3_000 });
    store.setEnabled('s1', true, 7_000);
    expect(store.get('s1')?.lastSlotAt).toBe(7_000);
    store.setEnabled('s1', true, null);
    expect(store.get('s1')?.lastSlotAt).toBe(7_000);
    expect(store.setEnabled('nope', true)).toBe(false);
  });

  it('claimSlot records the run and the slot together, once', () => {
    store.add(sched());
    const id = store.claimSlot('s1', 5_000, run());
    expect(id).toBeTypeOf('number');
    expect(store.get('s1')?.lastSlotAt).toBe(5_000);
    expect(store.listRuns(10)).toHaveLength(1);
    // Same slot again (e.g. a second tick): nothing.
    expect(store.claimSlot('s1', 5_000, run())).toBeNull();
    expect(store.listRuns(10)).toHaveLength(1);
    // A schedule that is gone: nothing.
    expect(store.claimSlot('gone', 6_000, run({ scheduleId: 'gone' }))).toBeNull();
    expect(store.listRuns(10)).toHaveLength(1);
  });

  it('claimSlot leaves the slot alone when the run insert fails', () => {
    store.add(sched());
    const bad = run({ scheduleName: null as unknown as string }); // NOT NULL fails
    expect(() => store.claimSlot('s1', 5_000, bad)).toThrow();
    expect(store.get('s1')?.lastSlotAt).toBeNull();
    expect(store.listRuns(10)).toHaveLength(0);
  });

  it('retarget moves schedules from the old tab row to the new one', () => {
    store.add(sched({ id: 'a' }));
    store.add(sched({ id: 'b', sessionId: 'other' }));
    expect(store.retarget('tab-1', 'tab-2')).toBe(1);
    expect(store.get('a')?.sessionId).toBe('tab-2');
    expect(store.get('b')?.sessionId).toBe('other');
  });

  it('runs: insert, update, list newest first, filter by schedule', () => {
    const r1 = store.insertRun(run({ startedAt: 1 }));
    const r2 = store.insertRun(run({ startedAt: 3, scheduleId: 's2', manual: true }));
    store.updateRun(r1, { outcome: 'delivered', deliveredAt: 2, sessionId: 'tab-9', workState: 'done', workEndAt: 9 });
    const all = store.listRuns(10);
    expect(all.map((r) => r.id)).toEqual([r2, r1]);
    expect(all[1]).toMatchObject({ outcome: 'delivered', deliveredAt: 2, sessionId: 'tab-9', workState: 'done', workEndAt: 9, manual: false });
    expect(all[0]?.manual).toBe(true);
    expect(store.listRuns(10, ['s2']).map((r) => r.id)).toEqual([r2]);
    expect(store.listRuns(10, [])).toEqual([]);
    expect(store.listRuns(1)).toHaveLength(1);
  });

  it('pruneRuns keeps the newest and never a waiting run', () => {
    store.insertRun(run({ startedAt: 1, outcome: 'waiting' }));
    for (let i = 2; i <= 6; i++) store.insertRun(run({ startedAt: i, outcome: 'delivered' }));
    store.pruneRuns(2);
    const left = store.listRuns(10);
    expect(left.map((r) => r.startedAt)).toEqual([6, 5, 1]);
  });

  it('failWaiting ends waiting runs and turns off once schedules they belonged to', () => {
    store.add(sched({ id: 'd' }));
    store.add(sched({ id: 'o', name: '한 번', when: { kind: 'once', onceAt: 5_000 } }));
    store.add(sched({ id: 'm', name: '수동', when: { kind: 'once', onceAt: 8_000 } }));
    store.insertRun(run({ scheduleId: 'd' }));
    store.insertRun(run({ scheduleId: 'o', scheduleName: '한 번' }));
    store.insertRun(run({ scheduleId: 'm', scheduleName: '수동', manual: true }));
    store.insertRun(run({ scheduleId: 'd', outcome: 'delivered' }));
    const res = store.failWaiting('앱이 종료되어 중단됨');
    expect(res).toEqual([
      { name: '야간 시험', label: 'ai-explorer-web', turnedOff: false },
      { name: '한 번', label: 'ai-explorer-web', turnedOff: true },
      { name: '수동', label: 'ai-explorer-web', turnedOff: false },
    ]);
    expect(store.listRuns(10).filter((r) => r.outcome === 'waiting')).toHaveLength(0);
    expect(store.listRuns(10).filter((r) => r.outcome === 'failed').every((r) => r.reason === '앱이 종료되어 중단됨')).toBe(true);
    expect(store.get('o')?.enabled).toBe(false);
    expect(store.get('m')?.enabled).toBe(true);
    expect(store.get('d')?.enabled).toBe(true);
    expect(store.failWaiting('x')).toEqual([]);
  });
});

describe('schema on an older database', () => {
  it('creates the schedule tables when an existing DB is opened', () => {
    meta.close();
    const path = join(dir, 'old.db');
    const raw = new Database(path);
    raw.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, tool TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT NOT NULL,
      profile TEXT, pane_id TEXT, tab_label TEXT, cli_session_id TEXT, status TEXT NOT NULL, exit_code INTEGER,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, closed_at INTEGER)`);
    raw.close();
    meta = MetadataStore.open(path);
    const s = new ScheduleStore(meta.handle);
    s.add(sched());
    expect(s.count()).toBe(1);
  });
});

describe('MetadataStore.replacePaneActive', () => {
  it('points panes at the new row', () => {
    meta.upsertPane({ paneId: 'p1', tool: 'claude', activeSessionId: 'old' });
    meta.upsertPane({ paneId: 'p2', tool: 'claude', activeSessionId: 'x' });
    expect(meta.replacePaneActive('old', 'new')).toBe(1);
    expect(meta.getPane('p1')?.activeSessionId).toBe('new');
    expect(meta.getPane('p2')?.activeSessionId).toBe('x');
  });
});
