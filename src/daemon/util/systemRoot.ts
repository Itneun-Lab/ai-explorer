import { homedir } from 'node:os';
import { join } from 'node:path';

/** The Windows folder, for starting system programs by full path (a bare name
 *  is also looked up in the current folder first). `||`, not `??`: an empty
 *  SystemRoot would otherwise turn into a relative path. */
export function systemRoot(): string {
  return process.env['SystemRoot'] || 'C:\\Windows';
}

/** A program in System32 (cmd.exe, where.exe, chcp.com, ...) by full path. */
export function system32(file: string): string {
  return join(systemRoot(), 'System32', file);
}

/** A System32 program as written into a cmd.exe command line: its full path,
 *  or the bare name in the (unseen) case where the path has characters cmd
 *  would act on unquoted. */
export function system32Token(file: string): string {
  const full = system32(file);
  return /[\s"%&^|<>()!]/.test(full) ? file : full;
}

/** Windows PowerShell 5.1, which every supported Windows has, by full path. */
export function windowsPowerShell(): string {
  return join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Where the app's own helper commands (npm, where, node --version) run. Not
 *  the app's current folder: started from Explorer's context menu or a
 *  terminal, that can be a downloaded project, and cmd.exe and npm look in
 *  the current folder first (a planted npm.cmd, a project .npmrc). */
export function helperCwd(): string {
  return homedir();
}
