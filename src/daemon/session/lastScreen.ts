import type { ScreenStep } from '../../shared/api.js';
import { readLogTail } from '../store/EventLog.js';
import type { SessionEvent } from '../types/session.js';
import { replayTail } from './replayTail.js';
export type { ScreenStep } from '../../shared/api.js';

/**
 * 세로탭 그룹 shows a closed tab's last screen faintly behind "다시 열기", so
 * you can tell what it was doing. It is rebuilt from the tab's log — kept for
 * 세션 로그 보관 days — whatever closed the tab: 세션 닫기, idle-suspend,
 * quitting the app. The daemon only picks the end of the log; the client
 * replays it into a scratch terminal and keeps the text.
 */

/** Output replayed: far more than one screen, small enough to send around. */
export const LAST_SCREEN_SOFT_CHARS = 256 * 1024;
export const LAST_SCREEN_HARD_CHARS = 1024 * 1024;
/** Bytes read from the end of the log, at first and at most. */
export const LAST_SCREEN_READ_BYTES = 4 * 1024 * 1024;
export const LAST_SCREEN_MAX_READ_BYTES = 16 * 1024 * 1024;

/** The end of `events` (see replayTail) as steps for a scratch terminal. */
export function screenSteps(
  events: Iterable<SessionEvent>,
  softChars = LAST_SCREEN_SOFT_CHARS,
  hardChars = LAST_SCREEN_HARD_CHARS,
): ScreenStep[] {
  const steps: ScreenStep[] = [];
  for (const ev of replayTail(events, softChars, hardChars)) {
    if (ev.kind === 'output') {
      const data = ev.payload['data'];
      if (typeof data !== 'string' || !data) continue;
      const last = steps.at(-1);
      if (last && 'data' in last) last.data += data;
      else steps.push({ data });
    } else if (ev.kind === 'spawn' || ev.kind === 'resize') {
      const { cols, rows } = ev.payload;
      if (typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0) steps.push({ cols, rows });
    }
  }
  return steps;
}

/** Steps for the log in `dir` ([] when there is none). A TUI replayed at the
 *  wrong width comes out garbled, so the read window widens until the size
 *  the kept output was written at is in it. */
export function lastScreenSteps(
  dir: string,
  readBytes = LAST_SCREEN_READ_BYTES,
  maxBytes = LAST_SCREEN_MAX_READ_BYTES,
): ScreenStep[] {
  for (let bytes = readBytes; ; bytes *= 2) {
    const { events, complete } = readLogTail(dir, bytes);
    const steps = screenSteps(events);
    const sized = steps.length === 0 || 'cols' in steps[0]!;
    if (sized || complete || bytes >= maxBytes) return steps;
  }
}
