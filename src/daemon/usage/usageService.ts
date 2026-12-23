import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { realDeps as toolDeps } from '../util/toolAvailability.js';
import { toolBeingUpdated } from '../util/toolUpdateLock.js';
import { fetchAgyUsage, runAgyUsage } from './agyUsage.js';
import { fetchClaudeUsage } from './claudeUsage.js';
import { fetchCodexUsage } from './codexUsage.js';
import { isUsageTool, problemReport, tidyReport, type FetchLike, type UsageReport, type UsageTool } from './types.js';

/**
 * Asks only when the 사용량 panel asks (no timer), and not more often than
 * the servers need: a reading is kept 5 minutes, a 새로고침 within 15 s of
 * the last reading gets that reading, and after a 429 nothing is asked
 * before its retry time. One request per CLI at a time; nothing is stored
 * on disk.
 */

export const CACHE_MS = 5 * 60_000;
export const REFRESH_FLOOR_MS = 15_000;

export interface UsageServiceDeps {
  fetchers: Record<UsageTool, () => Promise<UsageReport>>;
  now: () => number;
  /** A CLI the app is updating: one whose reading starts it waits. */
  blocked: (tool: UsageTool) => boolean;
}

export class UsageService {
  private readonly cache = new Map<UsageTool, { at: number; report: UsageReport }>();
  private readonly inflight = new Map<UsageTool, Promise<UsageReport>>();

  constructor(private readonly deps: UsageServiceDeps) {}

  get(tool: UsageTool, opts: { refresh?: boolean } = {}): Promise<UsageReport> {
    const running = this.inflight.get(tool);
    if (running) return running;
    const now = this.deps.now();
    const hit = this.cache.get(tool);
    if (hit) {
      const retry = hit.report.retryAt ? Date.parse(hit.report.retryAt) : NaN;
      if (Number.isFinite(retry) && retry > now) return Promise.resolve(hit.report);
      // A reading without numbers (signed out, an error) is asked again on
      // the next open: it costs nothing or is worth retrying.
      const keep = opts.refresh || !hit.report.ok ? REFRESH_FLOOR_MS : CACHE_MS;
      if (now - hit.at < keep) return Promise.resolve(hit.report);
    }
    if (this.deps.blocked(tool)) {
      // Numbers read before still hold; an old "not installed" doesn't.
      return Promise.resolve(hit?.report.ok
        ? hit.report
        : problemReport(tool, now, 'updating', 'CLI를 업데이트하는 중입니다. 끝나면 다시 조회하세요.'));
    }
    const job: Promise<UsageReport> = this.deps.fetchers[tool]()
      .then(tidyReport)
      .catch((err: unknown) => failed(tool, this.deps.now(), err))
      .then((report) => {
        this.cache.set(tool, { at: this.deps.now(), report });
        return report;
      })
      .finally(() => { if (this.inflight.get(tool) === job) this.inflight.delete(tool); });
    this.inflight.set(tool, job);
    return job;
  }

  /** Resolves once no reading of `tool` is running. */
  async settled(tool: UsageTool): Promise<void> {
    await this.inflight.get(tool)?.catch(() => { /* ended either way */ });
  }
}

/** A thrown fetch (network, timeout) as a report. The error's own text is
 *  not shown: it can carry the request it came from. */
function failed(tool: UsageTool, now: number, err: unknown): UsageReport {
  const name = (err as { name?: unknown } | null)?.name;
  const timeout = name === 'TimeoutError' || name === 'AbortError';
  return problemReport(tool, now, 'error', timeout ? '응답이 늦어 중단했습니다.' : '사용량을 가져오지 못했습니다. 인터넷 연결을 확인하세요.');
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const realFetch: FetchLike = (url, init) => fetch(url, init);

function realDeps(): UsageServiceDeps {
  const base = () => ({ readText, fetch: realFetch, now: Date.now, env: process.env, home: homedir() });
  return {
    fetchers: {
      claude: () => fetchClaudeUsage(base()),
      codex: () => fetchCodexUsage(base()),
      agy: () => fetchAgyUsage({ installed: () => toolDeps.exists('agy'), run: () => runAgyUsage(), now: Date.now }),
    },
    now: Date.now,
    // Only agy's reading starts the CLI; claude's and codex's read a file.
    blocked: (tool) => tool === 'agy' && toolBeingUpdated() === 'agy',
  };
}

export const usageService = new UsageService(realDeps());
let current: UsageService = usageService;

/** Before the app updates `tool`: let a reading that started it end first. */
export function usageSettled(tool: string): Promise<void> {
  return isUsageTool(tool) ? current.settled(tool) : Promise.resolve();
}

/** Tests: the service usageSettled waits on (null: the real one). */
export function _useUsageServiceForTests(s: UsageService | null): void {
  current = s ?? usageService;
}
