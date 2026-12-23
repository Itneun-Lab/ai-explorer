/**
 * Desktop notification for terminal bells (BEL, \x07).
 *
 * claude / codex ring the bell when they want attention — task finished,
 * permission prompt waiting. In a tray-resident app the user often isn't
 * looking at the window, so a bell while the window is hidden/unfocused
 * becomes an OS notification. Per-session throttled so a bell storm (some
 * TUIs ring repeatedly) doesn't spam the notification center.
 */
export interface BellNotifierDeps {
  now: () => number;
  /** True when the user isn't looking at the app (window hidden or unfocused). */
  isWindowInactive: () => boolean;
  notify: (body: string) => void;
}

export const BELL_THROTTLE_MS = 5000;

export class BellNotifier {
  private lastBySid = new Map<string, number>();

  constructor(private readonly deps: BellNotifierDeps = realDeps) {}

  /** Returns whether a notification was actually shown (for tests). */
  onBell(sid: string, label: string): boolean {
    if (!this.deps.isWindowInactive()) return false;
    const now = this.deps.now();
    const last = this.lastBySid.get(sid) ?? -Infinity;
    if (now - last < BELL_THROTTLE_MS) return false;
    this.lastBySid.set(sid, now);
    this.deps.notify(`'${label}' 탭이 알림을 보냈습니다`);
    return true;
  }
}

const realDeps: BellNotifierDeps = {
  now: () => Date.now(),
  isWindowInactive: () => document.hidden || !document.hasFocus(),
  notify: (body: string) => {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'default') {
      // Electron grants immediately; browsers may ignore without a user
      // gesture — in that case notifications stay off until granted, and
      // the tab activity dot still covers the signal.
      void Notification.requestPermission();
      return;
    }
    if (Notification.permission !== 'granted') return;
    const n = new Notification('AI Explorer', { body });
    n.onclick = () => { window.focus(); n.close(); };
  },
};
