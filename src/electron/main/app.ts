import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, powerMonitor, screen } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, type DaemonHandle } from '../../daemon/app';
import { createMainWindow, defaultPreloadPath, logRuntimeEvent } from './mainWindow';
import { installAppLog } from './appLog';
import {
  setupSingleInstance,
  sendInitialArgs,
  markRendererReady,
  hasQuitFlag,
  handleExternalLaunch,
} from './launch/singleInstance';
import {
  appRoot, elevationApplies, forwardedArgs, isElevated, isElevatedRelaunch, readConfigFlag, readRunAsAdmin,
  relaunchElevatedIfConfigured, relaunchUnelevatedNow, waitForPredecessor,
} from './launch/elevation';
import { parseArgs } from './launch/argParser';
import { relayDir, watchRelay, writeRelayRequest } from './launch/launchRelay';
import { createTray, type TrayWiring } from './tray.js';
import { createTrayNotice } from './trayNotice.js';
import { registerIpcHandlers, type IpcWiring } from './ipcHandlers.js';
import { registerAppSchemePrivileges, serveWebClient, wireDaemonBridge, APP_ORIGIN, type DaemonBridge } from './daemonBridge.js';
import { createSplash, createUpdateSplash } from './updateSplash.js';
import { installInProgress, isInstalledCopy, prepareInstall, SKIP_UPDATE_FLAG, updateToInstall } from './update/install.js';
import { updateSource } from './update/release.js';
import { UpdateStore } from './update/store.js';
import { Updater } from './update/updater.js';
import { dbRecoveryMessage } from './dbRecoveryMessage.js';
import { isAppSender } from './appOrigin.js';

// Force OS chrome (Windows 11 title bar buttons + caption) to render in dark
// mode regardless of system theme.
nativeTheme.themeSource = 'dark';

// Electron의 기본 애플리케이션 메뉴 제거. frame:false라 메뉴바는 안 보이지만
// 기본 메뉴의 액셀러레이터(Ctrl+M 최소화, Ctrl+W 닫기, Ctrl+R 리로드, F11
// 전체화면)가 렌더러보다 먼저 키를 가로채 터미널 입력을 삼켰고, Alt는
// 보이지 않는 메뉴 모드로 들어가 이후 키 입력마다 시스템음("딩동")을 내며
// 포커스를 뺏었다. 터미널 호스트에선 이 키들 전부 CLI로 가야 한다.
// (F12/Ctrl+Shift+I 개발자 도구는 devTools.ts가 처리: 별도 창, 키보드는 앱에 남김.)
Menu.setApplicationMenu(null);

// Sandbox: AI_EXPLORER_USERDATA isolates the Chromium profile AND the
// single-instance lock (both are keyed to userData), so a dev shell can run
// beside the installed app (scripts/sandbox-electron.ps1 sets it). Must run
// before requestSingleInstanceLock below.
if (process.env['AI_EXPLORER_USERDATA']) {
  app.setPath('userData', process.env['AI_EXPLORER_USERDATA']);
}

// The packaged app has no console: keep what it prints (daemon included) in
// daemon.log beside config.json, so a past incident can be read afterwards.
// First, so the launch and elevation lines below are kept too.
installAppLog(appRoot());

// Chromium's native window-occlusion tracker misdetects visible windows as
// occluded on Windows — notoriously under RDP — and then pauses rAF and
// compositing for a window the user is actively typing into. Field symptom:
// keystrokes reach the PTY but nothing paints until a resize forces a
// recomposite, at which point all buffered echo appears at once. Disabling
// the tracker only affects occlusion detection; real minimize/hide still
// throttles through the normal visibility path.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Tray-managed quit: close events normally hide the window; only a true
// quit (tray menu or system shutdown) sets this flag so the close handler
// in mainWindow.ts lets the close proceed.
(app as { isQuitting?: boolean }).isQuitting = false;

// The UI is served from app://ai-explorer/ and talks to the in-process daemon
// over IPC — no network port. Scheme privileges must be registered before
// the app is ready.
registerAppSchemePrivileges();

/** Developer-only: expose Chrome DevTools Protocol on this port so automated
 *  checks can drive the real renderer (there is no HTTP UI to point a
 *  browser at anymore). Never set in production. */
const DEV_DEBUG_PORT = process.env['AI_EXPLORER_DEBUG_PORT'];
if (DEV_DEBUG_PORT && /^\d{2,5}$/.test(DEV_DEBUG_PORT)) {
  app.commandLine.appendSwitch('remote-debugging-port', DEV_DEBUG_PORT);
  app.commandLine.appendSwitch('remote-allow-origins', '*');
}

let daemon: DaemonHandle | null = null;
let mainWin: BrowserWindow | null = null;
let trayWiring: TrayWiring | null = null;
let ipcWiring: IpcWiring | null = null;
let daemonBridge: DaemonBridge | null = null;
let updater: Updater | null = null;
const getWindow = (): BrowserWindow | null => mainWin;

// Single-instance lock + second-instance handling are both wired by
// setupSingleInstance — it focuses the existing window and forwards the
// second-instance commandLine through `app:init-args` to the renderer
// (right-click context menu uses this to open <cwd> in <tool>).
//
// A copy started through UAC (startup relaunch or the settings "restart
// now" button) waits for its predecessor to release the lock first.
//
// While the app's own update is being installed no copy may run: it would
// hold the files Setup replaces. The install script starts the app at the end.
const updateStore = new UpdateStore();
const autoCheck = (): boolean => readConfigFlag('checkAppUpdate') !== false;
const installing = elevationApplies(app.isPackaged) && installInProgress(updateStore.dir);
if (!installing) waitForPredecessor(process.argv);
const gotLock = !installing && setupSingleInstance(app, getWindow);
const quitFlag = hasQuitFlag(process.argv);
// 설정 › 관리자 권한으로 실행.
// - Another instance is running: our arguments went over the single-instance
//   channel — except into an elevated instance, which Windows (UIPI) keeps
//   from hearing a normal-integrity copy. Leave them in the launch relay.
// - We are the instance: hand off to an elevated copy (UAC). A declined
//   prompt returns false and this copy carries on unelevated.
if (!gotLock && !installing) {
  if (elevationApplies(app.isPackaged) && readRunAsAdmin() && !isElevated()) {
    const { cwd, tool } = parseArgs(process.argv);
    if (quitFlag || cwd || tool) {
      try { writeRelayRequest(relayDir(appRoot()), { cwd, tool, quit: quitFlag }); }
      catch (err) { console.error('[launch-relay] write failed:', err); }
    }
  }
}
// A newer version was downloaded: install it now, before anything is open and
// before the admin copy (the install runs with the user's own rights).
const update = gotLock && !quitFlag && elevationApplies(app.isPackaged) && !isElevatedRelaunch(process.argv)
  ? updateToInstall({ state: updateStore.read(), appVersion: app.getVersion(), argv: process.argv, autoInstall: autoCheck(), elevated: isElevated })
  : null;
const handedOff = gotLock && !update && relaunchElevatedIfConfigured({
  argv: process.argv, launch: parseArgs(process.argv), exe: app.getPath('exe'), packaged: app.isPackaged, quitFlag,
});
if (gotLock && !update && !handedOff && !quitFlag && elevationApplies(app.isPackaged) && isElevated()) {
  // Started right after the lock so an installer `--quit` (10 s budget)
  // lands even before the window exists.
  watchRelay(relayDir(appRoot()), (req) => {
    const argv = req.quit ? ['--quit']
      : [...(req.cwd ? ['--cwd', req.cwd] : []), ...(req.tool ? ['--tool', req.tool] : [])];
    handleExternalLaunch(app, getWindow, argv);
  });
}
if (!gotLock || handedOff) {
  app.exit(0);
} else if (hasQuitFlag(process.argv)) {
  // `--quit` with no running instance to deliver it to: we became the first
  // instance ourselves. Exit before the daemon or any window starts — the
  // installer only wanted a running copy gone, not a fresh one launched.
  app.exit(0);
} else if (update) {
  console.log(`[update] installing ${update.version} over ${app.getVersion()}`);
  const launchArgs = forwardedArgs(parseArgs(process.argv));
  app.on('window-all-closed', () => { /* the exit below decides */ });
  void app.whenReady().then(async () => {
    const splash = createSplash('AI Explorer — 업데이트');
    const step = (phase: string): void => splash.show({
      title: 'AI Explorer 업데이트', detail: `${app.getVersion()} → ${update.version}`, phase, key: 'app',
    });
    if (!(await prepareInstall({ store: updateStore, update, exe: app.getPath('exe'), launchArgs, onStep: step }))) {
      // Nothing was changed, and this version is marked as tried: the next
      // start is an ordinary one.
      app.relaunch({ args: [...launchArgs, SKIP_UPDATE_FLAG] });
    }
    app.exit(0);
  }).catch((err: unknown) => {
    console.error('[update] start failed:', err);
    app.relaunch({ args: [...launchArgs, SKIP_UPDATE_FLAG] });
    app.exit(0);
  });
} else {
  // Marks each run in daemon.log. A copy that only hands its request to the
  // running app exits above without it.
  const admin = elevationApplies(app.isPackaged) && isElevated() ? ', admin' : '';
  console.log(`[ai-explorer] --- AI Explorer ${app.getVersion()}${app.isPackaged ? '' : ' (dev)'} started (pid ${process.pid}${admin})`);

  // Renderer signals it's ready to receive init-args via this IPC.
  ipcMain.on('app:renderer-ready', (e) => { if (isAppSender(e, getWindow())) markRendererReady(getWindow); });

  // Outside the chain so its catch can close it too.
  let splash: ReturnType<typeof createUpdateSplash> | null = null;
  void app.whenReady().then(async () => {
    // In-process daemon; the renderer reaches it over IPC, no port is opened.
    // Electron's before-quit owns teardown.
    // The startup CLI update runs inside startDaemon, before any window —
    // the splash shows only while an install is in progress.
    const updateSplash = createUpdateSplash();
    splash = updateSplash;
    try {
      daemon = await startDaemon({
        singleInstance: true,
        onCliUpdate: (u) => updateSplash.show(u),
        appProcessIds: () => app.getAppMetrics().map((m) => m.pid),
        // Read on call only; no listeners. Runs after app ready (powerMonitor).
        remoteHost: {
          pcInUse: () => powerMonitor.getSystemIdleState(180) === 'active',
          windowFocused: () => {
            const w = mainWin;
            return !!w && !w.isDestroyed() && w.isFocused() && !w.isMinimized();
          },
        },
      });
    } catch (err) {
      updateSplash.close();
      // Without this guard the rejection left a windowless, logless process.
      reportFatalStartup(err);
      app.exit(1);
      return;
    }

    serveWebClient();
    daemonBridge = wireDaemonBridge(daemon, getWindow);
    // Read before the Updater clears it.
    const afterInstall = updateStore.readResult() !== null;
    mainWin = createMainWindow({
      url: `${APP_ORIGIN}/`,
      preloadPath: defaultPreloadPath(),
    });
    // Started by the install script, a hidden process: Windows would leave the
    // window behind the others with a blinking taskbar button.
    if (afterInstall) { mainWin.setAlwaysOnTop(true); mainWin.setAlwaysOnTop(false); }
    updateSplash.close();
    if (daemon.dbRecovery) void dialog.showMessageBox(mainWin, dbRecoveryMessage(daemon.dbRecovery));

    // Forward process.argv after the window exists. If the renderer isn't
    // ready yet, singleInstance.ts buffers the args until markRendererReady.
    sendInitialArgs(getWindow);

    trayWiring = createTray(mainWin, () => {
      (app as { isQuitting?: boolean }).isQuitting = true;
      app.quit();
    });
    // mainWindow.ts turns a close into a hide unless the app is quitting
    // (tray 종료, --quit, logoff) — exactly the case worth one notice. The
    // tray icon's own toggle hides without a close, so it never gets here.
    const trayNotice = createTrayNotice(join(appRoot(), 'tray-notice-shown'), () => trayWiring?.notifyStillRunning());
    mainWin.on('close', () => {
      if (!(app as { isQuitting?: boolean }).isQuitting) trayNotice();
    });
    ipcWiring = registerIpcHandlers(mainWin, {
      notify: (title, content, onClick) => trayWiring?.notify(title, content, onClick),
      update: startUpdater(),
    });

    // 모니터/해상도 변경(RDP 접속 등)으로 창이 모든 디스플레이 밖으로
    // 밀려난 경우(멀티모니터 → 단일화면 등)에만 주 모니터 안으로 되돌린다.
    //
    // 예전엔 최대화 창도 새 workArea에 재맞춤(unmaximize→maximize)했는데,
    // 이게 두 가지 문제를 낳아 제거했다:
    //   - maximize()가 창을 foreground로 activate시켜, 뒤에 있던 창이 튀어
    //     나와 사용자가 다른 앱에 치던 입력을 가로챘다(focus 강탈).
    //   - Windows 최대화 창의 getBounds()는 workArea와 정확히 일치하지 않아
    //     (테두리 오프셋) "일치 시 skip" 가드가 매번 실패, 창을 활성화할
    //     때마다 작아졌다 커지는 리사이즈 들썩임이 났다(v3.4.2 리포트).
    // 최대화 창은 Windows가 해상도 변경 시 자동으로 workArea에 맞춰주므로
    // 우리가 개입할 필요가 없다. setBounds(비최대화 창 복귀)는 창을 activate
    // 하지 않아 focus 강탈이 없다.
    let displayRefreshTimer: NodeJS.Timeout | null = null;
    const refitOnDisplayChange = (): void => {
      if (displayRefreshTimer) clearTimeout(displayRefreshTimer);
      displayRefreshTimer = setTimeout(() => {
        displayRefreshTimer = null;
        const win = getWindow();
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized() || !win.isVisible() || win.isMaximized()) return;
        const b = win.getBounds();
        const visible = screen.getAllDisplays().some((d) => {
          const w = d.workArea;
          return b.x < w.x + w.width && b.x + b.width > w.x
            && b.y < w.y + w.height && b.y + b.height > w.y;
        });
        if (!visible) {
          const wa = screen.getPrimaryDisplay().workArea;
          win.setBounds({
            x: wa.x + 40,
            y: wa.y + 40,
            width: Math.min(b.width, wa.width - 80),
            height: Math.min(b.height, wa.height - 80),
          });
        }
      }, 300);
    };
    screen.on('display-metrics-changed', refitOnDisplayChange);
    screen.on('display-added', refitOnDisplayChange);
    screen.on('display-removed', refitOnDisplayChange);
  }).catch(async (err: unknown) => {
    // A failure after the daemon started (window, tray, IPC) left a process
    // with no window that still holds the single-instance lock: every later
    // launch was handed to it and nothing appeared.
    try { splash?.close(); } catch { /* exiting anyway */ }
    reportFatalStartup(err, 'window');
    const h = daemon;
    daemon = null;
    await h?.shutdown('startup-failed').catch(() => { /* exiting anyway */ });
    app.exit(1);
  });

  app.on('window-all-closed', () => {
    // Do nothing — the tray keeps the app resident on all platforms.
    // Quit is only triggered via the tray context menu or system shutdown.
  });

  app.on('before-quit', async (event) => {
    (app as { isQuitting?: boolean }).isQuitting = true;
    trayWiring?.dispose();
    trayWiring = null;
    updater?.stop();
    ipcWiring?.dispose();
    ipcWiring = null;
    daemonBridge?.dispose();
    daemonBridge = null;
    if (daemon) {
      // Defer actual quit until daemon shutdown resolves — otherwise the
      // process exits with the lockfile still on disk and PTYs leaked.
      event.preventDefault();
      const h = daemon;
      daemon = null;
      // In daemon.log, a run that ends with neither "quit: done" nor a
      // "session-end" line (Windows shutdown, mainWindow.ts) ended abruptly:
      // crash, power loss, blue screen.
      console.log('[ai-explorer] quit: shutting down');
      await h.shutdown('electron-quit').catch((err) => { console.error('[ai-explorer] quit: shutdown failed:', err); });
      console.log('[ai-explorer] quit: done');
      app.exit(0);
    }
  });

  // Last-resort logging for uncaught fastify/PTY exceptions. The daemon's
  // own error handling should keep these rare.
  process.on('uncaughtException', (err) => {
    console.error('[ai-explorer] uncaughtException:', err);
  });

  // A GPU-process crash leaves the renderer alive but compositing nothing —
  // a black window with no render-process-gone event. Chromium restarts the
  // GPU process on its own; a reload afterwards forces a fresh paint.
  app.on('child-process-gone', (_e, details) => {
    if (details.type !== 'GPU') return;
    logRuntimeEvent(`GPU process gone: reason=${details.reason} exitCode=${details.exitCode ?? '?'}`);
    if ((details.reason === 'crashed' || details.reason === 'killed') && mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.reload();
    }
  });
}

/** Looks for new versions of the app: the installed app, or a dev run pointed
 *  at a test server. */
function startUpdater(): { view: () => Updater['view']; check: () => ReturnType<Updater['check']>; install: () => boolean } | undefined {
  const source = updateSource();
  if (!elevationApplies(app.isPackaged) && !source.test) return undefined;
  const u = new Updater({
    store: updateStore,
    source,
    // Chromium's network stack: the system proxy applies.
    fetchFn: (url, init) => net.fetch(url, { ...init, credentials: 'omit' }),
    appVersion: app.getVersion(),
    canInstall: async () => elevationApplies(app.isPackaged) && isInstalledCopy(app.getPath('exe')),
    autoCheck,
    onChange: (v) => {
      const w = getWindow();
      if (w && !w.isDestroyed()) w.webContents.send('app:update-state', v);
    },
  });
  updater = u;
  u.start();
  return { view: () => u.view, check: () => u.check(), install: () => restartToInstall(u) };
}

/** 지금 업데이트: the install happens at the app's start (see updateToInstall),
 *  so restart — without admin rights if this copy has them. */
function restartToInstall(u: Updater): boolean {
  const { phase, version } = u.view;
  if ((phase !== 'ready' && phase !== 'failed') || !elevationApplies(app.isPackaged)) return false;
  updateStore.patch({ requested: version });
  if (!isElevated()) {
    app.relaunch({ args: [] });
  } else if (!relaunchUnelevatedNow(app.getPath('exe'))) {
    updateStore.patch({ requested: undefined });
    return false;
  }
  console.log(`[update] restarting to install ${version}`);
  (app as { isQuitting?: boolean }).isQuitting = true;
  app.quit();
  return true;
}

/** Persist + show a fatal startup error. A packaged GUI exe has no attached
 *  console, so console.error vanishes; write a file the user can find and
 *  pop a native dialog so the failure isn't an invisible windowless process. */
function reportFatalStartup(err: unknown, stage: 'daemon' | 'window' = 'daemon'): void {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const what = stage === 'daemon' ? '데몬을 시작하지 못했습니다' : '창을 여는 중 오류가 나 종료합니다';
  try {
    const root = process.env['APPDATA']
      ? join(process.env['APPDATA'], 'ai-explorer')
      : app.getPath('userData');
    mkdirSync(root, { recursive: true });
    appendFileSync(
      join(root, 'startup-error.log'),
      `[${new Date().toISOString()}] ${stage === 'daemon' ? 'daemon start' : 'window start'} failed:\n${message}\n\n`,
      'utf8',
    );
  } catch { /* logging is best-effort */ }
  try {
    dialog.showErrorBox(
      'AI Explorer — 시작 실패',
      `${what}.\n\n${message}\n\n로그: %APPDATA%\\ai-explorer\\startup-error.log`,
    );
  } catch { /* dialog unavailable — file log still written */ }
}
