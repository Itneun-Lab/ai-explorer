/**
 * Installing the page as an app (PWA). Chrome and Edge offer it with a
 * `beforeinstallprompt` event that fires once, early: it is kept here (from
 * main.ts, before the menu exists) until the user taps "앱으로 설치". Installed
 * from Chrome, the app also gets Chrome's notifications.
 */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: InstallPromptEvent | null = null;
/** Installed during this visit (the `appinstalled` event). */
let installedNow = false;
const listeners = new Set<() => void>();

function changed(): void {
  for (const cb of [...listeners]) {
    try { cb(); } catch { /* one listener does not stop the rest */ }
  }
}

export function watchInstall(w: Pick<Window, 'addEventListener'> = window): void {
  w.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // no mini-infobar; the menu offers it
    deferred = e as InstallPromptEvent;
    changed();
  });
  w.addEventListener('appinstalled', () => {
    deferred = null;
    installedNow = true;
    changed();
  });
}

export function canInstall(): boolean {
  return deferred !== null;
}

export function installedThisVisit(): boolean {
  return installedNow;
}

export function onInstallChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Shows the browser's install dialog; true when the user accepted. The event
 *  works once, so it is dropped either way. */
export async function install(): Promise<boolean> {
  const e = deferred;
  if (!e) return false;
  deferred = null;
  changed();
  await e.prompt();
  return (await e.userChoice).outcome === 'accepted';
}

/** Running as the installed app (its own window / home screen icon). */
export function isStandalone(w: Window = window): boolean {
  const nav = w.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true; // iOS home screen
  if (typeof w.matchMedia !== 'function') return false;
  return APP_MODES.some((m) => w.matchMedia(`(display-mode: ${m})`).matches);
}

const APP_MODES = ['standalone', 'window-controls-overlay', 'minimal-ui', 'fullscreen'];

/** Calls `cb` when the page starts or stops running as the app: right after
 *  an install, Chrome and Edge move this very page into the app window.
 *  Returns the teardown. */
export function onStandaloneChange(cb: () => void, w: Window = window): () => void {
  if (typeof w.matchMedia !== 'function') return () => {};
  const lists = APP_MODES.map((m) => w.matchMedia(`(display-mode: ${m})`));
  for (const l of lists) l.addEventListener?.('change', cb);
  return () => { for (const l of lists) l.removeEventListener?.('change', cb); };
}

/**
 * Where a manual install lives when the browser has not offered its install
 * event (it fires at once on a fresh visit, but never once the page is
 * installed, nor in some browsers). Only Chromium browsers (Chrome,
 * Edge, Whale, Samsung) on a secure page install a PWA this way; iOS (any
 * browser) and Firefox get null.
 */
export type InstallPlace = 'pc' | 'android';
export function installPlace(userAgent: string, maxTouchPoints = 0, secure = true): InstallPlace | null {
  if (!secure) return null;
  if (/iPhone|iPod|iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return null;
  if (!/Chrome\/|Chromium\//.test(userAgent)) return null;
  return /Android/.test(userAgent) ? 'android' : 'pc';
}

const CLOSED_KEY = 'aie.installBar.closed';

/** The user closed the install bar on this browser (the ⋯ menu still offers it). */
export function installBarClosed(): boolean {
  try { return localStorage.getItem(CLOSED_KEY) === '1'; } catch { return false; }
}

export function closeInstallBar(): void {
  try { localStorage.setItem(CLOSED_KEY, '1'); } catch { /* private mode: closed for this visit only */ }
}

/** For tests. */
export function resetInstall(): void {
  deferred = null;
  installedNow = false;
  listeners.clear();
}
