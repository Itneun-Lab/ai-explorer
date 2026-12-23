/** What the window knows about the app's own update. */
export interface UpdateView {
  /** none: nothing newer known · downloading · ready: downloaded, can be
   *  installed · page: newer, but this copy can't install it itself ·
   *  failed: the last install failed (still downloaded, can be tried again). */
  phase: 'none' | 'downloading' | 'ready' | 'page' | 'failed';
  /** The newer version ('' for none). */
  version: string;
  pageUrl: string;
  /** ready: the next start of the app installs it by itself. */
  onNextStart: boolean;
  /** failed: false when the previous version may not be completely back. */
  restored: boolean;
  /** This start is the first one after an update to this version. */
  updatedTo: string | null;
}

/** Answer of 업데이트 확인. */
export type UpdateCheckResult = 'current' | 'newer' | 'error';
