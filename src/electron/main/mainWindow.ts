import { app, BrowserWindow, dialog, nativeImage, shell } from 'electron';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAppUrl, windowOpenAction } from './appOrigin';
import { wireDevToolsKeys } from './devTools';
import { createPageErrorLog, RateLimit } from './rendererGuard';

/** Append a line to %APPDATA%\ai-explorer\runtime-error.log — a packaged GUI
 *  exe has no console, so renderer/GPU incidents would otherwise vanish. */
export function logRuntimeEvent(message: string): void {
  try {
    const root = process.env['APPDATA']
      ? join(process.env['APPDATA'], 'ai-explorer')
      : app.getPath('userData');
    appendFileSync(join(root, 'runtime-error.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch { /* logging is best-effort */ }
  console.error(`[ai-explorer] ${message}`);
}

/** Resolve the app icon used in the taskbar and Alt+Tab thumbnail. Probes the
 *  same candidate paths as the tray loader so the asset works in dev
 *  (electron-vite preview) and in packaged builds. Falls back to undefined
 *  so Electron keeps its default icon if the asset is missing. */
function loadAppIcon(): Electron.NativeImage | undefined {
  const candidates = [
    join(process.resourcesPath, 'app-icon.png'),
    join(__dirname, '..', '..', '..', 'resources', 'app-icon.png'),
    join(__dirname, '..', '..', 'resources', 'app-icon.png'),
    join(process.cwd(), 'resources', 'app-icon.png'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const img = nativeImage.createFromBuffer(readFileSync(p));
    if (!img.isEmpty()) return img;
  }
  return undefined;
}

export interface MainWindowOptions {
  url: string;
  preloadPath: string;
}

export function createMainWindow(opts: MainWindowOptions): BrowserWindow {
  const icon = loadAppIcon();
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: '#1e1e1e',
    title: 'AI Explorer',
    frame: false,
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: opts.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // F12 / Ctrl+Shift+I: developer tools in a separate window that leaves the
  // keyboard with the app (devTools.ts says why).
  wireDevToolsKeys(win.webContents, () => new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    title: 'AI Explorer 개발자 도구',
    backgroundColor: '#242424',
    ...(icon ? { icon } : {}),
  }));

  // The window only ever shows the app. A .html or .url file dropped outside
  // a terminal, or a link, would otherwise replace the UI with that page —
  // and the page would keep the preload bridge to the daemon. Web links open
  // in the user's browser instead of a window inside the app.
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    logRuntimeEvent(`blocked navigation away from the app (${url.split(':')[0]}:)`);
  });
  win.webContents.on('will-frame-navigate', (e) => {
    if (isAppUrl(e.url)) return;
    e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    const { external } = windowOpenAction(url);
    if (external) void shell.openExternal(external).catch(() => { /* no browser: nothing to open */ });
    return { action: 'deny' };
  });

  // The web client's beforeunload guard exists to stop accidental tab-closes
  // in external browsers. In the Electron shell it would silently block the
  // X button, so override it.
  win.webContents.on('will-prevent-unload', (e) => e.preventDefault());

  // Crash resilience: a dead renderer otherwise leaves a PERMANENTLY black
  // window — the daemon lives in the main process, so sessions keep running
  // and a reload fully recovers (the web client re-attaches and replays).
  // Observed in the field: window went black mid-use and stayed black until
  // a manual app restart, killing the in-process daemon with it.
  const reloads = new RateLimit(3, 60_000);
  win.webContents.on('render-process-gone', (_e, details) => {
    logRuntimeEvent(`renderer gone: reason=${details.reason} exitCode=${details.exitCode}`);
    if (details.reason === 'clean-exit' || win.isDestroyed()) return;
    if (reloads.allow()) { win.webContents.reload(); return; }
    // It dies again right after each reload: stop the loop and ask.
    logRuntimeEvent('renderer keeps failing; asking before another reload');
    void dialog.showMessageBox(win, {
      type: 'error', title: 'AI Explorer', noLink: true,
      message: '화면이 거듭 종료되어 다시 불러오기를 멈췄습니다.',
      detail: '탭에서 실행 중인 작업은 계속되고 있습니다. "다시 불러오기"를 눌러도 같은 일이 반복되면 앱을 종료한 뒤 다시 켜 주세요.',
      buttons: ['다시 불러오기', '앱 종료'], defaultId: 0, cancelId: 0,
    }).then(({ response }) => {
      if (response === 1) { (app as { isQuitting?: boolean }).isQuitting = true; app.quit(); return; }
      reloads.reset();
      if (!win.isDestroyed()) win.webContents.reload();
    });
  });

  const pageError = createPageErrorLog((line) => console.error(line));
  win.webContents.on('console-message', (e) => pageError(e.level, e.message, e.sourceId, e.lineNumber));

  // OS logoff/shutdown and the installer's Restart Manager close request
  // both arrive as WM_(QUERY)ENDSESSION rather than a normal close. Without
  // this, the close-to-tray override below leaves the process alive and the
  // installer hangs at "closing applications" until the user quits manually.
  win.on('session-end', (e) => {
    // On Windows before-quit may not run for a shutdown, so daemon.log gets
    // its own line here: an OS shutdown is not an abrupt end.
    console.log(`[ai-explorer] session-end: Windows is ending the session (${e.reasons?.join(', ') || 'unknown'})`);
    (app as { isQuitting?: boolean }).isQuitting = true;
    app.quit();
  });

  // Close = hide to tray unless the app is actually quitting (tray menu's
  // 종료 or before-quit). The tray owns the real exit path.
  win.on('close', (e) => {
    if (!(app as { isQuitting?: boolean }).isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });

  // Renderer needs to flip the maximize/restore icon in the titlebar.
  win.on('maximize', () => win.webContents.send('titlebar:maximized', true));
  win.on('unmaximize', () => win.webContents.send('titlebar:maximized', false));

  void win.loadURL(opts.url);
  return win;
}

export function defaultPreloadPath(): string {
  return join(__dirname, '..', 'preload', 'index.cjs');
}
