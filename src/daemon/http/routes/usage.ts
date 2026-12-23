import type { FastifyInstance } from 'fastify';
import { isUsageTool } from '../../usage/types.js';
import { usageService, type UsageService } from '../../usage/usageService.js';

export interface UsageRoutesDeps {
  /** Tests: a service with stand-in fetchers. */
  service?: UsageService;
}

/**
 * GET /api/usage/:tool — one CLI's account usage (사용량 패널). The panel
 * asks for each CLI on its own, so a slow one (agy starts its CLI) doesn't
 * hold the others back. `?refresh=1` skips the 5-minute cache (usageService).
 */
export function registerUsageRoutes(f: FastifyInstance, deps: UsageRoutesDeps = {}): void {
  const service = deps.service ?? usageService;
  f.get<{ Params: { tool: string }; Querystring: { refresh?: string } }>(
    '/api/usage/:tool',
    async (req, reply) => {
      const { tool } = req.params;
      if (!isUsageTool(tool)) return reply.code(404).send({ error: 'unknown-tool' });
      return service.get(tool, { refresh: req.query.refresh === '1' });
    },
  );
}
