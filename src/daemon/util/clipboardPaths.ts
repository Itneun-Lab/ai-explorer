/**
 * Read file paths from the OS clipboard's file-drop list (CF_HDROP on
 * Windows) — the format Explorer fills when the user presses Ctrl+C on
 * files. Lets the SAME-PC browser client paste real paths even though the
 * browser strips them from the DOM File objects (the daemon, being a local
 * process, is allowed what the page is not).
 *
 * Implementation is PowerShell `Get-Clipboard -Format FileDropList` rather
 * than Electron's clipboard module so it behaves identically whether the
 * daemon runs in-process inside Electron or standalone under node
 * (`npm run start`). Non-Windows returns [] — v3 ships Windows-only.
 */
import { spawn } from 'node:child_process';
import { whenOutputDone } from './childOutput.js';
import { windowsPowerShell } from './systemRoot.js';

export interface ClipboardPathsDeps {
  platform: NodeJS.Platform;
  /** Runs the given PowerShell command, resolves stdout. Rejects on spawn/exit failure. */
  runPowershell: (command: string) => Promise<string>;
}

/** `timeoutMs` is for tests (a cold PowerShell on a loaded machine). */
export const realRunPowershell = (command: string, timeoutMs = 5_000): Promise<string> => new Promise((resolve, reject) => {
  const child = spawn(
    windowsPowerShell(),
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let out = '';
  let settled = false;
  const finish = (err: Error | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (err) reject(err);
    else resolve(out);
  };
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* gone */ }
    finish(new Error('powershell timed out'));
  }, timeoutMs);
  // Decoded across reads: a character split between two would garble.
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (text: string) => { out += text; });
  // Not at 'exit': the last copied paths could still be unread.
  whenOutputDone(child, (code) => finish(code === 0 ? null : new Error(`powershell exited ${code}`)));
  child.on('error', (e) => finish(e));
});

export const realDeps: ClipboardPathsDeps = {
  platform: process.platform,
  runPowershell: realRunPowershell,
};

export async function readClipboardFilePaths(
  deps: ClipboardPathsDeps = realDeps,
): Promise<string[]> {
  if (deps.platform !== 'win32') return [];
  try {
    // FileDropList yields FileInfo/DirectoryInfo objects; FullName is the
    // absolute path. Empty clipboard (or text-only clipboard) prints nothing.
    // OutputEncoding must be forced to UTF-8 first or Korean/Unicode path
    // segments arrive as cp949 mojibake on stock Windows consoles.
    const out = await deps.runPowershell(
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '
      + 'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }',
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}
