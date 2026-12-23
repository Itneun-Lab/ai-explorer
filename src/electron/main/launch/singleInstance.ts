import type { App } from 'electron';
import { parseArgs } from './argParser';
import type { LaunchArgs } from '../../shared/launchArgs';

type GetWindow = () => Electron.BrowserWindow | null;

let isRendererReady = false;
const pendingArgs: LaunchArgs[] = [];

function sendArgsIfValid(args: LaunchArgs, getWindow: GetWindow): void {
  if (!args.cwd && !args.tool) return;

  const win = getWindow();
  if (isRendererReady && win) {
    win.webContents.send('app:init-args', args);
  } else {
    pendingArgs.push(args);
  }
}

function showExistingWindow(getWindow: GetWindow): void {
  const win = getWindow();
  if (!win || win.isDestroyed()) return;

  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
}

/** True when a command line contains the `--quit` flag. The installer runs
 *  `AI Explorer.exe --quit` to ask a running instance to shut down cleanly
 *  (daemon shutdown, PTY cleanup, lockfile removal) before copying files.
 *  Windows quoting layers can glue tokens together (`"--quit"` with stray
 *  quotes or spaces), so a token counts when its first word is `--quit`.
 *  A folder or tool value never does: the token after `--cwd`/`--tool`, and
 *  a glued `--cwd <folder> ...` token, are skipped, and a folder given
 *  alone starts with its path — so a folder named "x --quit" opened from
 *  Explorer's menu doesn't shut the running app down. */
export function hasQuitFlag(args: string[]): boolean {
  if (!Array.isArray(args)) return false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (typeof a !== 'string') continue;
    const words = a.replace(/"/g, '').trim().split(/\s+/);
    if (words[0] === '--cwd' || words[0] === '--tool') {
      if (words.length === 1) i += 1; // the value is the next token
      continue;
    }
    if (words[0] === '--quit') return true;
  }
  return false;
}

/** Marks the renderer as ready and flushes any queued launch args. */
export function markRendererReady(getWindow: GetWindow): void {
  isRendererReady = true;
  const win = getWindow();
  if (!win) return;
  while (pendingArgs.length > 0) {
    win.webContents.send('app:init-args', pendingArgs.shift());
  }
}

/**
 * Acquires the single-instance lock.
 * Returns false when another instance already holds the lock (caller should quit).
 * Registers the second-instance handler when the lock is acquired.
 */
export function setupSingleInstance(app: App, getWindow: GetWindow): boolean {
  const gotLock = app.requestSingleInstanceLock();

  if (!gotLock) {
    return false;
  }

  app.on('second-instance', (_event, commandLine) => handleExternalLaunch(app, getWindow, commandLine));

  return true;
}

/** A later launch of the app, delivered either over Electron's
 *  single-instance channel or the admin launch relay (launchRelay.ts). */
export function handleExternalLaunch(app: App, getWindow: GetWindow, commandLine: string[]): void {
  // Installer's graceful-close request. isQuitting must be set BEFORE
  // quit() or the close-to-tray override swallows the window close and
  // the process survives — exactly the hang this flag exists to avoid.
  if (hasQuitFlag(commandLine)) {
    console.log('[LaunchArgs][second-instance] --quit received — shutting down');
    (app as App & { isQuitting?: boolean }).isQuitting = true;
    app.quit();
    return;
  }

  showExistingWindow(getWindow);

  // Small delay for stability (matches v2 behaviour)
  setTimeout(() => {
    console.log('[LaunchArgs][second-instance] commandLine=%j', commandLine);
    const args = parseArgs(commandLine);
    console.log('[LaunchArgs][second-instance] parsed cwd=%s tool=%s', args.cwd ?? 'null', args.tool ?? 'null');
    sendArgsIfValid({ ...args, raw: commandLine }, getWindow);
  }, 150);
}

/** Send the initial launch args from process.argv after window creation. */
export function sendInitialArgs(getWindow: GetWindow): void {
  const args = parseArgs(process.argv);
  console.log('[LaunchArgs][initial] process.argv=%j', process.argv);
  console.log('[LaunchArgs][initial] parsed cwd=%s tool=%s', args.cwd ?? 'null', args.tool ?? 'null');
  sendArgsIfValid({ ...args, raw: process.argv }, getWindow);
}
