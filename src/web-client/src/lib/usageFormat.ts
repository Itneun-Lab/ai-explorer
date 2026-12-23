import type { UsageProblem, UsageReport } from './api/types';

/**
 * Wording and colours for the 사용량 panel. Pure, so the panel only lays
 * out what these return.
 */

export type UsageTone = 'ok' | 'warn' | 'danger' | 'none';

/** Bar colour by share used: orange from 70%, red past 90%. */
export function usageTone(pct: number | null): UsageTone {
  if (pct === null) return 'none';
  if (pct > 90) return 'danger';
  if (pct >= 70) return 'warn';
  return 'ok';
}

export function pctText(pct: number | null): string {
  return pct === null ? '—' : `${Math.round(pct)}%`;
}

/** A length of time: "2시간 13분", "5일 3시간", "12분", "1분 미만". */
export function spanText(ms: number): string {
  if (ms < 60_000) return '1분 미만';
  const min = Math.floor(ms / 60_000);
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return h > 0 ? `${d}일 ${h}시간` : `${d}일`;
  if (h > 0) return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  return `${m}분`;
}

const DAYS = '일월화수목금토';

function hm(t: Date): string {
  const h = t.getHours();
  return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${String(t.getMinutes()).padStart(2, '0')}`;
}

/** A clock time in local time: "오후 3:20" today, "내일 오전 9:00", else "12월 9일 (수) 오후 8:59". */
export function clockText(at: number, now: number): string {
  const t = new Date(at);
  const n = new Date(now);
  const dayDiff = Math.round(
    (new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
      - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / 86_400_000,
  );
  if (dayDiff === 0) return hm(t);
  if (dayDiff === 1) return `내일 ${hm(t)}`;
  return `${t.getMonth() + 1}월 ${t.getDate()}일 (${DAYS[t.getDay()]}) ${hm(t)}`;
}

/** "2시간 13분 뒤 초기화 · 오후 3:20"; null without a reset time. */
export function resetText(resetsAt: string | null, now: number): string | null {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(at)) return null;
  if (at <= now) return '곧 초기화';
  return `${spanText(at - now)} 뒤 초기화 · ${clockText(at, now)}`;
}

/** "방금", "3분 전", "2시간 전". */
export function agoText(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || now - at < 60_000) return '방금';
  const min = Math.floor((now - at) / 60_000);
  return min < 60 ? `${min}분 전` : `${Math.floor(min / 60)}시간 전`;
}

/** Problems that only say the CLI isn't set up (or readable) here: shown quietly. */
export function quietProblem(p: UsageProblem | undefined): boolean {
  return p === 'signed-out' || p === 'not-installed' || p === 'api-key' || p === 'unsupported';
}

/** Problems that pass on their own: the last numbers stay under the notice.
 *  Any other (signed out, expired…) takes them away. */
export function passingProblem(p: UsageProblem | undefined): boolean {
  return p === 'rate-limited' || p === 'error' || p === 'updating';
}

export interface UsageView {
  /** The reading whose numbers are shown; null for none. */
  shown: UsageReport | null;
  /** A line above the numbers, or alone; null when all is well. */
  notice: { text: string; tone: 'quiet' | 'warn' } | null;
}

/**
 * What one card shows, from the latest reading, the last one with numbers,
 * and a request that failed outright (the daemon didn't answer).
 */
export function usageView(
  latest: UsageReport | undefined, lastGood: UsageReport | undefined, failed: string | undefined, now: number,
): UsageView {
  if (!latest) return { shown: null, notice: failed ? { text: `불러오지 못했습니다: ${failed}`, tone: 'warn' } : null };
  const shown = latest.ok ? latest : passingProblem(latest.problem) ? lastGood ?? null : null;
  const age = (r: UsageReport): string => `${agoText(r.fetchedAt, now)} 조회한 값`;
  if (failed) {
    return { shown, notice: { text: `새로 불러오지 못했습니다: ${failed}${shown ? ` (${age(shown)})` : ''}`, tone: 'warn' } };
  }
  if (latest.ok) return { shown, notice: null };
  const retry = latest.retryAt ? ` (${clockText(Date.parse(latest.retryAt), now)} 이후)` : '';
  const kept = shown ? ` 아래는 ${age(shown)}입니다.` : '';
  return {
    shown,
    notice: { text: `${latest.message ?? ''}${retry}${kept}`, tone: quietProblem(latest.problem) ? 'quiet' : 'warn' },
  };
}
