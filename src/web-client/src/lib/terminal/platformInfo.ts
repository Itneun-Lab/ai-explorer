/**
 * Windows build number reported by the daemon (`GET /api/health`), fetched
 * once at app boot (MainScreen onMount) before any TerminalInstance is
 * constructed. A plain module-level value rather than a Svelte store — it's
 * static boot-time platform info, not reactive UI state — mirroring
 * instanceRegistry.ts's plain-module pattern for this kind of cross-cutting
 * concern that TerminalInstance (a plain class, not a component) needs to
 * read directly.
 */
let windowsBuild: number | null = null;

export function setWindowsBuild(build: number | null): void {
  windowsBuild = build;
}

export function getWindowsBuild(): number | null {
  return windowsBuild;
}
