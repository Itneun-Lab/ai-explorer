/**
 * Which page may talk to the app. The window only ever shows the built web
 * client from app://ai-explorer/; the preload bridge, and through it the
 * daemon API that starts processes, must not serve anything else that ends up
 * in the window (a dropped .html file, a link, a pop-up). Kept free of
 * Electron imports so it can be tested in plain Node.
 */

export const APP_SCHEME = 'app';
export const APP_ORIGIN = 'app://ai-explorer';

/** True for the app's own pages only. */
export function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === `${APP_SCHEME}:` && u.host === 'ai-explorer';
  } catch {
    return false;
  }
}

interface SenderLike { id: number }
interface FrameLike { url: string; parent: unknown }
interface WindowLike { isDestroyed(): boolean; webContents: { id: number } }

/** An IPC message from the main window's top frame while it shows the app. */
export function isAppSender(
  e: { sender: SenderLike; senderFrame: FrameLike | null },
  win: WindowLike | null,
): boolean {
  if (!win || win.isDestroyed() || win.webContents.id !== e.sender.id) return false;
  const frame = e.senderFrame;
  return !!frame && frame.parent === null && isAppUrl(frame.url);
}

/** What to do with window.open / a target=_blank link: web pages open in the
 *  user's browser; nothing ever opens as a window inside the app. */
export function windowOpenAction(url: string): { external: string | null } {
  return { external: /^https?:\/\//i.test(url) ? url : null };
}
