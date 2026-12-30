/**
 * 작업 완료 알림: the daemon reports when a claude/codex tab finishes or waits
 * for a confirmation (session/workState.ts). Here a finish the user isn't
 * looking at — window unfocused or hidden, or the tab not on screen — keeps
 * its ✓ / ! mark until the tab is seen, and raises a Windows notification
 * (설정 › 작업 완료 알림, default on). In the app that is a tray balloon
 * (main process; a web Notification needs a Start-menu AppUserModelID the
 * installer doesn't set). Clicking it brings the window back, from the tray
 * too, and shows the tab.
 */
import type { ServerWsMsg, SessionRow, WorkInfo } from './api/types';
import { TOOL_LABELS } from './constants';
import { workStateStore, type WorkChange } from './stores/workStateStore.svelte';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { focusTab } from './tabActions';

export const WORK_NOTIFY_THROTTLE_MS = 5000;

/** "3분 12초", "45초", "1시간 5분". */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  if (min < 60) return sec % 60 ? `${min}분 ${sec % 60}초` : `${min}분`;
  const hr = Math.floor(min / 60);
  return min % 60 ? `${hr}시간 ${min % 60}분` : `${hr}시간`;
}

/** A notification: the tab as the title, what happened as the text (never
 *  empty — Windows drops a balloon with no text). */
export interface WorkNotice {
  title: string;
  body: string;
}

export function workNotice(title: string, info: WorkInfo): WorkNotice {
  if (info.state === 'input') return { title, body: '확인을 기다립니다 (승인·선택)' };
  let body = '작업이 끝났습니다';
  if (info.runMs !== undefined) body += ` · ${formatDuration(info.runMs)}`;
  if (info.background) body += ` · 백그라운드 셸 ${info.background}개 실행 중`;
  return { title, body };
}

export function folderName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** "이름 · Claude": the tab's label (or folder) and its CLI. */
export function noticeTitle(s: SessionRow | undefined): string {
  if (!s) return 'AI Explorer';
  return `${s.tabLabel ?? folderName(s.cwd)} · ${TOOL_LABELS[s.tool] ?? s.tool}`;
}

export interface WorkNotifierDeps {
  now: () => number;
  show: (id: string, notice: WorkNotice) => void;
}

/** Per-tab throttle so a CLI that stops and starts in quick bursts doesn't
 *  fill the notification center. */
export class WorkNotifier {
  private lastById = new Map<string, number>();

  constructor(private readonly deps: WorkNotifierDeps) {}

  /** Returns whether a notification was shown (for tests). `urgent` skips
   *  the throttle: a finish that turned out to wait for a confirmation
   *  replaces its "끝났습니다" notice at once. */
  notify(id: string, title: string, info: WorkInfo, urgent = false): boolean {
    const now = this.deps.now();
    if (!urgent && now - (this.lastById.get(id) ?? -Infinity) < WORK_NOTIFY_THROTTLE_MS) return false;
    this.lastById.set(id, now);
    this.deps.show(id, workNotice(title, info));
    return true;
  }

  forget(id: string): void {
    this.lastById.delete(id);
  }
}

type HostApp = {
  notify?: (title: string, content: string, tag: string) => Promise<boolean>;
  onNotificationClick?: (cb: (tag: string) => void) => () => void;
};

function hostApp(): HostApp | undefined {
  return (globalThis as { aiExplorerHost?: { app?: HostApp } }).aiExplorerHost?.app;
}

function showNotice(id: string, n: WorkNotice): void {
  const host = hostApp();
  // In the app: a tray balloon; its click comes back through
  // onNotificationClick (initWorkDone) with the window already shown.
  if (host?.notify) { void host.notify(n.title, n.body, id).catch(() => {}); return; }
  // In a browser (dev sandbox): the web Notification API.
  if (typeof Notification === 'undefined') return;
  const show = (): void => {
    const w = new Notification(n.title, { body: n.body });
    w.onclick = () => { w.close(); window.focus(); showTab(id); };
  };
  if (Notification.permission === 'granted') show();
  else if (Notification.permission === 'default') {
    void Notification.requestPermission().then((p) => { if (p === 'granted') show(); });
  }
}

const realNotifier = new WorkNotifier({ now: () => Date.now(), show: showNotice });

/** The tab's terminal is laid out on screen (not display:none). */
export function isTabOnScreen(id: string): boolean {
  for (const el of document.querySelectorAll<HTMLElement>('[data-term-sid]')) {
    // data-covered: a 세로탭 slot under a maximized one (GroupScreen) — drawn,
    // but dimmed behind it.
    if (el.dataset.termSid === id && el.offsetParent !== null && !el.closest('[data-covered]')) return true;
  }
  return false;
}

/** The user is looking at this tab right now. */
function inView(id: string): boolean {
  return !document.hidden && document.hasFocus() && isTabOnScreen(id);
}

/** What to do with one change — split out for tests. */
export function handleWorkChange(
  c: WorkChange,
  env: {
    inView: (id: string) => boolean;
    notifyEnabled: boolean;
    notify: (id: string, info: WorkInfo, urgent: boolean) => void;
  },
): void {
  if (!c.next) return;
  if (c.next.state !== 'done' && c.next.state !== 'input') return;
  // The reply ended, but what claude started still runs: the teal ring until
  // the daemon says it is finished (the same stop without `unfinished`).
  if (c.next.unfinished) return;
  if (env.inView(c.id)) { workStateStore.markSeen(c.id); return; }
  workStateStore.markUnseen(c.id);
  // The same stop, first read as done, then a prompt was drawn.
  const turnedInput = c.prev?.state === 'done' && c.next.state === 'input' && c.prev.since === c.next.since;
  if (env.notifyEnabled) env.notify(c.id, c.next, turnedInput);
}

function showTab(id: string): void {
  const s = sessionsStore.sessions.find((r) => r.id === id);
  if (s) focusTab(s);
}

/** The tag of 예약 작업 notices; a click on one opens the 예약 panel. */
export const SCHEDULE_NOTICE_TAG = 'schedule';

/** Where a notification click goes, by its tag. */
export function routeNotificationClick(tag: string, to: { tab: (id: string) => void; schedules?: () => void }): void {
  if (tag === SCHEDULE_NOTICE_TAG) to.schedules?.();
  else to.tab(tag);
}

/** A 예약 작업 notice as a Windows notification (설정 › 작업 완료 알림
 *  turns these off too). Its click opens the 예약 panel. */
export function showScheduleNotice(body: string, onClick?: () => void): void {
  if (!settingsStore.workDoneNotify) return;
  const host = hostApp();
  if (host?.notify) { void host.notify('예약 작업', body, SCHEDULE_NOTICE_TAG).catch(() => {}); return; }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const w = new Notification('예약 작업', { body });
  w.onclick = () => { w.close(); window.focus(); onClick?.(); };
}

/** Wire the store to the daemon stream. Returns the teardown. `openSchedules`
 *  opens the 예약 panel (a 예약 작업 notice was clicked). */
export function initWorkDone(
  onGlobal: (h: (msg: ServerWsMsg) => void) => () => void,
  openSchedules?: () => void,
): () => void {
  const off = onGlobal((msg) => {
    if (msg.t !== 'work-state') return;
    for (const c of workStateStore.apply(msg)) {
      if (!c.next) { realNotifier.forget(c.id); continue; }
      handleWorkChange(c, {
        inView,
        notifyEnabled: settingsStore.workDoneNotify,
        notify: (id, info, urgent) => {
          realNotifier.notify(id, noticeTitle(sessionsStore.sessions.find((r) => r.id === id)), info, urgent);
        },
      });
    }
  });
  const offClick = hostApp()?.onNotificationClick?.((tag) => {
    routeNotificationClick(tag, { tab: showTab, ...(openSchedules ? { schedules: openSchedules } : {}) });
  }) ?? ((): void => {});
  // Coming back to the window: what is on screen now counts as seen.
  const seeVisible = (): void => {
    if (document.hidden || !document.hasFocus()) return;
    for (const id of workStateStore.unseenIds()) if (isTabOnScreen(id)) workStateStore.markSeen(id);
  };
  window.addEventListener('focus', seeVisible);
  document.addEventListener('visibilitychange', seeVisible);
  // Layout changes that show a tab without switching to it (a maximized
  // pane restored, a split): caught within a second while marks are up.
  const poll = setInterval(() => { if (workStateStore.unseenIds().length) seeVisible(); }, 1000);
  return () => {
    off();
    offClick();
    clearInterval(poll);
    window.removeEventListener('focus', seeVisible);
    document.removeEventListener('visibilitychange', seeVisible);
  };
}
