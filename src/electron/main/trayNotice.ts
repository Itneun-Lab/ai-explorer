import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface TrayNoticeFs {
  exists(path: string): boolean;
  write(path: string): void;
}

const realFs: TrayNoticeFs = {
  exists: (p) => existsSync(p),
  write: (p) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${new Date().toISOString()}\n`, 'utf8');
  },
};

/**
 * Closing the window only hides it to the tray — the CLIs in the tabs keep
 * running. Someone used to a terminal expects closing it to end them, so the
 * first time a close turns into a hide, say so once (a marker file records
 * that it was shown, across restarts and upgrades).
 *
 * Returns the function to call when a close was turned into a hide. The
 * marker is written after `show` so a failed notice isn't recorded as seen.
 */
export function createTrayNotice(markerPath: string, show: () => void, fs: TrayNoticeFs = realFs): () => void {
  let done = (() => { try { return fs.exists(markerPath); } catch { return false; } })();
  return () => {
    if (done) return;
    done = true;
    try { show(); } catch { return; }
    try { fs.write(markerPath); } catch { /* shown for this run anyway */ }
  };
}
