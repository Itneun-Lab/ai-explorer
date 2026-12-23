/**
 * The CLI the app is installing right now (설정 › CLI 버전 › 업데이트), so no
 * tab of that CLI starts meanwhile. A process started mid-install locks the
 * files npm is replacing, the damage the update guard exists to prevent
 * (util/npmUpdateGuard.ts). One update at a time; the install it covers
 * ends on its own (npm has a 10-minute limit).
 */

let updating: string | null = null;

/** Take the lock for `tool`; false while another update holds it. */
export function beginToolUpdate(tool: string): boolean {
  if (updating !== null) return false;
  updating = tool;
  return true;
}

export function endToolUpdate(tool: string): void {
  if (updating === tool) updating = null;
}

/** The CLI being updated, or null. */
export function toolBeingUpdated(): string | null {
  return updating;
}

/** The CLI being updated if a tab of `tool` running `command` would start
 *  it, else null. The command is what runs (a shell tab can run codex): a
 *  name or a path to its shim (`"C:\npm dir\codex.cmd"`), maybe with
 *  arguments after it. */
export function updateBlocking(tool: string, command?: string | null): string | null {
  if (updating === null) return null;
  const m = /^\s*(?:"([^"]*)"?|(\S+))/.exec(command ?? '');
  const program = m?.[1] ?? m?.[2] ?? '';
  const runs = program.split(/[\\/]/).pop()!.replace(/\.(cmd|exe|bat|com|ps1)$/i, '').toLowerCase();
  return tool === updating || runs === updating ? updating : null;
}
