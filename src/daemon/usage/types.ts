/**
 * Account usage (사용량 패널). Read from what each CLI already keeps —
 * its login file or its own `/usage` command — never by refreshing a login.
 * Endpoints and response shapes follow getpaseo/paseo (Apache-2.0); the code
 * here is written anew. Design: docs/superpowers/specs/2026-12-07-usage-panel-design.md
 */

import type { UsageTool, UsageProblem, UsageReport } from '../../shared/api.js';
export type { UsageTool, UsageProblem, UsageWindow, UsageReport } from '../../shared/api.js';

export const USAGE_TOOLS: readonly UsageTool[] = ['claude', 'codex', 'agy'];

export function isUsageTool(t: string): t is UsageTool {
  return (USAGE_TOOLS as readonly string[]).includes(t);
}

/** A report with no numbers. */
export function problemReport(
  tool: UsageTool, at: number, problem: UsageProblem, message: string, retryAt?: string,
): UsageReport {
  return {
    tool, fetchedAt: new Date(at).toISOString(), ok: false, windows: [], notes: [],
    problem, message, ...(retryAt ? { retryAt } : {}),
  };
}

/** Epoch milliseconds as an ISO time; null for 0 (a window not started),
 *  negatives, and values a Date cannot hold (toISOString would throw). */
export function isoTime(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** The panel keys rows by window id and by note text: a repeated id gets
 *  `_2`, `_3`…, a repeated note is dropped. */
export function tidyReport(r: UsageReport): UsageReport {
  const taken = new Set<string>();
  const windows = r.windows.map((w) => {
    let id = w.id;
    for (let n = 2; taken.has(id); n++) id = `${w.id}_${n}`;
    taken.add(id);
    return id === w.id ? w : { ...w, id };
  });
  return { ...r, windows, notes: [...new Set(r.notes)] };
}

/** `retry-after` (seconds or an HTTP date) as an ISO time; 60 s when missing or unreadable. */
export function retryAtFrom(header: string | null, now: number): string {
  const secs = header !== null && /^\s*\d+\s*$/.test(header) ? Number(header) : NaN;
  if (Number.isFinite(secs)) return new Date(now + Math.min(secs, 3600) * 1000).toISOString();
  const date = header ? Date.parse(header) : NaN;
  if (Number.isFinite(date) && date > now) return new Date(Math.min(date, now + 3600_000)).toISOString();
  return new Date(now + 60_000).toISOString();
}

/** Seconds of a window as its Korean name: "5시간", "주간", "3일", "30분". */
export function windowName(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '한도';
  if (seconds === 7 * 86400) return '주간';
  if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400}일`;
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}시간`;
  return `${Math.round(seconds / 60)}분`;
}

export interface FetchLike {
  (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }): Promise<{
    status: number;
    ok: boolean;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
  }>;
}
