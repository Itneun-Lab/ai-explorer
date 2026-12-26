import { describe, expect, it } from 'vitest';
import { clockFix, due, latestSlot, nextSlot, parseDays, parseHm, parseLocal, type ScheduleWhen } from './scheduleTime.js';

const at = (s: string) => new Date(s).getTime(); // 'YYYY-MM-DDTHH:MM' = local time
const daily = (timeHm: string, days: number | null = null): ScheduleWhen => ({ kind: 'daily', timeHm, days });

describe('scheduleTime', () => {
  it('latest daily slot is today when past, yesterday when not yet', () => {
    expect(latestSlot(daily('22:03'), at('2026-12-07T22:10'))).toBe(at('2026-12-07T22:03'));
    expect(latestSlot(daily('22:03'), at('2026-12-07T22:03'))).toBe(at('2026-12-07T22:03'));
    expect(latestSlot(daily('22:03'), at('2026-12-07T21:00'))).toBe(at('2026-12-06T22:03'));
  });

  it('next daily slot is strictly after now', () => {
    expect(nextSlot(daily('22:03'), at('2026-12-07T21:00'))).toBe(at('2026-12-07T22:03'));
    expect(nextSlot(daily('22:03'), at('2026-12-07T22:03'))).toBe(at('2026-12-08T22:03'));
  });

  it('weekday mask skips other days (2026-12-07 is a Monday)', () => {
    const mon = 1 << 1;
    expect(latestSlot(daily('09:00', mon), at('2026-12-09T10:00'))).toBe(at('2026-12-07T09:00'));
    expect(nextSlot(daily('09:00', mon), at('2026-12-07T10:00'))).toBe(at('2026-12-14T09:00'));
    expect(nextSlot(daily('09:00', mon), at('2026-12-07T08:00'))).toBe(at('2026-12-07T09:00'));
  });

  it('a bad time gives no slot', () => {
    expect(latestSlot(daily('24:00'), at('2026-12-07T22:10'))).toBeNull();
    expect(nextSlot(daily('7:00'), at('2026-12-07T22:10'))).toBeNull();
    expect(latestSlot(daily('09:00', 0), at('2026-12-07T22:10'))).toBeNull();
  });

  it('once', () => {
    const w: ScheduleWhen = { kind: 'once', onceAt: at('2026-12-08T15:00') };
    expect(latestSlot(w, at('2026-12-08T14:59'))).toBeNull();
    expect(nextSlot(w, at('2026-12-08T14:59'))).toBe(at('2026-12-08T15:00'));
    expect(latestSlot(w, at('2026-12-08T15:00'))).toBe(at('2026-12-08T15:00'));
    expect(nextSlot(w, at('2026-12-08T15:00'))).toBeNull();
  });

  it('due: fire within grace, missed after, once per slot, not before creation', () => {
    const base = { when: daily('22:03'), enabled: true, createdAt: at('2026-12-01T00:00'), lastSlotAt: null };
    expect(due(base, at('2026-12-07T22:05'))).toEqual({ kind: 'fire', slot: at('2026-12-07T22:03') });
    expect(due(base, at('2026-12-07T22:13'))).toEqual({ kind: 'fire', slot: at('2026-12-07T22:03') });
    expect(due(base, at('2026-12-07T22:30'))).toEqual({ kind: 'missed', slot: at('2026-12-07T22:03') });
    expect(due({ ...base, lastSlotAt: at('2026-12-07T22:03') }, at('2026-12-07T22:05'))).toEqual({ kind: 'none' });
    expect(due({ ...base, createdAt: at('2026-12-07T22:04') }, at('2026-12-07T22:05'))).toEqual({ kind: 'none' });
    expect(due({ ...base, enabled: false }, at('2026-12-07T22:05'))).toEqual({ kind: 'none' });
  });

  it('due: several missed days are one missed slot (the latest)', () => {
    const s = { when: daily('22:03'), enabled: true, createdAt: at('2026-12-01T00:00'), lastSlotAt: at('2026-12-03T22:03') };
    expect(due(s, at('2026-12-07T08:00'))).toEqual({ kind: 'missed', slot: at('2026-12-06T22:03') });
  });

  it('parseDays', () => {
    expect(parseDays(['mon', 'wed', 'fri'])).toBe((1 << 1) | (1 << 3) | (1 << 5));
    expect(parseDays(['MON', ' sun '])).toBe((1 << 1) | 1);
    expect(parseDays(['월', '수'])).toBe((1 << 1) | (1 << 3));
    expect(parseDays([])).toBeNull();
    expect(parseDays(['xyz'])).toBe(-1);
    expect(parseDays(['mon', 'xyz'])).toBe(-1);
  });

  it('parseHm', () => {
    expect(parseHm('00:00')).toEqual({ h: 0, m: 0 });
    expect(parseHm('23:59')).toEqual({ h: 23, m: 59 });
    expect(parseHm('24:00')).toBeNull();
    expect(parseHm('9:00')).toBeNull();
  });

  it('parseLocal', () => {
    expect(parseLocal('2026-12-08 15:00')).toBe(at('2026-12-08T15:00'));
    expect(parseLocal('2026-12-08T15:00')).toBe(at('2026-12-08T15:00'));
    expect(parseLocal(' 2026-12-08 15:00 ')).toBe(at('2026-12-08T15:00'));
    expect(parseLocal('2026-13-08 15:00')).toBeNull();
    expect(parseLocal('2026-02-30 15:00')).toBeNull();
    expect(parseLocal('2026-12-08 25:00')).toBeNull();
    expect(parseLocal('tomorrow 15:00')).toBeNull();
  });
});

describe('clockFix', () => {
  const now = at('2026-12-07T12:00');
  const s = (createdAt: number, lastSlotAt: number | null) => ({ when: daily('22:03'), createdAt, lastSlotAt });

  it('leaves right times alone, and those ahead by less than one slot', () => {
    expect(clockFix(s(at('2026-12-01T10:00'), at('2026-12-06T22:03')), now)).toBeNull();
    expect(clockFix(s(at('2026-12-07T12:30'), null), now)).toBeNull();
    // Ran at 22:03 today, then the clock went back to noon: today's slot is done.
    expect(clockFix(s(at('2026-12-01T10:00'), at('2026-12-07T22:03')), now)).toBeNull();
  });

  it('moves a slot from the future to the latest past one, and a making time to now', () => {
    expect(clockFix(s(at('2026-12-01T10:00'), at('2027-12-07T22:03')), now))
      .toEqual({ createdAt: at('2026-12-01T10:00'), lastSlotAt: at('2026-12-06T22:03') });
    expect(clockFix(s(at('2027-12-07T10:00'), null), now)).toEqual({ createdAt: now, lastSlotAt: null });
    const fixed = clockFix(s(at('2027-12-07T10:00'), at('2027-12-07T22:03')), now)!;
    const row = { when: daily('22:03'), enabled: true, ...fixed };
    expect(due(row, now)).toEqual({ kind: 'none' });
    expect(due(row, at('2026-12-07T22:03'))).toEqual({ kind: 'fire', slot: at('2026-12-07T22:03') });
  });

  it('a one-time schedule already past has nothing to fix', () => {
    expect(clockFix({ when: { kind: 'once', onceAt: now - 1 }, createdAt: now + 9e9, lastSlotAt: now + 9e9 }, now)).toBeNull();
  });
});
