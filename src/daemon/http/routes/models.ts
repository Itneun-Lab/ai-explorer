import type { FastifyInstance } from 'fastify';
import { isModelTool } from '../../../shared/tabModel.js';
import { modelService, type ModelService } from '../../models/modelService.js';

export interface ModelRoutesDeps {
  /** Tests: a service with stand-in readers. */
  service?: ModelService;
}

/**
 * GET /api/models/:tool — the models (and efforts) one CLI offers, for the
 * 모델 고르기 창. A list that can't be had is still 200 with an empty list and
 * the reason in `error`: the window then takes a typed-in name. `?refresh=1`
 * skips the 10-minute keep (modelService).
 */
export function registerModelRoutes(f: FastifyInstance, deps: ModelRoutesDeps = {}): void {
  const service = deps.service ?? modelService;
  f.get<{ Params: { tool: string }; Querystring: { refresh?: string } }>(
    '/api/models/:tool',
    async (req, reply) => {
      const { tool } = req.params;
      if (!isModelTool(tool)) return reply.code(400).send({ error: '모델을 고를 수 없는 CLI입니다' });
      return service.get(tool, { refresh: req.query.refresh === '1' });
    },
  );
}
