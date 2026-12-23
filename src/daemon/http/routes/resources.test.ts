import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { SessionManager } from '../../session/SessionManager.js';
import type { ProcessUsage, UsageRead } from '../../session/processJob.js';
import { registerResourceRoutes, type ResourceRoutesDeps, type ResourceSnapshot } from './resources.js';

const MB = 1024 * 1024;
const proc = (pid: number, name: string, memory: number, gui = false): ProcessUsage =>
  ({ pid, name, memory: memory * MB, commit: memory * 2 * MB, gui });

function fakeSm(live: { sessionId: string; pids: number[]; tracked: boolean }[]): SessionManager {
  return {
    liveProcesses: () => live,
    get: (id: string) => ({ lastSeenAt: id === 's1' ? 1000 : 2000 }),
    lastBusyAt: (id: string) => (id === 's1' ? 900 : null),
  } as unknown as SessionManager;
}

async function snapshot(deps: ResourceRoutesDeps): Promise<ResourceSnapshot> {
  const f = Fastify();
  registerResourceRoutes(f, { systemMemory: () => ({ total: 32_000 * MB, available: 2_000 * MB }), ...deps });
  const res = await f.inject({ method: 'GET', url: '/api/resources' });
  expect(res.statusCode).toBe(200);
  return res.json() as ResourceSnapshot;
}

describe('GET /api/resources', () => {
  const table: Record<number, ProcessUsage> = {
    10: proc(10, 'cmd.exe', 2), 11: proc(11, 'claude.exe', 300), 12: proc(12, 'node.exe', 80),
    20: proc(20, 'cmd.exe', 3), 21: proc(21, 'chrome.exe', 150, true),
    90: proc(90, 'AI Explorer.exe', 200), 91: proc(91, 'AI Explorer.exe', 100),
  };
  let asked: number[] = [];
  const readUsage = (pids: readonly number[]): UsageRead => {
    asked = [...pids];
    return { exact: true, processes: pids.filter((p) => table[p]).map((p) => table[p]!) };
  };

  it('sums each tab over the processes it started, biggest first', async () => {
    const r = await snapshot({
      sm: fakeSm([
        { sessionId: 's1', pids: [10, 11, 12, 13], tracked: true }, // 13 already exited
        { sessionId: 's2', pids: [20, 21], tracked: true },
      ]),
      readUsage,
      appProcessIds: () => [90, 91],
    });
    expect(asked).toEqual([10, 11, 12, 13, 20, 21, 90, 91]); // one read for everything
    expect(r.supported).toBe(true);
    expect(r.exact).toBe(true);
    const [s1, s2] = r.sessions;
    expect(s1).toMatchObject({ sessionId: 's1', tracked: true, lastSeenAt: 1000, lastBusyAt: 900, memory: 382 * MB, commit: 764 * MB });
    expect(s1!.processes.map((p) => p.name)).toEqual(['claude.exe', 'node.exe', 'cmd.exe']);
    expect(s2!.memory).toBe(153 * MB);
    expect(s2!.processes[0]).toMatchObject({ name: 'chrome.exe', gui: true });
    expect(r.app).toEqual({ memory: 300 * MB, commit: 600 * MB, processCount: 2 });
    expect(r.system).toEqual({ total: 32_000 * MB, available: 2_000 * MB });
  });

  it('hides the app row when the host gives no ids or fails', async () => {
    const sm = fakeSm([{ sessionId: 's1', pids: [10], tracked: false }]);
    expect((await snapshot({ sm, readUsage })).app).toBeNull();
    const r = await snapshot({ sm, readUsage, appProcessIds: () => { throw new Error('no metrics'); } });
    expect(r.app).toBeNull();
    expect(r.sessions[0]).toMatchObject({ tracked: false, memory: 2 * MB });
  });

  it('reports unsupported instead of failing where processes cannot be read', async () => {
    const r = await snapshot({ sm: fakeSm([{ sessionId: 's1', pids: [10], tracked: true }]), readUsage: () => null });
    expect(r.supported).toBe(false);
    expect(r.exact).toBe(false);
    expect(r.sessions).toEqual([{ sessionId: 's1', tracked: true, lastSeenAt: 1000, lastBusyAt: 900, memory: 0, commit: 0, processes: [] }]);
  });
});
