import { existsSync } from 'node:fs';
import type { UpdateCheckResult, UpdateView } from '../../shared/updateView';
import { downloadInstaller, fetchText, HttpStatusError, removeOldInstallers, type Fetch } from './download';
import { removeBackup } from './install';
import { isNewer, parseRelease, parseSha256, RELEASES_PAGE, type UpdateSource } from './release';
import type { UpdateStore } from './store';

const FIRST_CHECK_MS = 60_000;
const WAKE_MS = 10 * 60_000;
const CHECK_EVERY_MS = 24 * 3600_000;
/** After a check that got no answer. */
const RETRY_MS = 3600_000;

export interface UpdaterDeps {
  store: UpdateStore;
  source: UpdateSource;
  fetchFn: Fetch;
  appVersion: string;
  /** This copy can be replaced by running Setup. Asked once. */
  canInstall: () => Promise<boolean>;
  /** 설정 › 새 버전 확인, read each time. */
  autoCheck: () => boolean;
  onChange: (v: UpdateView) => void;
  now?: () => number;
}

/** Looks for a newer release, downloads it, and says so. Never installs. */
export class Updater {
  private v: UpdateView = {
    phase: 'none', version: '', pageUrl: RELEASES_PAGE, onNextStart: false, restored: true, updatedTo: null,
  };
  private timers: NodeJS.Timeout[] = [];
  private running: Promise<UpdateCheckResult> | null = null;
  private installable: Promise<boolean> | null = null;
  private lastTryAt = 0;
  /** Downloads that failed in a row. */
  private failedDownloads = 0;
  private readonly now: () => number;

  constructor(private readonly d: UpdaterDeps) {
    this.now = d.now ?? Date.now;
    this.readLastRun();
  }

  get view(): UpdateView { return this.v; }

  private set(p: Partial<UpdateView>): void {
    this.v = { ...this.v, ...p };
    this.d.onChange(this.v);
  }

  /** What the last install left: done, failed, or still waiting. */
  private readLastRun(): void {
    const { store, appVersion } = this.d;
    const state = store.read();
    const result = store.readResult();
    const p = state.pending;
    const newer = p !== undefined && isNewer(p.version, appVersion);
    // Told once — unless the previous version could not be put back whole:
    // that stays, with the backup, until a newer version runs.
    if (!result || result.restored || !newer) {
      store.clearResult();
      void removeBackup(store.dir);
    }
    if (result && !result.ok) console.error(`[update] ${result.version} failed at ${result.stage} (exit ${result.exitCode}, restored ${result.restored})`);
    if (!p || !newer) {
      if (result?.ok && result.version === appVersion) this.v = { ...this.v, updatedTo: appVersion };
      if (p) {
        try { store.patch({ pending: undefined, attempted: undefined, requested: undefined }); } catch { /* next time */ }
      }
      void removeOldInstallers(store.dir, null);
      return;
    }
    if (!existsSync(store.installerPath(p.version))) return; // the next check downloads it again
    const failed = result !== null && !result.ok && result.version === p.version;
    this.v = {
      ...this.v,
      phase: failed ? 'failed' : 'ready',
      version: p.version,
      pageUrl: p.pageUrl || RELEASES_PAGE,
      onNextStart: state.attempted !== p.version,
      restored: result?.restored ?? true,
    };
  }

  start(): void {
    const wake = (first: boolean): void => {
      if (!this.d.autoCheck()) return;
      const last = this.d.store.read().lastCheckAt ?? 0;
      const now = this.now();
      // A clock set back leaves a time in the future: count it as long ago.
      const due = last > now || now - last >= CHECK_EVERY_MS;
      // Hourly after a failure (offline), but the installer is large: a
      // download that keeps failing is tried less and less often.
      const wait = Math.min(RETRY_MS * 2 ** Math.max(0, this.failedDownloads - 1), CHECK_EVERY_MS);
      if (!first && (!due || now - this.lastTryAt < wait)) return;
      void this.check();
    };
    const a = setTimeout(() => wake(true), FIRST_CHECK_MS);
    const b = setInterval(() => wake(false), WAKE_MS);
    a.unref?.(); b.unref?.();
    this.timers = [a, b];
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  check(): Promise<UpdateCheckResult> {
    this.running ??= this.run()
      .then((r) => {
        // Only a check that went all the way holds the next one off for a day.
        this.d.store.patch({ lastCheckAt: this.now() });
        this.failedDownloads = 0;
        return r;
      })
      .catch((err: unknown): UpdateCheckResult => {
        console.error('[update] check failed:', err instanceof Error ? err.message : err);
        return 'error';
      })
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<UpdateCheckResult> {
    const { store, source, fetchFn, appVersion } = this.d;
    this.lastTryAt = this.now();
    let json: unknown = null;
    try {
      json = JSON.parse(await fetchText(fetchFn, source, source.apiUrl, { accept: 'application/vnd.github+json' }));
    } catch (err) {
      // No release published (or it was withdrawn).
      if (!(err instanceof HttpStatusError && err.status === 404)) throw err;
    }
    const rel = parseRelease(json, source);
    const state = store.read();
    if (!rel || !isNewer(rel.version, appVersion)) {
      // A version downloaded earlier is no longer offered: don't install it.
      // (A release still being uploaded reads the same; it comes back.)
      if (state.pending) {
        store.patch({ pending: undefined, requested: undefined });
        void removeOldInstallers(store.dir, null);
      }
      this.set({ phase: 'none', version: '', onNextStart: false });
      return 'current';
    }
    const about = { version: rel.version, pageUrl: rel.pageUrl };
    this.installable ??= this.d.canInstall().catch(() => false);
    if (!(await this.installable)) {
      this.set({ ...about, phase: 'page', onNextStart: false });
      return 'newer';
    }
    const sha256 = parseSha256(await fetchText(fetchFn, source, rel.shaUrl, { maxBytes: 4096 }), rel.installerName);
    if (!sha256) throw new Error('.sha256 is not readable');
    const file = store.installerPath(rel.version);
    const same = state.pending?.version === rel.version && state.pending.sha256 === sha256;
    if (same && existsSync(file)) {
      if (this.v.phase !== 'failed') this.set({ ...about, phase: 'ready', onNextStart: state.attempted !== rel.version });
      return 'newer';
    }
    const before = this.v;
    this.set({ ...about, phase: 'downloading', onNextStart: false });
    try {
      await downloadInstaller(fetchFn, source, rel.installerUrl, file, { size: rel.size, sha256 });
    } catch (err) {
      this.failedDownloads++;
      this.set(before);
      throw err;
    }
    // Another file under the same version number deserves another try.
    const attempted = same ? state.attempted : undefined;
    store.patch({ pending: { version: rel.version, sha256, pageUrl: rel.pageUrl }, attempted, requested: undefined });
    void removeOldInstallers(store.dir, file);
    console.log(`[update] ${rel.version} downloaded`);
    this.set({ ...about, phase: 'ready', onNextStart: attempted !== rel.version, restored: true });
    return 'newer';
  }
}
