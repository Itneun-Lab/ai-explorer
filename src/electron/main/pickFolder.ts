import { isAbsolute } from 'node:path';

/** Longest start path a renderer may hand to the folder dialog. */
export const PICK_PATH_MAX = 1024;

/**
 * `AIE_NATIVE_FOLDER_PICKER=0` turns the Windows folder dialog off (automated
 * VM / sandbox runs cannot click a dialog that sits outside the page).
 */
export function nativePickerEnabled(env: NodeJS.ProcessEnv): boolean {
  return env['AIE_NATIVE_FOLDER_PICKER'] !== '0';
}

/** The renderer is untrusted: keep only a plain absolute path of sane length.
 *  Not a UNC / device path (two slashes or backslashes first, as in a network
 *  share or the `?` device prefix): a dialog started there would reach out to
 *  that machine, so it opens at the default instead. */
export function sanitizeDefaultPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const p = value.trim();
  if (!p || p.length > PICK_PATH_MAX || p.includes('\0')) return undefined;
  if (/^[\\/]{2}/.test(p)) return undefined;
  return isAbsolute(p) ? p : undefined;
}

export interface PickFolderDeps {
  /** `dialog.showOpenDialog` bound to the main window as its modal parent. */
  showOpenDialog: (options: { properties: Array<'openDirectory'>; defaultPath?: string }) =>
    Promise<{ canceled: boolean; filePaths: string[] }>;
  env: NodeJS.ProcessEnv;
}

/**
 * Result of the `dialog:pickFolder` IPC call:
 * - a path: the folder that was chosen
 * - `null`: the user cancelled
 * - `undefined`: native picking is switched off — the page shows its own dialog
 */
export type PickFolderResult = string | null | undefined;

/** The dialog that is open now (it is modal, but a second call can still come
 *  in before it shows or from a second window). */
let pending: Promise<PickFolderResult> | null = null;

/**
 * One dialog at a time: a call made while one is open gets the SAME pending
 * promise (the same answer, its own `arg` ignored) — not a second dialog, and
 * not a null the caller would take for "cancelled".
 */
export function pickFolder(arg: unknown, deps: PickFolderDeps): Promise<PickFolderResult> {
  if (!nativePickerEnabled(deps.env)) return Promise.resolve(undefined);
  if (pending) return pending;
  const p = openDialog(arg, deps).finally(() => { if (pending === p) pending = null; });
  pending = p;
  return p;
}

async function openDialog(arg: unknown, deps: PickFolderDeps): Promise<PickFolderResult> {
  const defaultPath = sanitizeDefaultPath(arg);
  const r = await deps.showOpenDialog(
    defaultPath === undefined
      ? { properties: ['openDirectory'] }
      : { properties: ['openDirectory'], defaultPath },
  );
  if (r.canceled) return null;
  const chosen = r.filePaths[0];
  return typeof chosen === 'string' && chosen ? chosen : null;
}
