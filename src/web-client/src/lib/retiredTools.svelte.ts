/**
 * Tools this install doesn't offer or open: the cmd/PowerShell tab, Cursor
 * and OpenCode, on an install made after the app became AI-only (daemon
 * config `aiOnly`). Empty for everyone who used the app before — every tool,
 * tab and pane of theirs stays as it was. Set from GET /api/settings
 * (settingsStore.load); reactive, so lists built from it follow.
 */
const state = $state<{ tools: readonly string[] }>({ tools: [] });

export function setRetiredTools(tools: readonly string[]): void {
  state.tools = [...tools];
}

export function isRetiredTool(t: string): boolean {
  return state.tools.includes(t);
}
