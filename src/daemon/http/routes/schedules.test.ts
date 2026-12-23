import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerScheduleRoutes, type ScheduleRoutesDeps } from './schedules.js';
import type { ScheduleView } from '../../schedule/ScheduleService.js';
import type { RunRow } from '../../schedule/ScheduleStore.js';

const T = Date.UTC(2026, 11, 7, 13, 3);

const view = (over: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'sch1', name: '야간 시험', when: { kind: 'daily', timeHm: '22:03', days: (1 << 1) | (1 << 5) }, prompt: 'p',
  enabled: true, createdAt: T - 60_000, nextAt: T,
  target: { sessionId: 'tab-a', label: '야간', state: 'running' }, running: null, watching: false, lastRun: null, ...over,
});

const run = (over: Partial<RunRow> = {}): RunRow => ({
  id: 7, scheduleId: 'sch1', scheduleName: '야간 시험', targetLabel: '야간', slotAt: T, manual: false,
  startedAt: T, deliveredAt: T + 5_000, sessionId: 'tab-a', outcome: 'delivered', reason: null,
  workState: 'done', workEndAt: T + 60_000, ...over,
});

let f: FastifyInstance | null = null;
afterEach(async () => { await f?.close(); f = null; });

function setup(over: Partial<ScheduleRoutesDeps['schedules']> = {}) {
  const calls: unknown[][] = [];
  const schedules: ScheduleRoutesDeps['schedules'] = {
    list: (s) => { calls.push(['list', s]); return [view({ lastRun: run() })]; },
    runs: (l, s) => { calls.push(['runs', l, s]); return [run()]; },
    setEnabled: (id, on, s) => { calls.push(['setEnabled', id, on, s]); return { ok: true, schedule: view({ enabled: on }) }; },
    runNow: (id, s) => { calls.push(['runNow', id, s]); return { ok: true }; },
    remove: (id, s) => { calls.push(['remove', id, s]); return { ok: true }; },
    ...over,
  };
  f = Fastify();
  registerScheduleRoutes(f, { schedules });
  return { f, calls };
}

describe('schedule routes', () => {
  it('GET /api/schedules: every schedule, times as ISO, days as 0..6', async () => {
    const { f, calls } = setup();
    const res = await f.inject({ method: 'GET', url: '/api/schedules' });
    expect(res.statusCode).toBe(200);
    const s = res.json().schedules[0];
    expect(s).toMatchObject({
      id: 'sch1', kind: 'daily', timeHm: '22:03', days: [1, 5], onceAt: null,
      nextAt: new Date(T).toISOString(), createdAt: new Date(T - 60_000).toISOString(),
      target: { sessionId: 'tab-a', state: 'running' }, running: null, watching: false,
    });
    expect(s.lastRun).toMatchObject({ id: 7, outcome: 'delivered', workState: 'done', workEndAt: new Date(T + 60_000).toISOString() });
    expect(calls).toEqual([['list', undefined]]);
  });

  it('a one-time schedule carries onceAt; every-day carries days null', async () => {
    const { f } = setup({
      list: () => [view({ when: { kind: 'once', onceAt: T } }), view({ id: 'sch2', when: { kind: 'daily', timeHm: '09:00', days: null } })],
    });
    const [once, daily] = (await f.inject({ method: 'GET', url: '/api/schedules' })).json().schedules;
    expect(once).toMatchObject({ kind: 'once', timeHm: null, days: null, onceAt: new Date(T).toISOString() });
    expect(daily).toMatchObject({ kind: 'daily', timeHm: '09:00', days: null });
  });

  it('GET /api/schedules/runs: limit defaults to 100, bad limits are refused', async () => {
    const { f, calls } = setup();
    expect((await f.inject({ method: 'GET', url: '/api/schedules/runs' })).json().runs).toHaveLength(1);
    await f.inject({ method: 'GET', url: '/api/schedules/runs?limit=20' });
    expect(calls).toEqual([['runs', 100, undefined], ['runs', 20, undefined]]);
    expect((await f.inject({ method: 'GET', url: '/api/schedules/runs?limit=0' })).statusCode).toBe(400);
    expect((await f.inject({ method: 'GET', url: '/api/schedules/runs?limit=x' })).statusCode).toBe(400);
  });

  it('PATCH turns a schedule on or off; the body must be { enabled: boolean }', async () => {
    const { f, calls } = setup();
    const res = await f.inject({ method: 'PATCH', url: '/api/schedules/sch1', payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json().schedule).toMatchObject({ id: 'sch1', enabled: false });
    expect(calls).toEqual([['setEnabled', 'sch1', false, undefined]]);
    expect((await f.inject({ method: 'PATCH', url: '/api/schedules/sch1', payload: { enabled: 'no' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'PATCH', url: '/api/schedules/sch1', payload: {} })).statusCode).toBe(400);
  });

  it('POST run: ok, or 409 while a run of it is under way', async () => {
    const { f } = setup({ runNow: (id) => (id === 'sch1' ? { ok: true } : { ok: false, error: 'busy', message: '이 예약은 이미 실행 중입니다.' }) });
    expect((await f.inject({ method: 'POST', url: '/api/schedules/sch1/run' })).json()).toEqual({ ok: true });
    const busy = await f.inject({ method: 'POST', url: '/api/schedules/sch2/run' });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: '이 예약은 이미 실행 중입니다.', code: 'busy' });
  });

  it('DELETE: 204, or 404 when there is no such schedule', async () => {
    const { f } = setup({ remove: (id) => (id === 'sch1' ? { ok: true } : { ok: false, error: 'not-found', message: '그 예약이 없습니다.' }) });
    const res = await f.inject({ method: 'DELETE', url: '/api/schedules/sch1' });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await f.inject({ method: 'DELETE', url: '/api/schedules/nope' })).statusCode).toBe(404);
  });
});
