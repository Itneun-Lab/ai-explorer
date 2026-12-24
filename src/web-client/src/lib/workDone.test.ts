import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatDuration, handleWorkChange, isTabOnScreen, noticeTitle, routeNotificationClick, SCHEDULE_NOTICE_TAG, WorkNotifier, WORK_NOTIFY_THROTTLE_MS, workNotice,
} from './workDone';
import { unfinishedMark } from './backgroundText';
import { workStateStore } from './stores/workStateStore.svelte';
import type { SessionRow, WorkInfo } from './api/types';

describe('routeNotificationClick', () => {
  it('a 예약 작업 notice opens the panel; any other shows its tab', () => {
    const tab = vi.fn();
    const schedules = vi.fn();
    routeNotificationClick(SCHEDULE_NOTICE_TAG, { tab, schedules });
    routeNotificationClick('sess-1', { tab, schedules });
    expect(schedules).toHaveBeenCalledTimes(1);
    expect(tab).toHaveBeenCalledWith('sess-1');
    expect(tab).toHaveBeenCalledTimes(1);
  });
});

describe('formatDuration', () => {
  it('reads in Korean units', () => {
    expect(formatDuration(0)).toBe('0초');
    expect(formatDuration(45_000)).toBe('45초');
    expect(formatDuration(60_000)).toBe('1분');
    expect(formatDuration(192_000)).toBe('3분 12초');
    expect(formatDuration(3_600_000)).toBe('1시간');
    expect(formatDuration(3_900_000)).toBe('1시간 5분');
  });
});

describe('workNotice', () => {
  it('says how long it ran and what is still running', () => {
    expect(workNotice('api · Claude', { state: 'done', since: 0, runMs: 192_000 }))
      .toEqual({ title: 'api · Claude', body: '작업이 끝났습니다 · 3분 12초' });
    expect(workNotice('t', { state: 'done', since: 0, runMs: 5000, background: 2 }).body)
      .toBe('작업이 끝났습니다 · 5초 · 백그라운드 셸 2개 실행 중');
    expect(workNotice('t', { state: 'done', since: 0 }).body).toBe('작업이 끝났습니다');
    expect(workNotice('t', { state: 'input', since: 0, runMs: 5000 }).body).toBe('확인을 기다립니다 (승인·선택)');
  });
});

describe('noticeTitle', () => {
  it('names the tab (label, else folder) and its CLI', () => {
    expect(noticeTitle({ tabLabel: '이름', cwd: 'D:\\a\\b', tool: 'claude' } as SessionRow)).toBe('이름 · Claude');
    expect(noticeTitle({ cwd: 'D:\\work\\proj\\', tool: 'codex' } as SessionRow)).toBe('proj · Codex');
    expect(noticeTitle(undefined)).toBe('AI Explorer');
  });
});

describe('WorkNotifier', () => {
  it('shows at most one notice per tab within the throttle window', () => {
    let now = 1000;
    const shown: string[] = [];
    const n = new WorkNotifier({ now: () => now, show: (id, notice) => shown.push(`${id}:${notice.title}`) });
    const info: WorkInfo = { state: 'done', since: 0, runMs: 4000 };
    expect(n.notify('a', 'A', info)).toBe(true);
    now += WORK_NOTIFY_THROTTLE_MS - 1;
    expect(n.notify('a', 'A', info)).toBe(false);
    expect(n.notify('b', 'B', info)).toBe(true);
    now += 1;
    expect(n.notify('a', 'A', info)).toBe(true);
    expect(shown).toEqual(['a:A', 'b:B', 'a:A']);
  });

  it('lets an urgent notice through the throttle', () => {
    const n = new WorkNotifier({ now: () => 0, show: () => {} });
    n.notify('a', 'A', { state: 'done', since: 0 });
    expect(n.notify('a', 'A', { state: 'input', since: 0 })).toBe(false);
    expect(n.notify('a', 'A', { state: 'input', since: 0 }, true)).toBe(true);
  });

  it('starts fresh for a tab it forgot', () => {
    const n = new WorkNotifier({ now: () => 0, show: () => {} });
    const info: WorkInfo = { state: 'done', since: 0 };
    n.notify('a', 'A', info);
    n.forget('a');
    expect(n.notify('a', 'A', info)).toBe(true);
  });
});

describe('handleWorkChange', () => {
  beforeEach(() => {
    workStateStore.apply({ full: true, items: [] });
  });

  const done: WorkInfo = { state: 'done', since: 5, runMs: 4000 };

  it('marks an unseen finish and notifies', () => {
    workStateStore.apply({ items: [{ id: 'a', ...done }] });
    const notify = vi.fn();
    handleWorkChange({ id: 'a', prev: null, next: done }, { inView: () => false, notifyEnabled: true, notify });
    expect(workStateStore.mark('a')).toBe('done');
    expect(notify).toHaveBeenCalledWith('a', done, false);
  });

  it('marks a done that turned into input as urgent', () => {
    const input: WorkInfo = { state: 'input', since: 5, runMs: 4000 };
    workStateStore.apply({ items: [{ id: 'a', ...input }] });
    const notify = vi.fn();
    handleWorkChange({ id: 'a', prev: done, next: input }, { inView: () => false, notifyEnabled: true, notify });
    expect(notify).toHaveBeenCalledWith('a', input, true);
    // A new stop that waits for input is not the same notice.
    handleWorkChange({ id: 'a', prev: done, next: { ...input, since: 99 } }, { inView: () => false, notifyEnabled: true, notify });
    expect(notify).toHaveBeenLastCalledWith('a', { ...input, since: 99 }, false);
  });

  it('does not mark or notify a tab the user is looking at', () => {
    workStateStore.apply({ items: [{ id: 'a', ...done }] });
    const notify = vi.fn();
    handleWorkChange({ id: 'a', prev: null, next: done }, { inView: () => true, notifyEnabled: true, notify });
    expect(workStateStore.mark('a')).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the mark but stays quiet when notifications are off', () => {
    workStateStore.apply({ items: [{ id: 'a', ...done }] });
    const notify = vi.fn();
    handleWorkChange({ id: 'a', prev: null, next: done }, { inView: () => false, notifyEnabled: false, notify });
    expect(workStateStore.mark('a')).toBe('done');
    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores working and idle', () => {
    const notify = vi.fn();
    handleWorkChange({ id: 'a', prev: null, next: { state: 'working', since: 1 } }, { inView: () => false, notifyEnabled: true, notify });
    handleWorkChange({ id: 'a', prev: null, next: { state: 'idle', since: 1 } }, { inView: () => false, notifyEnabled: true, notify });
    handleWorkChange({ id: 'a', prev: null, next: null }, { inView: () => false, notifyEnabled: true, notify });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('isTabOnScreen', () => {
  /** jsdom lays nothing out: offsetParent is always null there. */
  function term(id: string, laidOut: boolean, covered = false): HTMLElement {
    const cell = document.createElement('div');
    if (covered) cell.setAttribute('data-covered', '');
    const el = document.createElement('div');
    el.dataset.termSid = id;
    Object.defineProperty(el, 'offsetParent', { get: () => (laidOut ? document.body : null) });
    cell.appendChild(el);
    document.body.appendChild(cell);
    return cell;
  }
  beforeEach(() => { document.body.innerHTML = ''; });

  it('a laid-out terminal is on screen; a display:none one is not', () => {
    term('a', true);
    term('b', false);
    expect(isTabOnScreen('a')).toBe(true);
    expect(isTabOnScreen('b')).toBe(false);
    expect(isTabOnScreen('c')).toBe(false);
  });

  it('a 세로탭 slot dimmed under a maximized one is not on screen', () => {
    term('a', true, true);
    expect(isTabOnScreen('a')).toBe(false);
  });
});

describe('an unfinished claude stop', () => {
  const left: WorkInfo = { state: 'done', since: 5, runMs: 4000, background: 1, unfinished: true };
  const env = (notify: () => void, inView = false) => ({ inView: () => inView, notifyEnabled: true, notify });

  it('makes no mark and no notice, but the ring at once; the finish makes both', () => {
    workStateStore.apply({ full: true, items: [] });
    const notify = vi.fn();
    for (const c of workStateStore.apply({ items: [{ id: 'a', ...left }] })) handleWorkChange(c, env(notify));
    expect(workStateStore.mark('a')).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(unfinishedMark(workStateStore.get('a'))).toEqual({ names: [], shells: 1 });

    const finished: WorkInfo = { state: 'done', since: 5, runMs: 4000 };
    for (const c of workStateStore.apply({ items: [{ id: 'a', ...finished }] })) handleWorkChange(c, env(notify));
    expect(workStateStore.mark('a')).toBe('done');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('a', finished, false);
    expect(unfinishedMark(workStateStore.get('a'))).toBeNull();
  });
});
