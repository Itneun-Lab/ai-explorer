import { describe, expect, it, vi } from 'vitest';
import { ScheduleStore } from './scheduleStore.svelte';
import type { ScheduleView } from '../api/types';

const view = (id: string, sessionId: string, enabled = true): ScheduleView => ({
  id, name: id, kind: 'daily', timeHm: '22:03', days: null, onceAt: null, prompt: 'p', enabled,
  createdAt: '2026-12-07T00:00:00Z', nextAt: '2026-12-07T13:03:00Z',
  target: { sessionId, label: null, state: 'running' }, running: null, watching: false, lastRun: null,
});

function api(list: ScheduleView[]) {
  return {
    getSchedules: vi.fn(async () => list.map((s) => ({ ...s }))),
    getScheduleRuns: vi.fn(async () => []),
    setScheduleEnabled: vi.fn(async (id: string, on: boolean) => ({ ...list.find((s) => s.id === id)!, enabled: on })),
    runScheduleNow: vi.fn(async () => {}),
    deleteSchedule: vi.fn(async () => {}),
  };
}

describe('ScheduleStore', () => {
  it('loads; activeFor gives a tab’s schedules that are on', async () => {
    const store = new ScheduleStore(api([view('a', 't1'), view('b', 't1', false), view('c', 't2')]));
    await store.load();
    expect(store.activeFor('t1').map((s) => s.id)).toEqual(['a']);
    expect(store.activeFor('t3')).toEqual([]);
    expect(store.anyEnabled).toBe(true);
  });

  it('a change reloads the run log only while the panel is open', async () => {
    const a = api([]);
    const store = new ScheduleStore(a);
    store.changed();
    await Promise.resolve();
    expect(a.getSchedules).toHaveBeenCalledTimes(1);
    expect(a.getScheduleRuns).not.toHaveBeenCalled();
    store.panelOpen = true;
    store.changed();
    await Promise.resolve();
    expect(a.getScheduleRuns).toHaveBeenCalledTimes(1);
  });

  it('an older answer that comes last is dropped; a failure is kept until the next good load', async () => {
    const a = api([]);
    let releaseOld!: (v: ScheduleView[]) => void;
    a.getSchedules.mockImplementationOnce(() => new Promise((r) => { releaseOld = r; }));
    const store = new ScheduleStore(a);
    const old = store.load();
    a.getSchedules.mockResolvedValueOnce([view('new', 't1')]);
    await store.load();
    releaseOld([view('old', 't1')]);
    await old;
    expect(store.schedules.map((s) => s.id)).toEqual(['new']);
    a.getSchedules.mockRejectedValueOnce(new Error('daemon down'));
    await store.load();
    expect(store.error).toBe('daemon down');
    expect(store.schedules.map((s) => s.id)).toEqual(['new']);
    await store.load();
    expect(store.error).toBeNull();
  });

  it('turning one off shows at once; removing drops it', async () => {
    const store = new ScheduleStore(api([view('a', 't1'), view('b', 't1')]));
    await store.load();
    await store.setEnabled('a', false);
    expect(store.schedules.find((s) => s.id === 'a')?.enabled).toBe(false);
    await store.remove('b');
    expect(store.schedules.map((s) => s.id)).toEqual(['a']);
  });
});
