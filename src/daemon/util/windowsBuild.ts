import { platform, release } from 'node:os';

export interface WindowsBuildDeps {
  platform: () => string;
  release: () => string;
}

/**
 * Windows build number (e.g. 26200) parsed from `os.release()`, or null on
 * non-Windows hosts / an unparseable release string.
 *
 * Used to configure xterm.js's `windowsPty` option on the client: ConPTY on
 * build >= 21376 emits correct native line-wrap sequences and needs no
 * compensation, but older builds need xterm's reflow-disabled heuristics —
 * without that hint, dragging a multi-line selection across a wrapped row can
 * miss the start of the next line (the wrap boundary xterm assumes doesn't
 * match what ConPTY actually sent).
 */
export function getWindowsBuildNumber(deps: WindowsBuildDeps = { platform, release }): number | null {
  if (deps.platform() !== 'win32') return null;
  const parts = deps.release().split('.');
  const build = Number.parseInt(parts[2] ?? '', 10);
  return Number.isFinite(build) ? build : null;
}
