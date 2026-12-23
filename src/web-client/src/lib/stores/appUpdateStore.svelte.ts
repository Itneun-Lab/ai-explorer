import type { UpdateCheckResult, UpdateView } from '../../../../electron/shared/updateView';

interface HostUpdate {
  getUpdate?(): Promise<UpdateView | null>;
  checkUpdate?(): Promise<UpdateCheckResult | null>;
  installUpdate?(): Promise<boolean>;
  onUpdate?(cb: (v: UpdateView) => void): () => void;
}

function host(): HostUpdate | undefined {
  return (globalThis as { aiExplorerHost?: { app?: HostUpdate } }).aiExplorerHost?.app;
}

const CLOSED_KEY = 'aie.updateBannerClosed';
const TOLD_KEY = 'aie.updatedToTold';
function stored(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function keep(key: string, v: string): void {
  try { sessionStorage.setItem(key, v); } catch { /* notice only */ }
}

/** The app's own update as the Electron main process sees it. view is null
 *  where there is none to look for (dev and sandbox runs, a browser). */
class AppUpdateStore {
  view = $state<UpdateView | null>(null);
  /** Banner closed for this version and state; shown again at the next start. */
  private closed = $state(stored(CLOSED_KEY));

  private get id(): string { return `${this.view?.version}:${this.view?.phase}`; }

  get bannerShown(): boolean {
    const p = this.view?.phase;
    return (p === 'ready' || p === 'page' || p === 'failed') && this.closed !== this.id;
  }

  closeBanner(): void {
    this.closed = this.id;
    keep(CLOSED_KEY, this.id);
  }

  /** The user asked for updates: show what there is, closed before or not. */
  reopenBanner(): void {
    this.closed = null;
    keep(CLOSED_KEY, '');
  }

  /** `onUpdated`: this is the first start on a new version (told once). */
  async connect(onUpdated: (version: string) => void): Promise<() => void> {
    const h = host();
    if (!h?.getUpdate) return () => {};
    let pushed = false;
    const off = h.onUpdate?.((v) => { pushed = true; this.view = v; });
    try {
      const v = await h.getUpdate();
      if (!pushed) this.view = v;
      if (v?.updatedTo && stored(TOLD_KEY) !== v.updatedTo) {
        keep(TOLD_KEY, v.updatedTo);
        onUpdated(v.updatedTo);
      }
    } catch { /* no banner */ }
    return () => off?.();
  }

  async check(): Promise<UpdateCheckResult | null> {
    return (await host()?.checkUpdate?.()) ?? null;
  }

  /** The app quits and comes back updated. False: it could not. */
  async install(): Promise<boolean> {
    return (await host()?.installUpdate?.()) ?? false;
  }
}

export const appUpdateStore = new AppUpdateStore();
