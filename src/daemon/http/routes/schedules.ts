/**
 * Tab schedules for the top-bar panel (docs/superpowers/specs/2026-12-07-tab-schedule-design.md).
 * Schedules are added only from a tab (the tab-schedule skill, schedule/tabRequests.ts);
 * the panel lists them and their run log, turns them on and off, runs one now
 * and deletes them. Times go out as ISO strings.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { RunRow } from '../../schedule/ScheduleStore.js';
import type { ScheduleRunView, ScheduleView as ScheduleViewDto } from '../../../shared/api.js';
import type { Result, ScheduleService, ScheduleView, ServiceError } from '../../schedule/ScheduleService.js';

export interface ScheduleRoutesDeps {
  schedules: Pick<ScheduleService, 'list' | 'runs' | 'setEnabled' | 'runNow' | 'remove'>;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();
const iso = (ms: number | null): string | null => (ms === null ? null : isoOf(ms));

export function scheduleOut(s: ScheduleView): ScheduleViewDto {
  const mask = s.when.kind === 'daily' ? s.when.days : null;
  return {
    id: s.id,
    name: s.name,
    kind: s.when.kind,
    timeHm: s.when.kind === 'daily' ? s.when.timeHm : null,
    /** Days of the week, 0 = Sunday; null = every day. */
    days: mask === null ? null : [0, 1, 2, 3, 4, 5, 6].filter((d) => (mask & (1 << d)) !== 0),
    onceAt: s.when.kind === 'once' ? iso(s.when.onceAt) : null,
    prompt: s.prompt,
    enabled: s.enabled,
    createdAt: isoOf(s.createdAt),
    nextAt: iso(s.nextAt),
    target: s.target,
    running: s.running,
    watching: s.watching,
    lastRun: s.lastRun ? runOut(s.lastRun) : null,
  };
}

export function runOut(r: RunRow): ScheduleRunView {
  return {
    id: r.id,
    scheduleId: r.scheduleId,
    scheduleName: r.scheduleName,
    targetLabel: r.targetLabel,
    slotAt: isoOf(r.slotAt),
    manual: r.manual,
    startedAt: isoOf(r.startedAt),
    deliveredAt: iso(r.deliveredAt),
    sessionId: r.sessionId,
    outcome: r.outcome,
    reason: r.reason,
    workState: r.workState,
    workEndAt: iso(r.workEndAt),
  };
}

const STATUS: Record<ServiceError, number> = {
  'bad-request': 400,
  limit: 400,
  'unsupported-tab': 400,
  'not-found': 404,
  busy: 409,
};

/** `error` is the sentence the panel shows as is (the client's HttpError
 *  reads it); `code` is for code. */
function failed(reply: FastifyReply, r: Extract<Result<object>, { ok: false }>): FastifyReply {
  return reply.code(STATUS[r.error] ?? 400).send({ error: r.message, code: r.error });
}

export function registerScheduleRoutes(f: FastifyInstance, deps: ScheduleRoutesDeps): void {
  const svc = deps.schedules;

  f.get('/api/schedules', async () => ({ schedules: svc.list().map(scheduleOut) }));

  f.get<{ Querystring: { limit?: number } }>(
    '/api/schedules/runs',
    { schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 500 } } } } },
    async (req) => ({ runs: svc.runs(req.query.limit ?? 100).map(runOut) }),
  );

  f.patch<{ Params: { id: string }; Body: { enabled: boolean } }>(
    '/api/schedules/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['enabled'],
          additionalProperties: false,
          properties: { enabled: { type: 'boolean' } },
        },
      },
    },
    async (req, reply) => {
      const r = svc.setEnabled(req.params.id, req.body.enabled);
      return r.ok ? { schedule: scheduleOut(r.schedule) } : failed(reply, r);
    },
  );

  f.post<{ Params: { id: string } }>('/api/schedules/:id/run', async (req, reply) => {
    const r = svc.runNow(req.params.id);
    return r.ok ? { ok: true } : failed(reply, r);
  });

  f.delete<{ Params: { id: string } }>('/api/schedules/:id', async (req, reply) => {
    const r = svc.remove(req.params.id);
    return r.ok ? reply.code(204).send() : failed(reply, r);
  });
}
