import type { SessionResources, ResourceSnapshot } from '../../../shared/api.js';
import type { FastifyInstance } from 'fastify';
import { freemem, totalmem } from 'node:os';
import type { SessionManager } from '../../session/SessionManager.js';
import { readProcessUsage, type ProcessUsage, type UsageRead } from '../../session/processJob.js';
export type { SessionResources, ResourceSnapshot } from '../../../shared/api.js';

export interface ResourceRoutesDeps {
  sm: SessionManager;
  /** Tests inject a fake; production reads the processes over FFI. */
  readUsage?: (pids: readonly number[]) => UsageRead | null;
  /** The app's own processes (the Electron host passes its process ids).
   *  Omitted in the standalone daemon. */
  appProcessIds?: () => number[];
  systemMemory?: () => { total: number; available: number };
}

const sum = (ps: ProcessUsage[], k: 'memory' | 'commit'): number => ps.reduce((n, p) => n + p[k], 0);

/** 실행 중인 세션 panel: memory per running tab, including every process the
 *  tab started (see processJob.ts), plus the app itself and the whole PC. */
export function registerResourceRoutes(f: FastifyInstance, deps: ResourceRoutesDeps): void {
  const read = deps.readUsage ?? readProcessUsage;
  const system = deps.systemMemory ?? (() => ({ total: totalmem(), available: freemem() }));

  f.get('/api/resources', async (): Promise<ResourceSnapshot> => {
    const live = deps.sm.liveProcesses();
    let appPids: number[] = [];
    try { appPids = deps.appProcessIds?.() ?? []; } catch { /* optional */ }

    // One read for everything, so every row uses the same measure.
    const usage = read([...live.flatMap((s) => s.pids), ...appPids]);
    const byPid = new Map((usage?.processes ?? []).map((p) => [p.pid, p]));
    const pick = (pids: number[]): ProcessUsage[] => pids
      .map((pid) => byPid.get(pid))
      .filter((p): p is ProcessUsage => p !== undefined)
      .sort((a, b) => b.memory - a.memory);

    const sessions = live.map((s): SessionResources => {
      const processes = pick(s.pids);
      return {
        sessionId: s.sessionId,
        tracked: s.tracked,
        lastSeenAt: deps.sm.get(s.sessionId)?.lastSeenAt ?? null,
        lastBusyAt: deps.sm.lastBusyAt(s.sessionId),
        memory: sum(processes, 'memory'),
        commit: sum(processes, 'commit'),
        processes,
      };
    });
    const appProcs = pick(appPids);
    return {
      supported: usage !== null,
      exact: usage?.exact ?? false,
      sessions,
      app: appProcs.length > 0
        ? { memory: sum(appProcs, 'memory'), commit: sum(appProcs, 'commit'), processCount: appProcs.length }
        : null,
      system: system(),
    };
  });
}
