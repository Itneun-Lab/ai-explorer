import { HttpClient } from '../api/httpClient';
import type { UsageReport, UsageTool } from '../api/types';
import { passingProblem } from '../usageFormat';

/** CLIs shown in the 사용량 panel, in this order. */
export const USAGE_TOOLS: readonly UsageTool[] = ['claude', 'codex', 'agy'];

/**
 * The 사용량 panel's readings. Asked only when the panel opens or 새로고침
 * is pressed; the daemon keeps each reading 5 minutes, so reopening is
 * cheap. Each CLI is asked on its own: agy starts its CLI and takes seconds,
 * and shouldn't hold claude's and codex's numbers back.
 */
export class UsageStore {
  /** The latest reading of each CLI. */
  reports = $state<Partial<Record<UsageTool, UsageReport>>>({});
  /** The last reading with numbers, kept through a problem that passes
   *  (429, a network error, an update); dropped by any other. */
  lastGood = $state<Partial<Record<UsageTool, UsageReport>>>({});
  loading = $state<Partial<Record<UsageTool, boolean>>>({});
  /** A request that failed outright (the daemon didn't answer). */
  failed = $state<Partial<Record<UsageTool, string>>>({});

  constructor(private readonly get: (tool: UsageTool, refresh: boolean) => Promise<UsageReport>) {}

  /** Ask every CLI (each one already being asked is left to finish). */
  load(refresh = false): void {
    for (const tool of USAGE_TOOLS) void this.loadOne(tool, refresh);
  }

  async loadOne(tool: UsageTool, refresh = false): Promise<void> {
    if (this.loading[tool]) return;
    this.loading[tool] = true;
    try {
      const report = await this.get(tool, refresh);
      this.reports[tool] = report;
      if (report.ok) this.lastGood[tool] = report;
      else if (!passingProblem(report.problem)) delete this.lastGood[tool];
      delete this.failed[tool];
    } catch (err) {
      this.failed[tool] = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading[tool] = false;
    }
  }

  get anyLoading(): boolean {
    return USAGE_TOOLS.some((t) => this.loading[t]);
  }
}

const client = new HttpClient();
export const usageStore = new UsageStore((tool, refresh) => client.getUsage(tool, refresh));
