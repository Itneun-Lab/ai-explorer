/** Open an http(s) link in the user's browser. In the desktop app a plain
 *  `window.open` would open an Electron window inside the app instead, so
 *  the host's `openExternal` (shell.openExternal) is used when present. */
export function openExternal(url: string): void {
  const host = (globalThis as { aiExplorerHost?: { app?: { openExternal?(u: string): Promise<void> } } })
    .aiExplorerHost?.app;
  if (host?.openExternal) { void host.openExternal(url).catch(() => window.open(url, '_blank', 'noopener')); return; }
  window.open(url, '_blank', 'noopener');
}
