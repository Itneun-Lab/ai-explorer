import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { ConfigData } from './config/Config.js';
import { Config, retiredTools } from './config/Config.js';
import { SETTINGS } from '../shared/settings.js';
import type { RemoteHost } from './remote/types.js';
import { RemoteWeb } from './remote/RemoteWeb.js';
import { LockFile } from './lifecycle/LockFile.js';
import { startClaudeJsonWatcher } from './lifecycle/ClaudeJsonWatcher.js';
import { backupIfDue, openWithRecovery, type DbRecovery } from './store/dbBackup.js';
import { SessionManager } from './session/SessionManager.js';
import { PtyManager } from './session/PtyManager.js';
import { realPtyFactory } from './session/realPtyFactory.js';
import { createProcessJob } from './session/processJob.js';
import { RestorePlanner } from './lifecycle/RestorePlanner.js';
import { buildServer } from './http/server.js';
import { IdleSuspendMonitor } from './session/IdleSuspendMonitor.js';
import { BackgroundMonitor } from './session/BackgroundMonitor.js';
import { GroupView } from './http/routes/groups.js';
import { DataPathMonitor } from './lifecycle/DataPathMonitor.js';
import { pruneSessionLogs } from './lifecycle/LogRetention.js';
import { refreshPath } from './util/freshPath.js';
import { cachedCliPath, warmCliPath } from './util/cliPath.js';
import { autoUpdateOutdatedClis, cliInstallsBlocked, isAutoUpdateEnabled, type CliUpdateProgress } from './util/cliAutoUpdate.js';
import { CliUpdateNotice, newlyUpdatable, noticeCheckDue, startupUpdatePlan } from './util/cliUpdateNotice.js';
import { effectiveCliFlags } from './config/cliOptions.js';
import { ensureKoreanAssets } from './config/cliLanguage.js';
import { codexReadsHandoff } from './config/handoffStart.js';
import { defaultRulesPaths } from './util/agentRules.js';
import { CliSignalSetup } from './config/cliSignals.js';
import { SignalHub } from './session/signalHub.js';
import { randomUUID } from 'node:crypto';
import { ClaudeNameGate, claudeProjectsDir, claudeRecord, codexRecord, codexSessionsDir } from './session/conversations.js';
import { ConversationTracker } from './session/conversationTracker.js';
import { ContextMonitor } from './session/contextMonitor.js';
import { lastKnownVersion, leaveOutVersions, probeOneVersion, versionAtLeast } from './util/toolVersions.js';
import { leaveOutAvailability } from './util/toolAvailability.js';
import { toolBeingUpdated, updateBlocking } from './util/toolUpdateLock.js';
import { ScheduleStore } from './schedule/ScheduleStore.js';
import { ScheduleService } from './schedule/ScheduleService.js';
import { watchTabRequests } from './schedule/tabRequests.js';
import { createClientConnection, type ClientConnection, type ClientTransport } from './ws/gateway.js';
import type { FastifyInstance } from 'fastify';

const HEARTBEAT_MS = 5000;
const IDLE_SCAN_INTERVAL_MS = 60_000;
const DEFAULT_IDLE_SUSPEND_MINUTES = SETTINGS.idleSuspendMinutes.absent;
const PATH_REFRESH_INTERVAL_MS = 60_000;
const VERSION = '3.0.0-dev.0';

function defaultRoot(): string {
  const appData = process.env['APPDATA'];
  return appData ? join(appData, 'ai-explorer') : join(homedir(), '.config', 'ai-explorer');
}

export interface DaemonStartOptions {
  /** Run the `npm install -g` sweep of outdated AI CLIs at startup.
   *  Default true. Tests and the sandbox must never touch the user's real
   *  global CLIs — a test daemon did exactly that on 2026-11-13 and corrupted
   *  a running codex.exe — so this is also forced off under vitest and by
   *  AIE_NO_CLI_AUTOUPDATE=1. */
  cliAutoUpdate?: boolean;
  /** Called before each CLI install of the startup update — the Electron
   *  host shows an "updating…" splash, since no window exists yet. */
  onCliUpdate?: (u: CliUpdateProgress) => void;
  /** The host's own process ids (Electron: app.getAppMetrics()), shown as
   *  the app's memory in the 실행 중인 세션 panel. */
  appProcessIds?: () => number[];
  /** The host already guarantees one copy (Electron's single-instance lock),
   *  so a lock whose PID runs but whose heartbeat is far off can only be a
   *  reused PID: decide at once instead of waiting a heartbeat to look again
   *  (the window isn't up yet, so that wait is a blank start). */
  singleInstance?: boolean;
  /** What only the Electron host knows (PC in use, window focus) for the
   *  remote web server. Absent (node-only daemon, tests): the PC counts as
   *  not in use. Read on call only; nothing listens. */
  remoteHost?: RemoteHost;
}

function cliAutoUpdateAllowed(opts: DaemonStartOptions): boolean {
  if (opts.cliAutoUpdate === false) return false;
  return !cliInstallsBlocked();
}

export interface DaemonHandle {
  /** Gracefully stop fastify, the heartbeat timer, the claude.json watcher,
   *  and release the lockfile. Idempotent. Never ends the process. */
  shutdown: (signal: string) => Promise<void>;
  /** Live config snapshot. */
  config: ConfigData;
  /** The Fastify instance. Nothing listens: requests are executed with
   *  `server.inject`. */
  server: FastifyInstance;
  /** session.db was broken and replaced at this start; null normally. */
  dbRecovery: DbRecovery | null;
  /** Open a terminal-stream connection. */
  openClient: (transport: ClientTransport) => ClientConnection;
}

export async function startDaemon(opts: DaemonStartOptions = {}): Promise<DaemonHandle> {
  const root = process.env['AI_EXPLORER_ROOT'] ?? defaultRoot();
  const configPath = join(root, 'config.json');
  const lockPath = join(root, 'daemon.lock');
  const dbPath = join(root, 'session.db');
  // The tab-schedule skill's requests (schedule/tabRequests.ts). Next to the
  // DB, not in the data folder: it must not move when that folder does.
  const tabRequestDir = join(root, 'tab-requests');
  const config = Config.bootstrap(configPath);
  // An AI-only install never runs, looks up or updates the CLIs it doesn't
  // have (OpenCode): their version rows stay empty from the first probe on,
  // and they read as not installed.
  leaveOutVersions(retiredTools(config));
  leaveOutAvailability(retiredTools(config));

  // A lock whose PID runs but whose heartbeat is far off gets one more look
  // a heartbeat later: a daemon that just woke from sleep refreshes it, a
  // reused PID never does.
  const lockState = await LockFile.settle(lockPath, opts.singleInstance ? 0 : HEARTBEAT_MS + 1500);
  if (lockState.state === 'alive') {
    throw new Error(`another daemon is alive (pid=${lockState.data.pid})`);
  }
  // Clamped: a heartbeat written before the clock moved back is in the future.
  const dirtyHeartbeatAt =
    lockState.state === 'dirty' && lockState.data ? Math.min(lockState.data.heartbeatAt, Date.now()) : undefined;

  LockFile.acquire(lockPath, { pid: process.pid, version: VERSION });
  const hbTimer = setInterval(() => { try { LockFile.heartbeat(lockPath); } catch { /* */ } }, HEARTBEAT_MS);

  // Keep PATH fresh so a CLI installed after this daemon started (e.g. via
  // winget/npm) becomes resolvable without an app restart — see
  // util/freshPath.ts for why process.env.PATH alone goes stale.
  void refreshPath();
  const pathRefreshTimer = setInterval(() => { void refreshPath(); }, PATH_REFRESH_INTERVAL_MS);
  pathRefreshTimer.unref?.();

  const claudeJsonWatcher = startClaudeJsonWatcher();

  const dbBackupDir = join(root, 'backups', 'db');
  const { store, recovery: dbRecovery } = openWithRecovery(dbPath, dbBackupDir, Date.now());
  // Session logs live in <data folder>\sessions. Each session records the
  // folder it was written to, so changing the data folder (first-run screen
  // or settings) sends new tabs to the new folder at once while older
  // sessions still restore from where their logs are. Rows from before this
  // was recorded were written under the folder we start with.
  const eventRoot = (): string => join(config.dataPath, 'sessions');
  store.backfillLogRoot(eventRoot());
  let idCounter = 0;
  // Whether new claude tabs may start with --session-id (session/conversations.ts).
  // Never a `claude --version` from a test, nor while claude is updating.
  const claudeNames = new ClaudeNameGate({
    known: () => lastKnownVersion('claude'),
    probe: () => probeOneVersion('claude'),
    blocked: () => !!process.env['VITEST'] || toolBeingUpdated() === 'claude',
    atLeast: versionAtLeast,
    now: Date.now,
  });
  // The CLIs' own signals (claude hooks, codex notify, agy title command):
  // aie-signal.exe writes them to this pipe. Opened before any tab starts; a
  // failure only turns the signals off.
  let smForSignals: SessionManager | null = null;
  const signalTrace = process.env['AIE_SIGNAL_TRACE'];
  const signalHub = new SignalHub({
    toolOf: (tab) => smForSignals?.toolOf(tab) ?? null,
    ...(signalTrace ? { trace: (line: string) => appendFileSync(signalTrace, line) } : {}),
  });
  await signalHub.start();
  const cliSignals = new CliSignalSetup({
    root,
    // Read live: the settings route Object.assigns into `config`.
    enabled: () => config.cliSignals !== false,
    pipe: () => signalHub.pipePath,
  });
  let storageMonitor: DataPathMonitor | null = null; // made below, after the tabs' manager
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(realPtyFactory, hooks, createProcessJob),
    eventRoot,
    now: Date.now,
    idGen: () => `sess-${Date.now()}-${++idCounter}`,
    // Read live: the settings route Object.assigns into `config`, so a saved
    // CLI 설정 applies to the next tab without a restart.
    cliFlags: (tool, tab) => effectiveCliFlags(
      tool, config.cliOptions, config.yoloMode, () => ensureKoreanAssets(root),
      (t) => cliSignals.forTool(t)?.flags ?? null,
      tab,
      (replaced) => codexReadsHandoff(defaultRulesPaths(), replaced),
    ),
    signalHub,
    signalEnv: (tool) => cliSignals.forTool(tool)?.env ?? null,
    // Looked up by the routes right before each start (warmCliPath).
    cliPath: (command) => cachedCliPath(command),
    conversations: {
      claudeCanName: () => claudeNames.canName(),
      claudeRecord: (id, cwd) => claudeRecord(id, cwd),
      newId: () => randomUUID(),
    },
    tabRequestDir,
    onLogHealth: (reason) => storageMonitor?.setLogError(reason),
  });
  smForSignals = sm;
  if (dirtyHeartbeatAt !== undefined) sm.bootstrap({ dirtyHeartbeatAt });
  else sm.bootstrap({});

  // After each piece of work, keep the tab's conversation id on the
  // conversation it is really in (/clear, tabs opened before ids).
  const conversationTracker = new ConversationTracker({
    store,
    claudeProjectsDir: () => claudeProjectsDir(),
    codexSessionsDir: () => codexSessionsDir(),
    workInfo: (sid) => sm.workInfo(sid),
    // A tab whose CLI reports its conversation id itself is not guessed at.
    signalled: (sid) => sm.isSignalled(sid),
    onChanged: () => sm.notifySessionsChanged(),
  });
  const stopConversationTracker = sm.onWorkState((sid, info) => conversationTracker.onWork(sid, info));

  // Auto-update outdated AI CLIs now — after bootstrap orphaned every running
  // row (so no PTY is live) and BEFORE the window exists (so no client has
  // restored a session yet). This is the only window where a CLI can update:
  // its binary is locked once running. Every start, best-effort (failures are
  // swallowed); the check is ~1 s and capped, and startup only waits longer
  // while an update actually installs (the host shows a splash meanwhile).
  // A fresh install still in its setup guide hasn't answered "시작 시 CLI 자동
  // 업데이트" yet — don't npm-install anything before it has.
  //
  // CLIs under a non-ASCII folder are left alone until the user has
  // answered the one-time notice (util/cliUpdateNotice.ts): their startup
  // update only began working in 3.5.40.
  const cliUpdateNotice = new CliUpdateNotice();
  const autoUpdateOn = config.onboardingDone !== false && isAutoUpdateEnabled(config.autoUpdateCli);
  const installsAllowed = cliAutoUpdateAllowed(opts);
  const noticeDue = opts.cliAutoUpdate !== false &&
    noticeCheckDue({ autoUpdateOn, seen: config.cliUpdateNoticeSeen, installsAllowed });
  const plan = startupUpdatePlan({ autoUpdateOn, installsAllowed, noticeDue });
  if (plan.check) {
    try {
      const r = await autoUpdateOutdatedClis({
        heldBack: config.cliUpdateHeld ?? {},
        ...(opts.onCliUpdate ? { onInstall: opts.onCliUpdate } : {}),
        ...(plan.leaveAlone ? { leaveAlone: newlyUpdatable } : {}),
        checkOnly: plan.checkOnly,
      });
      if (r.leftAlone.length > 0) {
        cliUpdateNotice.set(r.leftAlone);
        console.error(`[ai-explorer] CLI auto-update: ${r.leftAlone.join(', ')} left alone until the update notice is answered`);
      }
      // Installs blocked: the check was for the notice alone.
      if (!plan.checkOnly) {
        if (!r.ran) console.error('[ai-explorer] CLI auto-update: version check too slow, skipped this start');
        if (r.updated.length > 0) console.error(`[ai-explorer] CLI auto-update: ${r.updated.join(', ')} updated`);
        if (r.failed.length > 0) console.error(`[ai-explorer] CLI auto-update: ${r.failed.join(', ')} failed (ignored)`);
        if (r.skipped.length > 0) console.error(`[ai-explorer] CLI auto-update: ${r.skipped.join(', ')} skipped (running elsewhere, or that couldn't be checked)`);
        if (r.held.length > 0) console.error(`[ai-explorer] CLI auto-update: ${r.held.join(', ')} held back (same version failed within a day)`);
        if (r.ran) {
          try { Object.assign(config, Config.update(configPath, { lastCliAutoUpdateAt: Date.now(), cliUpdateHeld: r.heldNext })); }
          catch { /* persist best-effort */ }
        }
      }
    } catch { /* auto-update never blocks startup */ }
  }

  // "출력 없이 백그라운드에서 실행 중" marks on AI tabs (BackgroundMonitor).
  // Before the idle monitor: a tab with the mark is never idle-suspended.
  const background = new BackgroundMonitor({
    sm,
    running: () => store.listSessions('running'),
    now: Date.now,
  });
  background.start();

  // Context size of claude/codex tabs, read from the CLI's own conversation
  // files (read only) for the label in the tab bar.
  const contextMonitor = new ContextMonitor({
    sm,
    running: () => store.listSessions('running'),
    claudeProjectsDir: () => claudeProjectsDir(),
    codexFile: (id) => conversationTracker.codexFileFor(id),
    agyContext: (id) => sm.agyContext(id),
    now: Date.now,
  });
  contextMonitor.start();

  // 세로탭 그룹: tabs the client has on screen (never idle-suspended).
  const groupView = new GroupView();
  const idleMonitor = new IdleSuspendMonitor({
    store,
    sm,
    now: Date.now,
    isVisible: (id) => groupView.isVisible(id),
    // 세로탭 그룹: the panes' active tabs are off screen (only the view counts).
    panesShown: () => config.screenStyle !== 'groups',
    // 보고 있는 탭도 닫기: only when chosen (notice accepted or the setting).
    visibleStandby: () => config.idleSuspendVisible === true,
    inBackground: (id) => background.has(id),
    // 세션 닫는 방식 확인 후: offer closing in the window's card instead.
    confirmFirst: () => config.idleSuspendMode === 'confirm',
    getConfig: () => ({
      // Default OFF: idle-suspend can kill background processes that run
      // without output, so it's opt-in (the Settings UI confirms when enabling).
      enabled: config.idleSuspendEnabled ?? false,
      minutes: config.idleSuspendMinutes ?? DEFAULT_IDLE_SUSPEND_MINUTES,
    }),
    intervalMs: IDLE_SCAN_INTERVAL_MS,
  });
  idleMonitor.start();
  // 확인 후: a tab offered for closing that starts working loses its offer at once.
  const stopOfferWork = sm.onWorkState((id, info) => idleMonitor.workChanged(id, info?.state ?? null));
  // …and so does one the user types into (the next scan is up to a minute off).
  const stopOfferKeys = sm.onUserKey((id) => idleMonitor.keyTyped(id));

  // Session-log retention. First pass a minute after startup (restores and
  // the CLI auto-update settle first), then daily. Reads the setting live.
  const runLogPrune = (): void => {
    void pruneSessionLogs({
      eventRoot: [eventRoot(), ...store.logRoots()],
      days: config.logRetentionDays ?? SETTINGS.logRetentionDays.absent,
      now: Date.now(),
      getSession: (id) => store.getSession(id),
    }).then((r) => {
      if (r.removed > 0 || r.failed > 0) {
        console.error(`[ai-explorer] log retention: removed ${r.removed} session logs, ${r.failed} locked`);
      }
    }).catch(() => { /* best effort — store closed mid-run on shutdown */ });
  };
  const pruneKickoff = setTimeout(runLogPrune, 60_000);
  pruneKickoff.unref?.();
  const pruneTimer = setInterval(runLogPrune, 24 * 60 * 60 * 1000);
  pruneTimer.unref?.();

  // session.db backup: a few minutes in (a start that fails never replaces a
  // good one), then whenever the last is a day old.
  const runDbBackup = (): void => backupIfDue(store, dbBackupDir, Date.now());
  const backupKickoff = setTimeout(runDbBackup, 3 * 60_000);
  backupKickoff.unref?.();
  const backupTimer = setInterval(runDbBackup, 60 * 60 * 1000);
  backupTimer.unref?.();

  const planner = new RestorePlanner({ store, eventRoot });

  // Data-folder reachability (the data drive once vanished mid-run) — drives
  // the client's warning banner and refuses new tabs while it is gone.
  // Read live: the settings route Object.assigns into `config`. Not probed
  // until the first-run screen confirms the folder — a fresh install's
  // default folder doesn't exist yet and isn't an outage.
  const storage = new DataPathMonitor({
    path: () => config.dataPath,
    enabled: () => config.dataPathConfirmed !== false,
  });
  storageMonitor = storage;
  storage.start();

  // Tab schedules: at a schedule's time, type its prompt into its tab
  // (reopening it on the same conversation when needed). Started after the
  // CLI auto-update above; the first check waits for a client to connect, so
  // the client's own tab restore goes first.
  const schedules = new ScheduleService({
    store: new ScheduleStore(store.handle),
    sessions: store,
    sm,
    records: { claude: (id, cwd) => claudeRecord(id, cwd), codex: (id) => codexRecord(id) },
    // The checks the restore route makes before a start.
    prepareStart: async (tool, command) => {
      await warmCliPath(command);
      if (updateBlocking(tool, command)) return 'CLI 업데이트 중';
      if (!storage.status().ok) return '데이터 폴더에 접근할 수 없음';
      return null;
    },
    win32Input: process.platform === 'win32',
    // A draft untouched for 유휴 탭 자동 종료's minutes (on or off) is cleared by
    // restarting the CLI on the same conversation (user decision 2026-12-12).
    staleDraftMs: () => (config.idleSuspendMinutes ?? DEFAULT_IDLE_SUSPEND_MINUTES) * 60_000,
    inBackground: (id) => background.has(id),
    now: Date.now,
    idGen: () => `sch-${randomUUID()}`,
  });
  schedules.start();
  const stopTabRequests = watchTabRequests(tabRequestDir, {
    tabNonceMatches: (tabId, nonce) => sm.tabNonceMatches(tabId, nonce),
    service: schedules,
  });

  // 원격 웹 (remote/RemoteWeb.ts). Off by default, and off it opens nothing:
  // no remote-web.json, no port, no timer, no subscription. Settings › 원격 웹
  // turns it on and off through /api/remote.
  const remoteWeb = new RemoteWeb({
    root, config, configPath, sm, schedules,
    groups: () => store.listGroups(),
    isVisible: (id) => groupView.isVisible(id),
    ...(opts.remoteHost ? { host: opts.remoteHost } : {}),
    win32Input: process.platform === 'win32',
    now: Date.now,
  });

  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[ai-explorer] received ${signal}, shutting down…`);
    clearInterval(hbTimer);
    clearInterval(pathRefreshTimer);
    idleMonitor.stop();
    stopOfferWork();
    stopOfferKeys();
    background.stop();
    contextMonitor.stop();
    // Before the tabs end: a run under way stays 'waiting' in the log and
    // the next start marks it interrupted.
    schedules.stop();
    // Before the tabs end too (its streams and keys go to them). Saves no
    // setting; about 2 s at most even if a phone's socket hangs.
    await remoteWeb.shutdown();
    stopTabRequests();
    stopConversationTracker();
    storage.stop();
    clearTimeout(pruneKickoff);
    clearInterval(pruneTimer);
    clearTimeout(backupKickoff);
    clearInterval(backupTimer);
    claudeJsonWatcher.stop();
    // Restorable first (--continue on the next start), then end every tab
    // and what it started — a dev server a CLI launched quits with the app,
    // as it would with its tab. The store must still be open for the first.
    store.markRunningAsOrphaned(Date.now());
    sm.endAllForQuit();
    signalHub.stop();
    LockFile.release(lockPath);
    store.close();
    await server.close().catch(() => {});
  };

  const server = buildServer({
    config, sm, planner, store, configPath, storage, groupView, cliUpdateNotice, schedules, remoteWeb,
    standbyOffers: idleMonitor,
    cliSignalsMissing: () => cliSignals.exeMissing(),
    version: VERSION,
    ...(opts.appProcessIds ? { appProcessIds: opts.appProcessIds } : {}),
  });
  // Listens only when turned on in 설정; a failure (port in use, unreadable
  // file) is shown there and never stops the start.
  try { await remoteWeb.init(); } catch { /* init does not throw; belt and braces */ }
  const openClient = (transport: ClientTransport): ClientConnection =>
    createClientConnection({ sm, storage, schedules, background, context: contextMonitor, standbyOffers: idleMonitor }, transport);

  const reportRestoreOffers = (): void => {
    if (dirtyHeartbeatAt === undefined) return;
    // Only a log line: count the rows instead of reading every log, and never
    // let it stop the start (the lock is already held, so a throw here would
    // fail every later start the same way).
    try {
      const offers = store.listSessions('orphaned').length;
      console.error(`[ai-explorer] dirty shutdown detected; ${offers} session(s) available to restore`);
    } catch (err) {
      console.error(`[ai-explorer] dirty shutdown detected; restore count unavailable: ${(err as Error).message}`);
    }
  };

  // Nothing listens, but routes still need fastify's plugin graph booted
  // before the first inject.
  await server.ready();
  console.error(`[ai-explorer] data root: ${config.dataPath}`);
  reportRestoreOffers();
  return { shutdown, config, server, openClient, dbRecovery };
}
