import { describe, expect, it } from 'vitest';
import { agoText, clockText, pctText, resetText, spanText, usageTone, usageView } from './usageFormat';
import type { UsageReport } from './api/types';

// Local times, so the wording doesn't depend on the test machine's zone.
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
const NOW = at(7, 14, 0);

describe('usageFormat', () => {
  it('tone and percent', () => {
    expect([usageTone(null), usageTone(0), usageTone(69.9), usageTone(70), usageTone(90), usageTone(90.1)])
      .toEqual(['none', 'ok', 'ok', 'warn', 'warn', 'danger']);
    expect([pctText(null), pctText(33.2), pctText(20.97)]).toEqual(['—', '33%', '21%']);
  });

  it('spans and clock times', () => {
    expect([spanText(30_000), spanText(12 * 60_000), spanText(2 * 3600_000 + 13 * 60_000), spanText(3 * 3600_000), spanText(5 * 86400_000 + 3 * 3600_000), spanText(2 * 86400_000)])
      .toEqual(['1분 미만', '12분', '2시간 13분', '3시간', '5일 3시간', '2일']);
    expect(clockText(at(7, 15, 20), NOW)).toBe('오후 3:20');
    expect(clockText(at(7, 0, 5), NOW)).toBe('오전 12:05');
    expect(clockText(at(8, 9, 0), NOW)).toBe('내일 오전 9:00');
    expect(clockText(at(9, 20, 59), NOW)).toBe('12월 9일 (수) 오후 8:59');
  });

  it('reset and age wording', () => {
    expect(resetText(new Date(at(7, 16, 13)).toISOString(), NOW)).toBe('2시간 13분 뒤 초기화 · 오후 4:13');
    expect(resetText(new Date(NOW - 1).toISOString(), NOW)).toBe('곧 초기화');
    expect(resetText(null, NOW)).toBeNull();
    expect([agoText(new Date(NOW - 10_000).toISOString(), NOW), agoText(new Date(NOW - 5 * 60_000).toISOString(), NOW), agoText(new Date(NOW - 2 * 3600_000).toISOString(), NOW)])
      .toEqual(['방금', '5분 전', '2시간 전']);
  });
});

describe('usageView', () => {
  const good: UsageReport = { tool: 'claude', fetchedAt: new Date(NOW - 5 * 60_000).toISOString(), ok: true, windows: [], notes: [] };
  const bad = (problem: NonNullable<UsageReport['problem']>, extra: Omit<Partial<UsageReport>, 'problem'> = {}): UsageReport =>
    ({ tool: 'claude', fetchedAt: new Date(NOW).toISOString(), ok: false, windows: [], notes: [], problem, message: '문구', ...extra });

  it('nothing yet: loading, or why it failed', () => {
    expect(usageView(undefined, undefined, undefined, NOW)).toEqual({ shown: null, notice: null });
    expect(usageView(undefined, undefined, 'x', NOW).notice).toEqual({ text: '불러오지 못했습니다: x', tone: 'warn' });
  });

  it('a failed request still says so when numbers are on screen', () => {
    expect(usageView(good, good, 'x', NOW)).toEqual({ shown: good, notice: { text: '새로 불러오지 못했습니다: x (5분 전 조회한 값)', tone: 'warn' } });
    expect(usageView(good, good, undefined, NOW)).toEqual({ shown: good, notice: null });
  });

  it('a passing problem keeps the last numbers under it', () => {
    const v = usageView(bad('rate-limited', { retryAt: new Date(at(7, 14, 10)).toISOString() }), good, undefined, NOW);
    expect(v.shown).toBe(good);
    expect(v.notice).toEqual({ text: '문구 (오후 2:10 이후) 아래는 5분 전 조회한 값입니다.', tone: 'warn' });
    expect(usageView(bad('error'), undefined, undefined, NOW)).toEqual({ shown: null, notice: { text: '문구', tone: 'warn' } });
  });

  it('signed out, expired, not set up: no old numbers; the set-up ones quietly', () => {
    expect(usageView(bad('expired'), good, undefined, NOW)).toEqual({ shown: null, notice: { text: '문구', tone: 'warn' } });
    for (const p of ['signed-out', 'not-installed', 'api-key', 'unsupported'] as const) {
      expect(usageView(bad(p), good, undefined, NOW)).toEqual({ shown: null, notice: { text: '문구', tone: 'quiet' } });
    }
  });
});
