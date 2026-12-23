import { BrowserWindow, Menu, Tray, nativeImage } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TrayWiring {
  /** Disposes the tray (called on quit). */
  dispose(): void;
  /** Balloon from the tray icon: the window was closed but the app (and the
   *  CLIs in its tabs) keeps running here. */
  notifyStillRunning(): void;
  /** Balloon for a finished tab (작업 완료 알림). A click shows the window
   *  and runs `onClick`. The balloon replaces any earlier one. */
  notify(title: string, content: string, onClick: () => void): void;
}

/**
 * Create the system tray icon, hook left-click to toggle the main window,
 * and wire the context menu (창 열기 / 종료). `onQuit` is invoked when the
 * user picks 종료 — caller should set `app.isQuitting = true` and call
 * `app.quit()` inside.
 */
function loadTrayImage(): Electron.NativeImage {
  // Probe candidate paths in order: packaged resources, electron-vite preview
  // (__dirname → build/electron/main → ../../../resources), and the in-tree dev path.
  // Read via fs + createFromBuffer to avoid quirks in createFromPath where
  // the resulting NativeImage sometimes ends up empty with no error.
  const candidates = [
    join(process.resourcesPath, 'tray-icon.png'),
    join(__dirname, '..', '..', '..', 'resources', 'tray-icon.png'),
    join(__dirname, '..', '..', 'resources', 'tray-icon.png'),
    join(process.cwd(), 'resources', 'tray-icon.png'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const img = nativeImage.createFromBuffer(readFileSync(p));
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createEmpty();
}

export function createTray(win: BrowserWindow, onQuit: () => void): TrayWiring {
  const image = loadTrayImage();
  const tray = new Tray(image);
  tray.setToolTip('AI Explorer');

  const showWindow = (): void => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  };

  const toggle = (): void => {
    if (win.isDestroyed()) return;
    if (win.isVisible() && !win.isMinimized()) win.hide();
    else showWindow();
  };

  tray.on('click', toggle);

  const menu = Menu.buildFromTemplate([
    { label: '창 열기', click: showWindow },
    { type: 'separator' },
    { label: '종료', click: onQuit },
  ]);
  tray.setContextMenu(menu);
  // What a click on the current balloon does besides showing the window
  // (the still-running notice has nothing more to do).
  let balloonClick: (() => void) | null = null;
  tray.on('balloon-click', () => {
    showWindow();
    const f = balloonClick;
    balloonClick = null;
    f?.();
  });

  return {
    dispose: () => { try { tray.destroy(); } catch { /* best effort */ } },
    notifyStillRunning: () => {
      balloonClick = null;
      // A tray balloon (shown as a Windows notification) needs no Start-menu
      // AppUserModelID, unlike an Electron Notification from an Inno install.
      tray.displayBalloon({
        iconType: 'info',
        title: 'AI Explorer가 트레이에서 계속 실행 중입니다',
        content: '창을 닫아도 탭의 CLI는 계속 실행됩니다. 완전히 끄려면 트레이 아이콘을 우클릭해 "종료"를 누르세요.',
      });
    },
    notify: (title, content, onClick) => {
      balloonClick = onClick;
      // respectQuietTime: nothing while Focus Assist / quiet hours are on.
      tray.displayBalloon({ iconType: 'info', title, content, respectQuietTime: true });
    },
  };
}
