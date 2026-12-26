/**
 * When a tab schedule is due. All times are this PC's local time; slots are
 * built from calendar fields, not by adding 24 h, so a daylight-saving change
 * moves nothing.
 */
import { GRACE_MS } from './constants.js';

export type ScheduleWhen =
  /** days: Sunday = 1<<0 … Saturday = 1<<6; null = every day. */
  | { kind: 'daily'; timeHm: string; days: number | null }
  | { kind: 'once'; onceAt: number };

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 'HH:MM' (two digits each) → hour and minute, or null. */
export function parseHm(s: string): { h: number; m: number } | null {
  const m = HM.exec(s);
  return m ? { h: Number(m[1]), m: Number(m[2]) } : null;
}

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6,
};

/** Day names → bitmask; [] → null (every day); any unknown name → -1. */
export function parseDays(names: readonly string[]): number | null {
  if (names.length === 0) return null;
  let mask = 0;
  for (const n of names) {
    const d = DAY_NAMES[n.trim().toLowerCase()];
    if (d === undefined) return -1;
    mask |= 1 << d;
  }
  return mask;
}

/** 'YYYY-MM-DD HH:MM' (local, 'T' also accepted) → epoch ms, or null when it
 *  is not a real date and time. */
export function parseLocal(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)$/.exec(s.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const x = new Date(y, mo - 1, d, h, mi, 0, 0);
  return x.getFullYear() === y && x.getMonth() === mo - 1 && x.getDate() === d ? x.getTime() : null;
}

function slotOn(dayOffset: number, from: number, h: number, m: number): { at: number; dow: number } {
  const d = new Date(from);
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, h, m, 0, 0);
  return { at: x.getTime(), dow: x.getDay() };
}

function allowed(days: number | null, dow: number): boolean {
  return days === null || (days & (1 << dow)) !== 0;
}

/** The latest slot at or before `now`, or null. */
export function latestSlot(w: ScheduleWhen, now: number): number | null {
  if (w.kind === 'once') return w.onceAt <= now ? w.onceAt : null;
  const hm = parseHm(w.timeHm);
  if (!hm) return null;
  for (let back = 0; back <= 7; back++) {
    const s = slotOn(-back, now, hm.h, hm.m);
    if (s.at <= now && allowed(w.days, s.dow)) return s.at;
  }
  return null;
}

/** The first slot strictly after `now`, or null. */
export function nextSlot(w: ScheduleWhen, now: number): number | null {
  if (w.kind === 'once') return w.onceAt > now ? w.onceAt : null;
  const hm = parseHm(w.timeHm);
  if (!hm) return null;
  for (let fwd = 0; fwd <= 7; fwd++) {
    const s = slotOn(fwd, now, hm.h, hm.m);
    if (s.at > now && allowed(w.days, s.dow)) return s.at;
  }
  return null;
}

/**
 * A schedule whose times are from a clock that was ahead and has been put
 * back: its last slot is later than its next one, or it was made later than
 * that. It would not run again until the clock passes those times (a year, if
 * it was a year ahead), so this is what they should read now; null = nothing
 * to fix. Put back by less than one slot, the times are right: that slot ran.
 */
export function clockFix(
  s: { when: ScheduleWhen; createdAt: number; lastSlotAt: number | null },
  now: number,
): { createdAt: number; lastSlotAt: number | null } | null {
  const next = nextSlot(s.when, now);
  if (next === null) return null;
  const slotAhead = s.lastSlotAt !== null && s.lastSlotAt > next;
  const madeAhead = s.createdAt > next;
  if (!slotAhead && !madeAhead) return null;
  return {
    createdAt: madeAhead ? now : s.createdAt,
    lastSlotAt: slotAhead ? latestSlot(s.when, now) : s.lastSlotAt,
  };
}

export type Due = { kind: 'none' } | { kind: 'fire'; slot: number } | { kind: 'missed'; slot: number };

/** Whether the latest slot is still to be handled: run it (within GRACE_MS),
 *  or note it once as missed. Slots before the schedule existed, or already
 *  handled (lastSlotAt), are not. */
export function due(
  s: { when: ScheduleWhen; enabled: boolean; createdAt: number; lastSlotAt: number | null },
  now: number,
): Due {
  if (!s.enabled) return { kind: 'none' };
  const slot = latestSlot(s.when, now);
  if (slot === null) return { kind: 'none' };
  if (s.lastSlotAt !== null && slot <= s.lastSlotAt) return { kind: 'none' };
  if (slot < s.createdAt) return { kind: 'none' };
  return now - slot <= GRACE_MS ? { kind: 'fire', slot } : { kind: 'missed', slot };
}
