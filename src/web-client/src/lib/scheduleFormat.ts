import type { ScheduleNoticeKind, ScheduleRunView, ScheduleView } from './api/types';
import { clockText, spanText } from './usageFormat';

/**
 * Wording for 예약 작업 (the top-bar panel, the tabs' clock marks and the
 * notices). Pure; times in this PC's local time.
 */

const DAY_NAMES = '일월화수목금토';
/** Monday first, as Korean calendars list a week. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

const pad = (n: number): string => String(n).padStart(2, '0');

function daysText(days: number[] | null): string {
  if (days === null || days.length === 7) return '매일';
  const set = new Set(days);
  if (set.size === 5 && [1, 2, 3, 4, 5].every((d) => set.has(d))) return '평일';
  if (set.size === 2 && set.has(0) && set.has(6)) return '주말';
  return WEEK_ORDER.filter((d) => set.has(d)).map((d) => DAY_NAMES[d]).join('·');
}

/** "매일 22:03", "월·수·금 09:00", "평일 09:00", "12월 9일 (수) 15:00 한 번". */
export function whenText(s: Pick<ScheduleView, 'kind' | 'timeHm' | 'days' | 'onceAt'>): string {
  if (s.kind === 'daily') return `${daysText(s.days)} ${s.timeHm ?? ''}`.trim();
  const at = s.onceAt ? new Date(s.onceAt) : null;
  if (!at || Number.isNaN(at.getTime())) return '한 번';
  return `${at.getMonth() + 1}월 ${at.getDate()}일 (${DAY_NAMES[at.getDay()]}) ${pad(at.getHours())}:${pad(at.getMinutes())} 한 번`;
}

/** "오늘 오후 10:03", "내일 오전 9:00", "12월 9일 (수) 오후 3:00". */
export function nextClock(iso: string, now: number): string {
  const at = Date.parse(iso);
  const t = new Date(at);
  const n = new Date(now);
  const today = t.getFullYear() === n.getFullYear() && t.getMonth() === n.getMonth() && t.getDate() === n.getDate();
  return `${today ? '오늘 ' : ''}${clockText(at, now)}`;
}

/** "다음: 오늘 오후 10:03"; "꺼짐"; "다음 실행 없음" (a one-time one that ran). */
export function nextText(s: Pick<ScheduleView, 'enabled' | 'nextAt'>, now: number): string {
  if (!s.enabled) return '꺼짐';
  if (!s.nextAt) return '다음 실행 없음';
  return `다음: ${nextClock(s.nextAt, now)}`;
}

export type ScheduleTone = 'ok' | 'warn' | 'danger' | 'quiet';

/** A run's result: "전달", "건너뜀: 이유", "놓침", "실패: 이유", "기다리는 중: 이유". */
export function outcomeText(r: Pick<ScheduleRunView, 'outcome' | 'reason'>): { text: string; tone: ScheduleTone } {
  const why = r.reason ? `: ${r.reason}` : '';
  switch (r.outcome) {
    case 'delivered': return r.reason ? { text: `전달${why}`, tone: 'warn' } : { text: '전달', tone: 'ok' };
    case 'skipped': return { text: `건너뜀${why}`, tone: 'warn' };
    case 'missed': return { text: `놓침${why}`, tone: 'warn' };
    case 'failed': return { text: `실패${why}`, tone: 'danger' };
    default: return { text: `기다리는 중${why}`, tone: 'quiet' };
  }
}

/** How the work a delivered prompt started ended: "✓ 끝남 오후 11:41 · 1시간 37분",
 *  "! 확인 필요 오후 11:41", "작업 중"; null for a run that delivered nothing.
 *  `watching`: the run is still following its tab. */
export function workEndText(
  r: Pick<ScheduleRunView, 'outcome' | 'workState' | 'workEndAt' | 'deliveredAt' | 'reason'>, now: number, watching: boolean,
): string | null {
  if (r.outcome !== 'delivered') return null;
  const end = r.workEndAt ? Date.parse(r.workEndAt) : NaN;
  if (r.workState === 'done' && Number.isFinite(end)) {
    const start = r.deliveredAt ? Date.parse(r.deliveredAt) : NaN;
    const took = Number.isFinite(start) && end >= start ? ` · ${spanText(end - start)}` : '';
    return `✓ 끝남 ${clockText(end, now)}${took}`;
  }
  if (r.workState === 'input' && Number.isFinite(end)) return `! 확인 필요 ${clockText(end, now)}`;
  if (watching) return '작업 중';
  return r.reason ? null : '끝을 확인하지 못함';
}

/** The tab a schedule types into, and what a run will do about it. */
export function targetText(t: ScheduleView['target']): { text: string; tone: ScheduleTone } {
  const name = t.label ?? '이름 없는 탭';
  switch (t.state) {
    case 'running': return { text: name, tone: 'ok' };
    case 'cli-off': return { text: `${name} · CLI 꺼짐 · 실행 때 다시 시작`, tone: 'quiet' };
    case 'standby': return { text: `${name} · 대기 · 실행 때 다시 엶`, tone: 'quiet' };
    case 'closed': return { text: `${name} · 닫힘 · 실행 때 다시 엶`, tone: 'quiet' };
    default: return { text: `${name} · 대상 없음`, tone: 'danger' };
  }
}

/** A notice in words (toast and Windows notification). */
export function noticeText(n: { kind: ScheduleNoticeKind; name: string; label: string | null; reason?: string }): string {
  switch (n.kind) {
    case 'added': return `‘${n.name}’ 예약을 추가했습니다${n.label ? ` (${n.label})` : ''}`;
    case 'skipped': return `‘${n.name}’ 예약을 넣지 못하고 건너뛰었습니다${n.reason ? `: ${n.reason}` : ''}`;
    case 'failed': return `‘${n.name}’ 실행 실패${n.reason ? `: ${n.reason}` : ''}`;
    default: return `‘${n.name}’ 예약 시각을 놓쳤습니다${n.reason ? `: ${n.reason}` : '(앱이 꺼져 있었음)'}`;
  }
}

/** Several notices as one: Windows shows only the last of notifications sent
 *  together, and cuts a tray balloon off at 255 characters and at 4 lines on
 *  screen. So the count comes first, and the details in brackets are left out. */
export function joinNotices(texts: readonly string[], max = 250): string {
  if (texts.length < 2) return texts[0] ?? '';
  const lines = [`예약 알림 ${texts.length}건`, ...texts.map((t) => t.replace(/\s*\([^()]*\)$/, ''))];
  while (lines.length > 2 && lines.join('\n').length > max) lines.pop();
  return lines.join('\n');
}

/** A tab's clock mark: "예약: 매일 22:03 · 다음 오늘 오후 10:03" (several joined). */
export function markTitle(list: readonly ScheduleView[], now: number): string {
  return list.map((s) => `예약: ${whenText(s)}${s.nextAt ? ` · 다음 ${nextClock(s.nextAt, now)}` : ''}`).join('\n');
}
