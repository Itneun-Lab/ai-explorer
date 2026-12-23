import type { FastifyInstance } from 'fastify';
import type { MetadataStore } from '../../store/MetadataStore.js';
import type { HistoryRow, Tool } from '../../types/session.js';

export function registerHistoryRoutes(f: FastifyInstance, deps: { store: MetadataStore }): void {
  f.get<{ Querystring: { tool?: string } }>('/api/history', async (req) => {
    const tool = req.query.tool;
    if (tool) return { history: deps.store.listHistory(tool as Tool) };
    return { history: deps.store.listAllHistory() };
  });

  f.post<{ Body: HistoryRow }>('/api/history', async (req) => {
    deps.store.addHistory(req.body);
    return { ok: true };
  });

  f.delete<{ Body: { tool: Tool; path: string } }>('/api/history', async (req) => {
    deps.store.removeHistory(req.body.tool, req.body.path);
    return { ok: true };
  });
}
