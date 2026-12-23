import type { ToolVersionInfo } from './toolVersions.js';

/**
 * One-time notice: the startup update now covers npm CLIs installed under a
 * folder with non-ASCII characters (a Korean user name).
 *
 * Before 3.5.40 where.exe's answer for such a CLI came back garbled (it
 * prints in the console code page), so an npm install there read as "not
 * npm's": no 업데이트 button and no startup update. Fixed in 3.5.40, which
 * means the startup update — on unless switched off — would start
 * installing for those users on its own. So until they have answered the
 * notice once (config.cliUpdateNoticeSeen), those CLIs are left alone at
 * start and the window says what changed and asks.
 */

/** A CLI whose startup update the 3.5.40 fix turned on: npm's copy, at a
 *  path with a character outside ASCII. */
export function newlyUpdatable(v: ToolVersionInfo): boolean {
  return v.managed === 'npm' && v.path !== null && /[^\x00-\x7F]/.test(v.path);
}

/** Whether this start checks versions for the notice: the startup update is
 *  on, the notice not yet answered, and this is not a test run. Under
 *  AIE_NO_CLI_AUTOUPDATE=1 (no installs) it still needs AIE_CLI_NOTICE_CHECK=1
 *  — the check runs each CLI's --version, which the sandboxes must not do
 *  unasked; the VM tests set it. */
export function noticeCheckDue(o: {
  autoUpdateOn: boolean;
  seen: boolean | undefined;
  installsAllowed: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = o.env ?? process.env;
  if (!o.autoUpdateOn || o.seen === true || env['VITEST']) return false;
  return o.installsAllowed || env['AIE_CLI_NOTICE_CHECK'] === '1';
}

/** What the startup update does this start: nothing; or check versions,
 *  leaving the notice's CLIs alone when it is due, and installing only
 *  where installs are allowed (else the check is for the notice alone and
 *  nothing about it is saved). */
export type StartupUpdatePlan =
  | { check: false }
  | { check: true; leaveAlone: boolean; checkOnly: boolean };

export function startupUpdatePlan(o: {
  autoUpdateOn: boolean;
  installsAllowed: boolean;
  noticeDue: boolean;
}): StartupUpdatePlan {
  if (!o.autoUpdateOn || !(o.installsAllowed || o.noticeDue)) return { check: false };
  return { check: true, leaveAlone: o.noticeDue, checkOnly: !o.installsAllowed };
}

/** The notice for this start: the CLIs left alone, until answered. */
export class CliUpdateNotice {
  private tools: string[] = [];

  set(tools: string[]): void { this.tools = [...tools]; }

  /** null when there is nothing to say (none affected, or answered). */
  get(): { tools: string[] } | null {
    return this.tools.length > 0 ? { tools: [...this.tools] } : null;
  }

  clear(): void { this.tools = []; }
}
