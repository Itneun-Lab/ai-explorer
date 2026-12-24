/**
 * Folder picking helpers shared by FolderPickerModal: the Electron host's
 * native dialog (when present) and the "last picked folder" start location.
 */

/** `undefined` = native picking is switched off, use the in-app dialog. */
export type HostPickFolder = (defaultPath?: string) => Promise<string | null | undefined>;

/** The preload's `aiExplorerHost.app.pickFolder`, or null (remote web, dev HTTP, tests). */
export function hostPickFolder(): HostPickFolder | null {
  const app = (globalThis as { aiExplorerHost?: { app?: { pickFolder?: HostPickFolder } } })
    .aiExplorerHost?.app;
  const fn = app?.pickFolder;
  return typeof fn === 'function' ? (defaultPath) => fn.call(app, defaultPath) : null;
}

const LAST_KEY = 'aie.lastPickedFolder';

/** Parent folder of `path` (a drive root or "/" is its own parent); '' if none. */
export function parentFolder(path: string): string {
  const t = path.trim();
  if (/^[A-Za-z]:[\\/]*$/.test(t)) return `${t.slice(0, 2)}\\`;
  if (/^[\\/]+$/.test(t)) return t.slice(0, 1);
  const p = t.replace(/[\\/]+$/, '');
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (i < 0) return '';
  if (i === 0) return p.slice(0, 1); // "/foo" -> "/"
  if (/^[A-Za-z]:$/.test(p.slice(0, i))) return p.slice(0, i + 1); // "D:\foo" -> "D:\"
  return p.slice(0, i);
}

export function saveLastPick(path: string): void {
  try { localStorage.setItem(LAST_KEY, path); } catch { /* private mode / quota */ }
}

/** Where to start when no `initial` is given: parent of the last pick, if any. */
export function lastPickParent(): string | undefined {
  try {
    const last = localStorage.getItem(LAST_KEY);
    const parent = last ? parentFolder(last) : '';
    return parent || undefined;
  } catch {
    return undefined;
  }
}

/** `initial` when non-blank, else the last pick's parent, else undefined (OS default). */
export function startFolder(initial: string | undefined): string | undefined {
  const t = initial?.trim();
  return t ? t : lastPickParent();
}
