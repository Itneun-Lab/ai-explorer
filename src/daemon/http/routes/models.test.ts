import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { ModelService } from '../../models/modelService.js';
import type { ListTool } from '../../models/modelLists.js';
import { registerModelRoutes } from './models.js';

function app() {
  const runs: ListTool[] = [];
  const service = new ModelService({
    now: () => 0,
    installed: async () => true,
    run: async (t) => { runs.push(t); return { code: 0, stdout: 'x/y\n', timedOut: false }; },
    codexList: async () => null,
    blocked: () => false,
  });
  const asked: Array<[string, boolean]> = [];
  const get = service.get.bind(service);
  service.get = (tool, opts = {}) => { asked.push([tool, !!opts.refresh]); return get(tool, opts); };
  const f = Fastify();
  registerModelRoutes(f, { service });
  return { f, asked, runs };
}

describe('GET /api/models/:tool', () => {
  it('answers one CLI\'s list, refresh=1 passed on', async () => {
    const { f, asked, runs } = app();
    const a = await f.inject({ method: 'GET', url: '/api/models/opencode' });
    expect(a.statusCode).toBe(200);
    expect(a.json()).toEqual({ tool: 'opencode', models: [{ id: 'x/y', label: 'x/y' }], efforts: [] });
    await f.inject({ method: 'GET', url: '/api/models/opencode?refresh=1' });
    await f.inject({ method: 'GET', url: '/api/models/opencode?refresh=true' });
    expect(asked).toEqual([['opencode', false], ['opencode', true], ['opencode', false]]);
    expect(runs).toEqual(['opencode', 'opencode']);
  });

  it('claude\'s fixed list', async () => {
    const { f } = app();
    const r = await f.inject({ method: 'GET', url: '/api/models/claude' });
    expect(r.json()).toMatchObject({ tool: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    const ids = r.json().models.map((m: { id: string }) => m.id);
    expect(ids.slice(0, 4)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(ids).toContain('claude-opus-5-5');
  });

  it('a list that can\'t be had is still 200, empty, with the reason in Korean', async () => {
    const { f } = app();
    const r = await f.inject({ method: 'GET', url: '/api/models/codex' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ tool: 'codex', models: [], error: 'codex 모델 목록 파일을 읽을 수 없습니다' });
  });

  it('400 for a name that is no model CLI, and nothing is asked', async () => {
    const { f, asked } = app();
    for (const tool of ['shell', 'cursor', 'unknown', 'Claude']) {
      expect((await f.inject({ method: 'GET', url: `/api/models/${tool}` })).statusCode, tool).toBe(400);
    }
    expect(asked).toEqual([]);
  });
});
