import type { RemoteTabState } from './types';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const two = (n: number): string => String(n).padStart(2, '0');
const clock = (d: Date): string => `${two(d.getHours())}:${two(d.getMinutes())}`;

/** Whether `a` falls on the calendar day before `b` (local time). */
function isDayBefore(a: Date, b: Date): boolean {
  const y = new Date(b.getFullYear(), b.getMonth(), b.getDate() - 1);
  return a.getFullYear() === y.getFullYear() && a.getMonth() === y.getMonth() && a.getDate() === y.getDate();
}

/** How long a running piece of work has gone on: "방금 시작", "5분째", "1시간 20분째", "2일째". */
function elapsed(ms: number): string {
  if (ms < MIN) return '방금 시작';
  if (ms < HOUR) return `${Math.floor(ms / MIN)}분째`;
  if (ms < DAY) {
    const h = Math.floor(ms / HOUR);
    const m = Math.floor((ms % HOUR) / MIN);
    return m === 0 ? `${h}시간째` : `${h}시간 ${m}분째`;
  }
  return `${Math.floor(ms / DAY)}일째`;
}

/** When a finished piece of work ended: "방금", "3분 전", "2시간 전", then "어제 14:20" / "12월 9일 14:20". */
function ago(at: number, now: number): string {
  const ms = now - at;
  if (ms < MIN) return '방금'; // also a stamp slightly in the future
  if (ms < HOUR) return `${Math.floor(ms / MIN)}분 전`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}시간 전`;
  const d = new Date(at);
  const today = new Date(now);
  if (isDayBefore(d, today)) return `어제 ${clock(d)}`;
  const date = `${d.getMonth() + 1}월 ${d.getDate()}일 ${clock(d)}`;
  return d.getFullYear() === today.getFullYear() ? date : `${d.getFullYear()}년 ${date}`;
}

/**
 * The tab's recent-work phrase for the list, or null when there is nothing to
 * say (no work seen yet, or the tab is still starting). Working tabs say how
 * long they have been at it; every other tab says when its work last stopped.
 * Never negative: a time ahead of `now` reads as just now.
 */
export function workTimeLabel(state: RemoteTabState, workAt: number | null, now: number): string | null {
  if (workAt === null || !Number.isFinite(workAt) || state === 'starting') return null;
  return state === 'working' ? elapsed(Math.max(0, now - workAt)) : ago(workAt, now);
}
