import type { ContextInfo } from './api/types';

/** 152593 → "153k", 1_200_000 → "1.2M". */
export function tokenShort(n: number): string {
  if (n >= 1_000_000) {
    const m = Math.round(n / 100_000) / 10;
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  return `${Math.round(n / 1000)}k`;
}

/** The tab bar label: "152k / 200k", or "152k" when the window is unknown. */
export function contextLabel(c: ContextInfo): string {
  return c.window === null ? tokenShort(c.used) : `${tokenShort(c.used)} / ${tokenShort(c.window)}`;
}

/** 'warn' from 70% of the window, 'danger' from 90%. Window unknown (claude):
 *  'warn' from WARN_TOKENS, the size where a fresh session is worth it. */
export type ContextLevel = 'ok' | 'warn' | 'danger';
export const WARN_TOKENS = 150_000;

export function contextLevel(c: ContextInfo): ContextLevel {
  if (c.window === null || c.window <= 0) return c.used >= WARN_TOKENS ? 'warn' : 'ok';
  const r = c.used / c.window;
  return r >= 0.9 ? 'danger' : r >= 0.7 ? 'warn' : 'ok';
}

export function contextTitle(c: ContextInfo): string {
  const n = (v: number): string => v.toLocaleString('en-US');
  return `대화 컨텍스트(마지막 응답 기준): ${c.window === null ? `${n(c.used)} 토큰` : `${n(c.used)} / ${n(c.window)} 토큰`}`;
}
