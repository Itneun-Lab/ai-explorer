import { openExternal } from '../openExternal';

/**
 * 링크 열기 확인: the address a click in a terminal wants to open, while the
 * user is asked. OpenLinkModal (mounted once in MainScreen) shows it.
 * The browser's own confirm() is not used: its title is the app's internal
 * name, and every terminal on screen stops drawing while it is open.
 */
export class LinkPromptStore {
  /** null = nothing asked. */
  pending = $state<{ url: string; refocus: () => void } | null>(null);

  ask(url: string, refocus: () => void): void {
    this.pending = { url, refocus };
  }

  /** `giveBack` puts the keyboard back in the terminal: at once, or when the
   *  caller says so (an Esc still held must not reach the CLI). */
  answer(open: boolean, giveBack: (back: () => void) => void = (back) => back()): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (open) openExternal(p.url);
    giveBack(p.refocus);
  }
}

export const linkPromptStore = new LinkPromptStore();
