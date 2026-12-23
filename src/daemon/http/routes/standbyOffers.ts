import type { FastifyInstance } from 'fastify';
import type { IdleSuspendMonitor } from '../../session/IdleSuspendMonitor.js';

/** What the routes need of IdleSuspendMonitor (대기 전환 방식 확인 후). */
export type StandbyOffersApi = Pick<IdleSuspendMonitor, 'offers' | 'onOffers' | 'accept' | 'dismiss'>;

export interface StandbyOfferRoutesDeps {
  offers: StandbyOffersApi;
}

const ID_PARAMS = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', minLength: 1, maxLength: 200 } },
} as const;

type OfferRequest = { Params: { id: string }; Body: unknown };

/** The offer the card showed (body `{ since }`), so a late click acts on
 *  that offer only. Optional: no body = whatever offer the tab has. Checked
 *  here rather than by a body schema, which would refuse an empty body.
 *  Returns false for a body that is there but wrong. */
function sinceOf(body: unknown): number | undefined | false {
  if (body === undefined || body === null || body === '') return undefined;
  if (typeof body !== 'object') return false;
  const since = (body as { since?: unknown }).since;
  if (since === undefined) return undefined;
  return typeof since === 'number' && Number.isFinite(since) ? since : false;
}

/**
 * The 대기 전환 제안 card (확인 후): 대기 적용 checks the tab once more and
 * puts it to rest, or says why not; × / 돌아가기 dismisses the offer until
 * the tab works and finishes again. The offers themselves reach the window
 * over the stream ('standby-offers').
 */
export function registerStandbyOfferRoutes(f: FastifyInstance, deps: StandbyOfferRoutesDeps): void {
  f.get('/api/standby-offers', async () => ({ items: deps.offers.offers() }));

  f.post<OfferRequest>(
    '/api/standby-offers/:id/accept',
    { schema: { params: ID_PARAMS } },
    async (req, reply) => {
      const since = sinceOf(req.body);
      if (since === false) return reply.code(400).send({ error: 'bad since' });
      return deps.offers.accept(req.params.id, since);
    },
  );

  f.post<OfferRequest>(
    '/api/standby-offers/:id/dismiss',
    { schema: { params: ID_PARAMS } },
    async (req, reply) => {
      const since = sinceOf(req.body);
      if (since === false) return reply.code(400).send({ error: 'bad since' });
      deps.offers.dismiss(req.params.id, since);
      return { ok: true };
    },
  );
}
