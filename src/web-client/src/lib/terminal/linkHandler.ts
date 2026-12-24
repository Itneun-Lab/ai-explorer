import type { ILinkHandler } from '@xterm/xterm';
import { linkPromptStore } from '../stores/linkPromptStore.svelte';

/**
 * Clicking a link a CLI printed (OSC 8). xterm's own handler asks, then opens
 * an empty window and points it at the address; the app refuses every window
 * without a web address (appOrigin.ts), so nothing opened after 확인. This one
 * asks in the app (OpenLinkModal) and hands the address to the user's browser.
 *
 * The question stays: the text on screen can differ from where it leads.
 * Other than http(s) xterm doesn't make clickable (allowNonHttpProtocols).
 */
export function createLinkHandler(refocus: () => void): ILinkHandler {
  return {
    activate(_ev, uri) { linkPromptStore.ask(uri, refocus); },
  };
}
