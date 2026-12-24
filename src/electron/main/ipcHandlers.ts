import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { isAppSender } from './appOrigin';
import type { UpdateCheckResult, UpdateView } from '../shared/updateView';
import { pickFolder } from './pickFolder';
import { isElevated, relaunchElevatedNow } from './launch/elevation';

export interface IpcWiring {
  dispose(): void;
}

export interface IpcHooks {
  /** 작업 완료 알림 as a tray balloon; a click calls `onClick`. */
  notify?: (title: string, content: string, onClick: () => void) => void;
  /** The app's own update; absent in dev and sandbox runs. */
  update?: {
    view(): UpdateView;
    check(): Promise<UpdateCheckResult>;
    /** Restart into the install. False: could not (the app keeps running). */
    install(): boolean;
  } | undefined;
}

/** Longest title / text a renderer may put in a notification. */
const NOTICE_MAX = 300;

/**
 * Register titlebar and app-info IPC handlers, all keyed to `win`. The
 * `close` handler triggers the main window's normal close flow which —
 * thanks to the close handler in mainWindow.ts — hides to tray unless the
 * tray-menu 종료 path set `isQuitting`.
 */
export function registerIpcHandlers(win: BrowserWindow, hooks: IpcHooks = {}): IpcWiring {
  // Only the app page in this window (see appOrigin.ts): a page that ended up
  // in the window some other way, or another window, gets nothing.
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (e, ...args) => {
      if (!isAppSender(e, win)) throw new Error('forbidden');
      return fn(e, ...args);
    });
  };

  handle('titlebar:minimize', () => { if (!win.isDestroyed()) win.minimize(); });
  handle('titlebar:toggleMaximize', () => {
    if (win.isDestroyed()) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle('titlebar:close', () => { if (!win.isDestroyed()) win.close(); });
  handle('titlebar:isMaximized', () => !win.isDestroyed() && win.isMaximized());

  handle('app:getInfo', () => ({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? '',
    nodeVersion: process.versions.node,
    chromeVersion: process.versions.chrome ?? '',
    platform: process.platform,
    arch: process.arch,
    elevated: isElevated(),
  }));

  // 설정 › 관리자 권한으로 실행 › 지금 다시 시작. False when the UAC prompt
  // was declined (or in a dev run) — the app then simply keeps running.
  handle('app:relaunchElevated', () => {
    if (!relaunchElevatedNow(app.getPath('exe'), app.isPackaged)) return false;
    (app as { isQuitting?: boolean }).isQuitting = true;
    app.quit();
    return true;
  });

  handle('app:openExternal', async (_e, url: unknown) => {
    if (typeof url !== 'string') return;
    if (!/^https?:\/\//i.test(url)) return; // refuse non-http(s) schemes
    await shell.openExternal(url);
  });

  // 작업 완료 알림: a tray balloon, which Windows shows under the app's name
  // without a Start-menu AppUserModelID (a web Notification needs one). A
  // click shows the window (tray.ts) and tells the page which tab to show.
  handle('app:notify', (_e, title: unknown, content: unknown, tag: unknown) => {
    if (!hooks.notify || typeof title !== 'string' || typeof content !== 'string' || typeof tag !== 'string') return false;
    if (!content.trim()) return false; // an empty balloon text shows nothing
    hooks.notify(title.slice(0, NOTICE_MAX), content.slice(0, NOTICE_MAX), () => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.webContents.send('app:notification-click', tag.slice(0, NOTICE_MAX));
    });
    return true;
  });

  handle('app:updateState', () => hooks.update?.view() ?? null);
  handle('app:checkUpdate', () => hooks.update?.check() ?? null);
  handle('app:installUpdate', () => hooks.update?.install() ?? false);

  // 폴더 선택: the Windows folder dialog, modal over the main window. Resolves
  // the chosen path, null on cancel, undefined when AIE_NATIVE_FOLDER_PICKER=0
  // (the page then shows its in-app dialog). See pickFolder.ts.
  handle('dialog:pickFolder', (_e, defaultPath: unknown) => {
    if (win.isDestroyed()) return null;
    return pickFolder(defaultPath, {
      showOpenDialog: (options) => dialog.showOpenDialog(win, options),
      env: process.env,
    });
  });

  return {
    dispose: () => {
      ipcMain.removeHandler('dialog:pickFolder');
      ipcMain.removeHandler('titlebar:minimize');
      ipcMain.removeHandler('titlebar:toggleMaximize');
      ipcMain.removeHandler('titlebar:close');
      ipcMain.removeHandler('titlebar:isMaximized');
      ipcMain.removeHandler('app:getInfo');
      ipcMain.removeHandler('app:openExternal');
      ipcMain.removeHandler('app:relaunchElevated');
      ipcMain.removeHandler('app:notify');
      ipcMain.removeHandler('app:updateState');
      ipcMain.removeHandler('app:checkUpdate');
      ipcMain.removeHandler('app:installUpdate');
    },
  };
}
