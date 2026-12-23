/**
 * Pasted file references → path text.
 *
 * Pure helpers for the paste handler (copyPaste.ts): what a `DataTransfer`
 * says about copied files. Not related to the daemon's util/clipboardPaths.ts,
 * which reads the OS clipboard's file-drop list through PowerShell — the page
 * can't, so a same-PC client asks the daemon for it as a last resort.
 */

/**
 * Inspect a `DataTransfer` for file/folder paths the user copied from their
 * desktop shell. Returns one OS-style path per file. Empty if the clipboard
 * doesn't carry file references.
 *
 * Sources, in order of preference:
 *   1. `aiExplorerHost.app.getPathForFile` — the Electron shell's preload
 *      bridge over `webUtils.getPathForFile`. This is the only path source
 *      that works in Electron ≥32 (the old `File.path` augmentation was
 *      removed there). Absent in plain browsers.
 *   2. `text/uri-list` — the standard cross-platform format Windows Explorer
 *      and macOS Finder populate alongside file copies. Browsers rarely fill
 *      it on paste, but keep it for the environments that do.
 */
export function extractPathsFromClipboardData(cd: DataTransfer | null): string[] {
  if (!cd) return [];

  const host = (window as unknown as {
    aiExplorerHost?: { app?: { getPathForFile?(file: File): string } };
  }).aiExplorerHost;
  if (host?.app?.getPathForFile) {
    const fromBridge = Array.from(cd.files ?? [])
      .map((f) => { try { return host.app!.getPathForFile!(f); } catch { return ''; } })
      .filter((value): value is string => !!value);
    if (fromBridge.length > 0) return fromBridge;
  }

  const uriList = cd.getData('text/uri-list');
  if (!uriList) return [];

  return uriList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.startsWith('file://'))
    .map((line) => decodeFileUri(line));
}

export function decodeFileUri(uri: string): string {
  // file:///C:/foo/bar  →  C:\foo\bar     (Windows)
  // file:///home/me/x   →  /home/me/x     (POSIX — backslash conversion is a
  //                                        no-op since there are no slashes
  //                                        after the leading /, kept simple)
  const stripped = uri.replace(/^file:\/+/, '');
  const isWindowsPath = /^[A-Za-z]:/.test(stripped);
  const normalized = isWindowsPath ? stripped.replace(/\//g, '\\') : `/${stripped}`;
  try {
    return decodeURIComponent(normalized);
  } catch {
    return normalized;
  }
}

export function quotePaths(paths: string[]): string {
  return paths.map((path) => `"${path}"`).join(' ');
}
