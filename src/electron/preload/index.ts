import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { LaunchArgs } from '../shared/launchArgs';
import type { UpdateCheckResult, UpdateView } from '../shared/updateView';

/**
 * Phase 1 + Phase 4 preload bridge.
 *
 * - `version`: a marker so the renderer can feature-detect "I'm inside Electron".
 * - `onInitArgs(cb)`: subscribe to `app:init-args` IPC messages, which fire on
 *   first launch (with process.argv) and on second-instance (with the new
 *   command line). cb receives a LaunchArgs object. Returns an unsubscribe
 *   function. The right-click "AI Explorer" menu uses this to ask the renderer
 *   to open a tab in <cwd> with <tool>.
 * - `titlebar`: minimize / toggleMaximize / close + maximized-state subscription.
 * - `app`: version info and open-external URL helper.
 *
 * Surface stays narrow: anything reachable here becomes a security boundary
 * we have to defend.
 */
contextBridge.exposeInMainWorld('aiExplorerHost', {
  version: 1,
  onInitArgs(cb: (args: LaunchArgs) => void): () => void {
    const handler = (_e: Electron.IpcRendererEvent, args: LaunchArgs): void => cb(args);
    ipcRenderer.on('app:init-args', handler);
    return () => ipcRenderer.removeListener('app:init-args', handler);
  },
  /** Renderer tells main "I'm mounted and onInitArgs is wired" so any
   *  args queued from second-instance / sendInitialArgs flush now. */
  markReady(): void {
    ipcRenderer.send('app:renderer-ready');
  },

  titlebar: {
    minimize: (): Promise<void> => ipcRenderer.invoke('titlebar:minimize'),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke('titlebar:toggleMaximize'),
    close: (): Promise<void> => ipcRenderer.invoke('titlebar:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('titlebar:isMaximized'),
    onMaximizedChange(cb: (maximized: boolean) => void): () => void {
      const handler = (_e: IpcRendererEvent, max: boolean): void => cb(max);
      ipcRenderer.on('titlebar:maximized', handler);
      return () => ipcRenderer.removeListener('titlebar:maximized', handler);
    },
  },

  /**
   * In-process daemon, reached over IPC (no network port).
   * - request: run one API call (`/api/...`) — same routes as the old HTTP API.
   * - openStream: the terminal stream (old /ws). Opening again replaces the
   *   previous stream; `onMessage` receives raw JSON strings.
   */
  daemon: {
    request: (method: string, url: string, body?: string): Promise<{ status: number; body: string }> =>
      ipcRenderer.invoke('daemon:request', body === undefined ? { method, url } : { method, url, body }),
    openStream(onMessage: (raw: string) => void): { send(raw: string): void; close(): void } {
      ipcRenderer.removeAllListeners('daemon:stream-msg');
      ipcRenderer.on('daemon:stream-msg', (_e: IpcRendererEvent, raw: string) => onMessage(raw));
      ipcRenderer.send('daemon:stream-open');
      return {
        send: (raw: string): void => ipcRenderer.send('daemon:stream-send', raw),
        close: (): void => {
          ipcRenderer.removeAllListeners('daemon:stream-msg');
          ipcRenderer.send('daemon:stream-close');
        },
      };
    },
  },

  app: {
    getInfo: (): Promise<{
      appVersion: string;
      electronVersion: string;
      nodeVersion: string;
      chromeVersion: string;
      platform: NodeJS.Platform;
      arch: string;
      /** Running with admin rights (설정 › 관리자 권한으로 실행). */
      elevated: boolean;
    }> => ipcRenderer.invoke('app:getInfo'),
    /** Relaunch elevated through UAC and quit. Resolves false if declined. */
    relaunchElevated: (): Promise<boolean> => ipcRenderer.invoke('app:relaunchElevated'),
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url),
    /** Windows notification as a tray balloon. Resolves false if not shown. */
    notify: (title: string, content: string, tag: string): Promise<boolean> =>
      ipcRenderer.invoke('app:notify', title, content, tag),
    /** A notification from `notify` was clicked (the window is already shown). */
    onNotificationClick: (cb: (tag: string) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, tag: unknown): void => { if (typeof tag === 'string') cb(tag); };
      ipcRenderer.on('app:notification-click', h);
      return () => { ipcRenderer.removeListener('app:notification-click', h); };
    },
    /** The app's own update. null: this copy doesn't look for one (dev, sandbox). */
    getUpdate: (): Promise<UpdateView | null> => ipcRenderer.invoke('app:updateState'),
    checkUpdate: (): Promise<UpdateCheckResult | null> => ipcRenderer.invoke('app:checkUpdate'),
    /** Restart the app into the install. Resolves false if it couldn't. */
    installUpdate: (): Promise<boolean> => ipcRenderer.invoke('app:installUpdate'),
    onUpdate: (cb: (v: UpdateView) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, v: UpdateView): void => cb(v);
      ipcRenderer.on('app:update-state', h);
      return () => { ipcRenderer.removeListener('app:update-state', h); };
    },
    /**
     * Windows folder dialog (modal over the app window). Resolves the chosen
     * path, null if cancelled, undefined if native picking is switched off
     * (AIE_NATIVE_FOLDER_PICKER=0) — the page then uses its own dialog.
     */
    pickFolder: (defaultPath?: string): Promise<string | null | undefined> =>
      ipcRenderer.invoke('dialog:pickFolder', defaultPath),
    /**
     * Resolve the on-disk path of a File from a paste/drop DataTransfer.
     * Replaces the Chromium `File.path` augmentation that Electron removed
     * in v32 — webUtils is on the sandboxed-preload allowlist, and passing
     * DOM File objects through the contextBridge is the documented pattern.
     * Returns '' for Files not backed by a real file (per webUtils contract).
     */
    getPathForFile: (file: File): string => {
      try { return webUtils.getPathForFile(file); } catch { return ''; }
    },
  },
});
