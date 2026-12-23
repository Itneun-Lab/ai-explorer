import { describe, expect, it } from 'vitest';
import { workTimeLabel } from './workTime';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Local time on purpose: the label shows the phone's clock.
const NOW = new Date(2026, 11, 11, 15, 0, 0).getTime();

describe('workTimeLabel', () => {
  it('has nothing for no work or a starting tab', () => {
    expect(workTimeLabel('idle', null, NOW)).toBeNull();
    expect(workTimeLabel('starting', NOW - MIN, NOW)).toBeNull();
    expect(workTimeLabel('done', Number.NaN, NOW)).toBeNull();
  });

  it('says how long a working tab has gone on', () => {
    expect(workTimeLabel('working', NOW - 10_000, NOW)).toBe('방금 시작');
    expect(workTimeLabel('working', NOW - 5 * MIN - 20_000, NOW)).toBe('5분째');
    expect(workTimeLabel('working', NOW - HOUR, NOW)).toBe('1시간째');
    expect(workTimeLabel('working', NOW - HOUR - 20 * MIN, NOW)).toBe('1시간 20분째');
    expect(workTimeLabel('working', NOW - 49 * HOUR, NOW)).toBe('2일째');
  });

  it('says how long ago a stopped tab worked', () => {
    expect(workTimeLabel('done', NOW - 30_000, NOW)).toBe('방금');
    expect(workTimeLabel('input', NOW - 3 * MIN, NOW)).toBe('3분 전');
    expect(workTimeLabel('idle', NOW - 59 * MIN, NOW)).toBe('59분 전');
    expect(workTimeLabel('done', NOW - HOUR, NOW)).toBe('1시간 전');
    expect(workTimeLabel('standby', NOW - 23 * HOUR, NOW)).toBe('23시간 전');
  });

  it('switches to a clock time after a day', () => {
    const yesterday = new Date(2026, 11, 10, 14, 20).getTime();
    expect(workTimeLabel('done', yesterday, NOW)).toBe('어제 14:20');
    const early = new Date(2026, 11, 9, 9, 5).getTime();
    expect(workTimeLabel('done', early, NOW)).toBe('12월 9일 09:05');
    const lastYear = new Date(2025, 11, 9, 9, 5).getTime();
    expect(workTimeLabel('closed', lastYear, NOW)).toBe('2025년 12월 9일 09:05');
  });

  it('calls a day-old time still on the previous calendar day yesterday', () => {
    const at = new Date(2026, 11, 10, 15, 0, 0).getTime(); // exactly 24 h
    expect(workTimeLabel('done', at, NOW)).toBe('어제 15:00');
  });

  it('never goes negative', () => {
    expect(workTimeLabel('working', NOW + 5 * MIN, NOW)).toBe('방금 시작');
    expect(workTimeLabel('done', NOW + 5 * MIN, NOW)).toBe('방금');
  });
});
