import { describe, expect, it } from 'vitest';
import { joinNotices, markTitle, nextText, noticeText, outcomeText, targetText, whenText, workEndText } from './scheduleFormat';
import type { ScheduleView } from './api/types';

const local = (s: string): number => new Date(s).getTime();
const iso = (s: string): string => new Date(s).toISOString();
const NOW = local('2026-12-07T21:00'); // a Monday

describe('scheduleFormat', () => {
  it('whenText', () => {
    expect(whenText({ kind: 'daily', timeHm: '22:03', days: null, onceAt: null })).toBe('매일 22:03');
    expect(whenText({ kind: 'daily', timeHm: '09:00', days: [5, 1, 3], onceAt: null })).toBe('월·수·금 09:00');
    expect(whenText({ kind: 'daily', timeHm: '09:00', days: [0, 6], onceAt: null })).toBe('주말 09:00');
    expect(whenText({ kind: 'daily', timeHm: '09:00', days: [1, 2, 3, 4, 5], onceAt: null })).toBe('평일 09:00');
    expect(whenText({ kind: 'once', timeHm: null, days: null, onceAt: iso('2026-12-09T15:00') })).toBe('12월 9일 (수) 15:00 한 번');
  });

  it('nextText', () => {
    expect(nextText({ enabled: true, nextAt: iso('2026-12-07T22:03') }, NOW)).toBe('다음: 오늘 오후 10:03');
    expect(nextText({ enabled: true, nextAt: iso('2026-12-08T09:00') }, NOW)).toBe('다음: 내일 오전 9:00');
    expect(nextText({ enabled: false, nextAt: null }, NOW)).toBe('꺼짐');
    expect(nextText({ enabled: true, nextAt: null }, NOW)).toBe('다음 실행 없음');
  });

  it('outcomeText', () => {
    expect(outcomeText({ outcome: 'delivered', reason: null })).toEqual({ text: '전달', tone: 'ok' });
    expect(outcomeText({ outcome: 'skipped', reason: '입력 중' }).text).toBe('건너뜀: 입력 중');
    expect(outcomeText({ outcome: 'failed', reason: '이유' })).toEqual({ text: '실패: 이유', tone: 'danger' });
    expect(outcomeText({ outcome: 'waiting', reason: null }).text).toBe('기다리는 중');
    expect(outcomeText({ outcome: 'missed', reason: null }).text).toBe('놓침');
  });

  it('workEndText', () => {
    const base = { outcome: 'delivered' as const, deliveredAt: iso('2026-12-07T22:04'), reason: null };
    expect(workEndText({ ...base, workState: 'done', workEndAt: iso('2026-12-07T23:41') }, NOW, false))
      .toBe('✓ 끝남 오후 11:41 · 1시간 37분');
    expect(workEndText({ ...base, workState: 'input', workEndAt: iso('2026-12-07T22:30') }, NOW, false)).toBe('! 확인 필요 오후 10:30');
    expect(workEndText({ ...base, workState: null, workEndAt: null }, NOW, true)).toBe('작업 중');
    expect(workEndText({ ...base, workState: null, workEndAt: null }, NOW, false)).toBe('끝을 확인하지 못함');
    expect(workEndText({ ...base, workState: null, workEndAt: null, reason: '시작 안 됨' }, NOW, false)).toBeNull();
    expect(workEndText({ ...base, outcome: 'failed', workState: null, workEndAt: null }, NOW, false)).toBeNull();
  });

  it('targetText', () => {
    expect(targetText({ sessionId: 'a', label: '야간', state: 'running' })).toEqual({ text: '야간', tone: 'ok' });
    expect(targetText({ sessionId: 'a', label: '야간', state: 'closed' }).text).toBe('야간 · 닫힘 · 실행 때 다시 엶');
    expect(targetText({ sessionId: 'a', label: null, state: 'cli-off' }).text).toBe('이름 없는 탭 · CLI 꺼짐 · 실행 때 다시 시작');
    expect(targetText({ sessionId: 'a', label: '야간', state: 'gone' }).tone).toBe('danger');
  });

  it('noticeText', () => {
    expect(noticeText({ kind: 'added', name: '야간 시험', label: '탭' })).toBe('‘야간 시험’ 예약을 추가했습니다 (탭)');
    expect(noticeText({ kind: 'failed', name: 'x', label: null, reason: '이유' })).toBe('‘x’ 실행 실패: 이유');
    expect(noticeText({ kind: 'missed', name: 'x', label: null })).toBe('‘x’ 예약 시각을 놓쳤습니다(앱이 꺼져 있었음)');
  });

  it('joinNotices: the count, then one short line each, as many as a balloon holds', () => {
    expect(joinNotices([])).toBe('');
    expect(joinNotices(['가 (까닭)'])).toBe('가 (까닭)');
    expect(joinNotices(['‘가’ 실행 실패: 중단됨 (다시 실행하지 않음)', '‘나’ 예약 시각을 놓쳤습니다(앱이 꺼져 있었음)']))
      .toBe('예약 알림 2건\n‘가’ 실행 실패: 중단됨\n‘나’ 예약 시각을 놓쳤습니다');
    const long = Array.from({ length: 5 }, (_, i) => String(i).repeat(80));
    const text = joinNotices(long);
    expect(text.split('\n')).toEqual(['예약 알림 5건', long[0], long[1]]);
    expect(text.length).toBeLessThanOrEqual(250);
    expect(joinNotices(['가'.repeat(300), '나'])).toBe(`예약 알림 2건\n${'가'.repeat(300)}`);
  });

  it('markTitle', () => {
    const s = { kind: 'daily', timeHm: '22:03', days: null, onceAt: null, nextAt: iso('2026-12-07T22:03') } as ScheduleView;
    expect(markTitle([s], NOW)).toBe('예약: 매일 22:03 · 다음 오늘 오후 10:03');
  });
});
