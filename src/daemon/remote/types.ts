/** What Electron main knows and the daemon does not. Absent (node-only daemon, tests): the PC counts as not in use. */
export interface RemoteHost {
  /** Input within 3 minutes and not locked: powerMonitor.getSystemIdleState(180) === 'active'. */
  pcInUse(): boolean;
  /** The main window has focus and is not minimized. */
  windowFocused(): boolean;
}

export const REMOTE_DEFAULT_PORT = 58490;
