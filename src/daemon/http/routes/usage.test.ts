import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { UsageService } from '../../usage/usageService.js';
import type { UsageReport, UsageTool } from '../../usage/types.js';
import { registerUsageRoutes } from './usage.js';

function app() {
  const asked: Array<[UsageTool, boolean]> = [];
  const service = new UsageService({
    fetchers: {
      claude: async () => ({ tool: 'claude', fetchedAt: 'x', ok: true, windows: [], notes: [] } as UsageReport),
      codex: async () => ({ tool: 'codex', fetchedAt: 'x', ok: true, windows: [], notes: [] } as UsageReport),
      agy: async () => ({ tool: 'agy', fetchedAt: 'x', ok: true, windows: [], notes: [] } as UsageReport),
    },
    now: () => 0,
    blocked: () => false,
  });
  const get = service.get.bind(service);
  service.get = (tool, opts = {}) => { asked.push([tool, !!opts.refresh]); return get(tool, opts); };
  const f = Fastify();
  registerUsageRoutes(f, { service });
  return { f, asked };
}

describe('GET /api/usage/:tool', () => {
  it('answers one CLI, refresh=1 passed on', async () => {
    const { f, asked } = app();
    const r = await f.inject({ method: 'GET', url: '/api/usage/codex' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ tool: 'codex', ok: true });
    await f.inject({ method: 'GET', url: '/api/usage/agy?refresh=1' });
    expect(asked).toEqual([['codex', false], ['agy', true]]);
  });

  it('404 for a CLI it does not read', async () => {
    const { f, asked } = app();
    expect((await f.inject({ method: 'GET', url: '/api/usage/opencode' })).statusCode).toBe(404);
    expect(asked).toEqual([]);
  });
});
