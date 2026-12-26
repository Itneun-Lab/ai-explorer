import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { normalize } from 'node:path';
import type { MetadataStore } from '../store/MetadataStore.js';
import { EventLog } from '../store/EventLog.js';
import type { Clock, SessionEvent, SessionRow } from '../types/session.js';
import { CONVERSATION_ID, resolveShell } from './shellResolver.js';
import { managesOwnSession } from './conversations.js';
import { planConversation, type ConversationPlan } from './conversationPlan.js';
import { TabRestorer } from './tabRestore.js';
import { cleanTabModel, type TabLaunch } from './tabModel.js';
import type { TabModel } from '../../shared/tabModel.js';
import type { ClaudeNewConversation } from '../../shared/api.js';
import { ExitHandling } from './exitHandling.js';
import {
  WORK_TOOLS, type ConversationDeps, type CreateRequest, type ReplaceOrigin,
} from './sessionTypes.js';
import { PtyManager, type PtyManagerHooks } from './PtyManager.js';
import { BatchJobInterceptor } from './BatchJobInterceptor.js';
import { OutputActivity, isPokeInput } from './outputActivity.js';
import { WorkStateTracker, type WorkInfo } from './workState.js';
import type { CliSignal, SignalHub } from './signalHub.js';
import { SignalIntake } from './signalIntake.js';
import { AgyTaskTracker } from './agyTasks.js';
import type { ScreenStep } from './lastScreen.js';
import { openFolder as osOpenFolder } from '../util/openFolder.js';
import { ProcessWatch } from './processWatch.js';
import { ComposerInput } from './composerInput.js';
import { PromptDelivery, type DeliverResult } from './promptDelivery.js';
import { LiveTab, TabRegistry, type CliState } from './liveTab.js';
import { TabEvents, type EventListener } from './tabEvents.js';
import { TabLogFiles } from './tabLogFiles.js';
import { TabTeardown } from './tabTeardown.js';
import { MutationBus } from './mutationBus.js';
import { LastSeenWriter } from './lastSeen.js';

export type { ConversationDeps, CreateRequest, ReplaceOrigin, EventListener, CliState, DeliverResult };

export interface SessionManagerDeps {
  store: MetadataStore;
  makePtyManager: (hooks: PtyManagerHooks) => PtyManager;
  /** Root directory for NEW sessions' event logs. A function is read per
   *  tab, so a data folder changed in settings applies to the next tab. An
   *  existing session keeps the folder recorded with it (log_root). */
  eventRoot: string | (() => string);
  now: Clock;
  idGen: () => string;
  /** A live tab's log cannot be written (the error code), or all can again
   *  (null). */
  onLogHealth?: (reason: string | null) => void;
  /** Per-CLI launch flags from Settings › CLI 설정 (see config/cliOptions.ts).
   *  When provided it is authoritative and the request's `yoloMode` is
   *  ignored; tests and older callers omit it and keep passing yoloMode.
   *  `tab` (its model, effort, command) is given only where a tab starts
   *  (create): the flags it adds change neither the conversation plan nor
   *  the checks that ask for `tool` alone. */
  cliFlags?: (tool: string, tab?: TabLaunch) => { yolo: boolean; extraFlags: string };
  /** Full path to start a CLI by, from the lookup the routes run before a
   *  start (util/cliPath.ts), or null to start the bare name. Omitted in
   *  tests: bare names. */
  cliPath?: (command: string) => string | null;
  /** Work-done detection (tests inject one with a manual clock). */
  workState?: WorkStateTracker;
  conversations?: ConversationDeps;
  /** pid → executable name of the running ones (processJob.readProcessNames);
   *  null where unsupported. Tests inject one. */
  processNames?: (pids: readonly number[]) => Map<number, string> | null;
  /** Test seam: ProcessWatchHost.serverTrees. */
  serverTrees?: (pids: readonly number[]) => number | null;
  /** Tab schedules' request folder (schedule/tabRequests.ts). When set, each
   *  claude/codex tab gets AIE_TAB_ID, AIE_TAB_NONCE and AIE_REQUEST_DIR so a
   *  skill run inside it can reach the app. Omitted in tests: no variables. */
  tabRequestDir?: string;
  /** CLI status signals (signalHub.ts, config/cliSignals.ts). `signalHub`
   *  delivers what the CLIs report; `signalEnv(tool)` is what a new tab of
   *  that tool gets in its environment (AIE_SIGNAL_PIPE, AIE_SIGNAL_CHAIN), or
   *  null when the setting is off for it. Omitted in tests: no signals. */
  signalHub?: SignalHub;
  signalEnv?: (tool: string) => Record<string, string> | null;
}

/** 탭 메모 length limit (the client's popup caps typing at the same number). */
export const TAB_NOTE_MAX = 2000;

export class SessionManager {
  private readonly store: MetadataStore;
  private readonly ptyManager: PtyManager;
  /** The tabs that run now, one LiveTab each (liveTab.ts). */
  private readonly registry = new TabRegistry();
  /** A tab's events: its log, its listeners, the log warning (tabEvents.ts). */
  private readonly events: TabEvents;
  private readonly logFiles: TabLogFiles;
  private readonly lastSeen: LastSeenWriter;
  /** "출력 중" for the session panel (work output only, memory only). */
  private readonly activity = new OutputActivity();
  /** "작업 중 / 완료 / 확인 필요" for claude and codex tabs (memory only). */
  private readonly work: WorkStateTracker;
  /** agy tabs' running commands, as their footer reports them (memory only). */
  private readonly agyTasks = new AgyTaskTracker();
  /** What the CLIs report about themselves (signalIntake.ts). */
  private readonly signals: SignalIntake;
  /** What a tab has running besides its CLI (processWatch.ts). */
  private readonly processes: ProcessWatch;
  /** Fires whenever the SessionRow set changes (create/kill/rename/move/restore/exit). */
  private readonly mutations = new MutationBus();
  /** Restoring, restarting and reopening a tab (tabRestore.ts). */
  private readonly restorer: TabRestorer;
  /** A tab's end and recording it in the database (exitHandling.ts). */
  private readonly exits: ExitHandling;
  /** Everything a tab leaves behind, forgotten in one place (tabTeardown.ts). */
  private readonly teardown: TabTeardown;
  /** The user's keys and what is probably in the composer (composerInput.ts). */
  private readonly input: ComposerInput;
  /** Typing a scheduled prompt into a tab (promptDelivery.ts). */
  private readonly delivery: PromptDelivery;

  constructor(private readonly deps: SessionManagerDeps) {
    this.events = new TabEvents(deps.onLogHealth);
    this.store = deps.store;
    this.work = deps.workState ?? new WorkStateTracker({
      now: deps.now,
      // 'ended' too: the list may lag, and BackgroundMonitor finishes it soon.
      // Can't tell (null): finished, as a server could hold it for good.
      shellsRun: (id, shells) => {
        const left = this.processes.shellsLeft(id, shells);
        return left === 'running' || left === 'ended';
      },
    });
    this.logFiles = new TabLogFiles({
      store: deps.store,
      eventRoot: deps.eventRoot,
      liveLog: (id) => this.registry.held(id)?.log,
    });
    this.lastSeen = new LastSeenWriter(deps.store);
    this.teardown = new TabTeardown({
      registry: this.registry,
      events: this.events,
      work: this.work,
      activity: this.activity,
      agyTasks: this.agyTasks,
      signalHub: deps.signalHub,
    });
    this.exits = new ExitHandling({
      store: deps.store,
      now: () => this.deps.now(),
      sessionOfPty: (ptyId) => this.registry.sidOfPty(ptyId),
      releaseTab: (sid, _ptyId, code) => this.releaseTab(sid, code),
      emitMutation: () => this.emitMutation(),
    });
    this.restorer = new TabRestorer({
      store: deps.store,
      now: () => this.deps.now(),
      conversations: deps.conversations,
      extraFlags: (tool) => this.deps.cliFlags?.(tool)?.extraFlags ?? '',
      create: (req, keep) => this.create(req, keep),
      suspend: (id, reason) => this.suspend(id, reason),
      conversationOf: (row) => this.conversationOf(row),
      holdMutations: (fn) => this.mutations.hold(fn),
      emitMutation: () => this.emitMutation(),
    });
    // Hooks are intentionally stubs in Task 7; Task 8 fills them in.
    this.ptyManager = deps.makePtyManager({
      onData: (ptyId, data) => this.onPtyData(ptyId, data),
      onExit: (ptyId, code) => this.exits.onPtyExit(ptyId, code),
    });
    this.input = new ComposerInput({
      now: deps.now,
      work: this.work,
      held: (id) => this.registry.held(id),
    });
    this.delivery = new PromptDelivery({
      now: deps.now,
      live: (id) => this.registry.live(id),
      events: this.events,
      pty: { write: (id, data) => this.ptyManager.write(id, data) },
      work: this.work,
      composer: this.input,
      cliState: (id) => this.cliState(id),
    });
    this.processes = new ProcessWatch({
      pty: { processIds: (id) => this.ptyManager.processIds(id), shellPid: (id) => this.ptyManager.shellPid(id) },
      processNames: deps.processNames,
      serverTrees: deps.serverTrees,
      live: (id) => this.registry.live(id),
      held: (id) => this.registry.held(id),
    });
    this.signals = new SignalIntake({
      store: deps.store,
      now: deps.now,
      work: this.work,
      signalHub: deps.signalHub,
      signalEnv: deps.signalEnv,
      live: (id) => this.registry.live(id),
      held: (id) => this.registry.held(id),
      cliState: (id) => this.cliState(id),
      emitMutation: () => this.emitMutation(),
    });
    // Registered here, ahead of what the daemon adds later: those listeners
    // find the baseline and the draft already settled.
    this.work.onChange((sid, info) => {
      this.processes.onWork(sid, info);
      this.input.onWork(sid, info);
    });
  }

  /** The tab has worked (a run that counted, see workState.ts) since it started. */
  everWorked(id: string): boolean {
    return this.processes.everWorked(id);
  }

  /** When the user last typed into this claude/codex tab (not mouse or
   *  focus reports), or a schedule pressed Enter, or null. A prompt being
   *  written, or one just sent, holds off 대기. */
  lastTypedAt(id: string): number | null {
    return this.input.lastTypedAt(id);
  }

  /**
   * The conversation a reopen of this tab starts on by its id (the rule of
   * planConversation), or null: not claude/codex run as itself, no id, or
   * the user's claude flags choose the conversation themselves (a reopen
   * then starts as before, not on this id). 대기 needs one.
   */
  conversationOf(row: Pick<SessionRow, 'tool' | 'command' | 'cliSessionId'>): string | null {
    if (!this.deps.conversations) return null;
    // agy is not in the daemon's Tool type, but its rows carry it.
    const cmd: string = (row.command ?? row.tool).toLowerCase();
    if (cmd !== (row.tool as string) || (cmd !== 'claude' && cmd !== 'codex' && cmd !== 'agy')) return null;
    if (!row.cliSessionId || !CONVERSATION_ID.test(row.cliSessionId)) return null;
    if ((cmd === 'claude' || cmd === 'agy') && managesOwnSession(this.deps.cliFlags?.(cmd)?.extraFlags ?? '')) return null;
    return row.cliSessionId;
  }

  /**
   * Whether a new claude tab would start on a conversation id of its own
   * (planConversation): claude takes `--session-id` (version known and new
   * enough) and the user's flags don't pick the conversation. A second claude
   * tab on one folder is safe only then — otherwise its restart would
   * `--continue` into the folder's newest conversation, maybe the other tab's.
   * `reason`: why not ('version': too old or not known yet).
   */
  claudeNewConversation(): ClaudeNewConversation {
    let named = false;
    try { named = this.deps.conversations?.claudeCanName() ?? false; } catch { /* as unknown */ }
    if (!named) return { available: false, reason: 'version' };
    if (managesOwnSession(this.deps.cliFlags?.('claude')?.extraFlags ?? '')) return { available: false, reason: 'own-flags' };
    return { available: true, reason: null };
  }

  /**
   * Processes the tab has now that it didn't have when it first worked in
   * this run (a dev server, a watcher a CLI started), CLI helpers left out.
   * [] = none. Null = can't tell: it never worked, or its processes can't be
   * listed (no Job Object) or named. 대기 전환 needs [].
   */
  extraProcesses(id: string): string[] | null {
    return this.processes.extraProcesses(id);
  }

  /** extraProcesses with pids (the background mark wants a process seen on
   *  two scans, not a tool command still exiting). */
  extraProcessList(id: string): Array<{ pid: number; name: string }> | null {
    return this.processes.extraProcessList(id);
  }

  /** agy tabs: the commands agy's footer says it has running (agyTasks.ts). */
  agyTaskCount(id: string): number {
    // An agy tab that signals says it itself (`task_count`); the footer is
    // read only for one that doesn't.
    return this.work.isSignalled(id) ? this.work.agyTaskCount(id) : this.agyTasks.get(id);
  }

  // ── CLI status signals (signalHub.ts) ───────────────────────────────────

  /** The tool of a live tab, or null (SignalHub checks a signal against it). */
  toolOf(id: string): string | null {
    return this.registry.held(id)?.tool ?? null;
  }

  /** The tab's CLI reports its own state (and has not exited since). */
  isSignalled(id: string): boolean {
    return this.work.isSignalled(id);
  }

  /** agy tabs: the context window as its last signal said, or null. */
  agyContext(id: string): { used: number; window: number; at: number } | null {
    return this.signals.agyContext(id);
  }

  /** Every signal taken in, after the work state and conversation id have
   *  been updated from it. */
  onSignalReceived(cb: (sig: CliSignal) => void): () => void {
    return this.signals.onReceived(cb);
  }

  /** Work state of a claude/codex tab (null for other tabs). */
  workInfo(id: string): WorkInfo | null {
    return this.work.get(id);
  }

  // ── Tab schedules ──────────────────────────────────────────────────────

  /** Whether `nonce` is the value tab `id` was started with (its skill
   *  requests carry it). A tab started before the app knew schedules has none. */
  tabNonceMatches(id: string, nonce: string): boolean {
    const want = this.registry.held(id)?.nonce;
    if (!want) return false;
    const a = Buffer.from(want);
    const b = Buffer.from(nonce);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** The user probably left unsent text in the CLI's composer (inputDraft.ts). */
  hasDraft(id: string): boolean {
    return this.input.hasDraft(id);
  }

  /** While hasDraft: when the composer was last touched — the user's last
   *  key, or when the guess last changed (a schedule's paste left there) —
   *  whichever is later. Null without a draft. Tab schedules restart a CLI
   *  whose draft has sat this long untouched (runStep.staleDraft). */
  draftSince(id: string): number | null {
    return this.input.draftSince(id);
  }

  /** When the user last pressed a key in this claude/codex tab (terminal
   *  replies, focus and mouse reports left out), or null. */
  lastKeyedAt(id: string): number | null {
    return this.input.lastKeyedAt(id);
  }

  /** Each of the user's keys in a claude/codex tab, as lastKeyedAt counts
   *  them (확인 후 withdraws the tab's 대기 offer at once). */
  onUserKey(cb: (id: string) => void): () => void {
    return this.input.onUserKey(cb);
  }

  /** Bumped by every key of the user's; a change means they typed. */
  inputGeneration(id: string): number {
    return this.input.inputGeneration(id);
  }

  /**
   * The CLI in a claude/codex tab: null for other or ended tabs; 'starting'
   * until it shows a title of its own; 'gone' when cmd's title is back AND
   * the CLI turned bracketed paste off (both CLIs do on exit, measured
   * 2026-12-07) — one signal alone is not enough, as a schedule restarts a
   * 'gone' tab; else 'up'.
   */
  cliState(id: string): CliState | null {
    const tab = this.registry.live(id);
    if (!tab) return null;
    const t = this.work.titleState(id);
    if (!t) return null;
    if (!t.cliSeen) return 'starting';
    if (t.shellTitle && tab.pasteMode !== true) return 'gone';
    return 'up';
  }

  /** What became of the shells claude left running (ProcessWatch). */
  shellsLeft(id: string, shells: number): 'running' | 'servers' | 'ended' | null {
    return this.processes.shellsLeft(id, shells);
  }

  /** An unfinished stop's shells or agents are over (WorkStateTracker). */
  finishWork(id: string, since: number, left: boolean): void {
    this.work.finish(id, since, left);
  }

  /** The CLI rests and can take a prompt: its resting title, started a while
   *  ago, output quiet, and bracketed paste on (see PromptDelivery). */
  readyForInput(id: string, now: number): boolean {
    return this.delivery.readyForInput(id, now);
  }

  /**
   * A tab whose CLI exited back to cmd: what else runs in it — a build the
   * user started, a server the CLI left — that restarting the tab would end.
   * [] = only the shell (and console hosts, CLI helpers, window programs,
   * which a restart leaves alone). Null = can't tell (no Job Object, or the
   * names can't be read): treat as in use.
   */
  shellUsers(id: string): string[] | null {
    return this.processes.shellUsers(id);
  }

  /** A tab's row was replaced by a new one (reopen, restart): announced
   *  before the sessions-changed that shows it. */
  onReplaced(cb: (oldId: string, newId: string, origin: ReplaceOrigin) => void): () => void {
    return this.restorer.onReplaced(cb);
  }

  /**
   * A tab schedule types `paste` (promptInput.pasteBytes) into tab `id`, waits
   * until the CLI has taken it in, then presses Enter when that is safe (see
   * PromptDelivery.deliverPrompt for the rules and the outcomes).
   */
  deliverPrompt(id: string, paste: string, stillWanted: () => boolean = () => true): Promise<DeliverResult> {
    return this.delivery.deliverPrompt(id, paste, stillWanted);
  }

  /** `keep.tabOrder`: a reopened tab's place in the tab bar, written with the
   *  row itself. Kept out of CreateRequest, which is also the HTTP body. */
  create(req: CreateRequest, keep: { tabOrder?: number | null } = {}): string {
    const id = this.deps.idGen();
    const ts = this.deps.now();
    const command = req.command ?? req.tool;

    // Normalize separators so Windows accepts forward-slash paths the web client
    // builds via template-string concatenation (e.g. "D:\AI Explorer/claude/foo"),
    // then ensure the directory exists. Without this, node-pty fails with
    // Windows error 267 (ERROR_DIRECTORY) when the project folder is new.
    const cwd = normalize(req.cwd);
    try {
      mkdirSync(cwd, { recursive: true });
    } catch (err) {
      throw new Error(`cannot create session cwd "${cwd}": ${(err as Error).message}`);
    }

    // Open the event log BEFORE writing the DB row. The session folder can be
    // inaccessible (file lock from AV/indexer/cloud-sync, a leaked handle from
    // a prior daemon that didn't shut down cleanly). If EventLog.open throws
    // AFTER createSession, a "running" row with no PTY and no log is left in
    // the DB — a zombie tab that loads forever, and (via acceptRestore) leaves
    // the orphan undiscarded so every relaunch spawns another zombie and the
    // tab count climbs. Opening first means a folder failure throws before any
    // DB row exists, so a locked folder degrades to a clean error instead of a
    // cascading pile-up. (Field report: 세션 폴더 접근 불가 → 탭만 늘고 로딩
    // 안 됨 → 재부팅으로 해소.)
    // Read once: the log folder and the row that records it must agree even
    // if the setting changes in between.
    const logRoot = this.logFiles.currentRoot();
    const log = EventLog.open(logRoot, id);

    // What the row keeps and what the launch line gets are the same values.
    const tm = cleanTabModel(req.tool, req.command, req.model, req.effort);
    const cli = this.deps.cliFlags?.(req.tool, { ...tm, command: req.command ?? null });
    const plan = planConversation(req, command, cwd, cli?.extraFlags ?? '', this.deps.conversations);
    if (req.strictConversation && plan.start?.mode !== 'resume') {
      try { log.close(); } catch { /* nothing started */ }
      throw new Error('같은 대화로 다시 열 수 없습니다');
    }

    this.store.createSession(
      {
        id,
        tool: req.tool,
        cwd,
        command,
        paneId: req.paneId ?? null,
        tabLabel: req.tabLabel ?? null,
        logRoot,
        groupId: req.groupId ?? null,
        groupSlot: req.groupSlot ?? null,
        cliSessionId: plan.id,
        tabOrder: keep.tabOrder ?? null,
        model: tm.model,
        effort: tm.effort,
      },
      ts,
    );
    // Not registered (not live) until the PTY runs.
    const tab = new LiveTab(id, req.tool, log);

    let ptyId: string;
    try {
      ptyId = this.startPty(tab, log, req, command, cwd, ts, cli, plan);
    } catch (err) {
      // The row exists but no PTY does: without this the tab would stay
      // 'running' and could not be closed (kill/suspend find no PTY), and a
      // restore that failed this way would leave its orphan behind to pile
      // up another tab on every retry.
      this.teardown.end(tab, { kind: 'start-failed' });
      this.store.closeSession(id, -1, this.deps.now());
      throw err;
    }
    tab.ptyId = ptyId;
    tab.startedAt = this.deps.now();
    tab.interceptor = new BatchJobInterceptor((reply) => this.ptyManager.write(ptyId, reply));
    this.registry.add(tab);
    if (WORK_TOOLS.has(req.tool)) this.work.track(id, req.tool as 'claude' | 'codex');

    this.emitMutation();
    return id;
  }

  /** create()'s second half: resolve the shell line and start the PTY. */
  private startPty(
    tab: LiveTab, log: EventLog, req: CreateRequest, command: string, cwd: string, ts: number,
    cli: { yolo: boolean; extraFlags: string } | undefined, plan: ConversationPlan,
  ): string {
    const id = tab.id;
    const shellOpts: Parameters<typeof resolveShell>[0] = {
      command,
    };
    if (req.profile !== undefined) shellOpts.profile = req.profile;
    if (cli) {
      shellOpts.yoloMode = cli.yolo;
      if (cli.extraFlags) shellOpts.extraFlags = cli.extraFlags;
    } else if (req.yoloMode !== undefined) {
      shellOpts.yoloMode = req.yoloMode;
    }
    if (plan.resume !== undefined) shellOpts.resume = plan.resume;
    if (plan.start) shellOpts.conversation = req.strictConversation ? { ...plan.start, strict: true } : plan.start;
    const binaryPath = this.deps.cliPath?.(command) ?? null;
    if (binaryPath) shellOpts.binaryPath = binaryPath;
    const { shell, args, rawCommandLine } = resolveShell(shellOpts);
    const spawnEv = this.events.record(id, log, { ts, kind: 'spawn', payload: { shell, args, cwd, cols: req.cols, rows: req.rows } });
    this.events.emit(id, spawnEv);

    // Tab schedules: what the tab-schedule skill needs to reach the app. The
    // name avoids TOKEN/KEY/SECRET, which codex may strip from the commands
    // it runs (shell_environment_policy).
    let env: Record<string, string> | undefined;
    const dir = this.deps.tabRequestDir;
    if (dir && WORK_TOOLS.has(req.tool)) {
      const nonce = randomBytes(16).toString('hex');
      tab.nonce = nonce;
      env = { AIE_TAB_ID: id, AIE_TAB_NONCE: nonce, AIE_REQUEST_DIR: dir };
    }
    // CLI status signals: where to send them, and which tab they are from.
    const signals = this.signals.envFor(req.tool);
    if (signals) env = { ...env, AIE_TAB_ID: id, ...signals };

    return this.ptyManager.spawn({
      shell,
      args,
      cwd,
      cols: req.cols,
      rows: req.rows,
      ...(env ? { env } : {}),
      // AI CLIs redraw their whole screen on resize, so they get the bundled
      // ConPTY (fixes claude's input-wrap desync). A plain shell does not
      // redraw, and the bundled ConPTY leaves its resize to xterm, which in
      // 5.x won't reflow the cursor line — the prompt would get cut off.
      bundledConpty: req.tool !== 'shell',
      ...(rawCommandLine ? { rawCommandLine: true } : {}),
    });
  }

  get(id: string): SessionRow | null {
    return this.store.getSession(id);
  }

  /**
   * Returns running + orphaned sessions. Orphaned sessions appear in the tab
   * bar as faded placeholders; the web client lazily restores them via
   * acceptRestore when the user clicks one.
   */
  list(): SessionRow[] {
    const running = this.store.listSessions('running');
    const orphaned = this.store.listSessions('orphaned');
    // running first (most-recently-active up top), then orphaned.
    return [...running, ...orphaned];
  }

  kill(id: string): void {
    const tab = this.registry.live(id);
    if (!tab) { this.exits.settleStaleRow(id, 'exited'); return; }
    console.log(`[SessionManager] kill sid=${id} (user-initiated)`);
    // ptyManager.kill triggers onExit via the real pty in prod. For fake ptys in tests,
    // the registered exit handler isn't auto-called by the mock, so we close manually
    // if the entry is still live after kill.
    this.ptyManager.kill(tab.ptyId);
    if (this.registry.live(id)) {
      const ts = this.deps.now();
      this.teardown.end(tab, { kind: 'exit', code: 0, ts });
      this.exits.recordExit(id, 0, ts);
      this.emitMutation();
    }
  }

  /**
   * Idle-suspend: tear down the PTY exactly like kill(), but transition the
   * row to 'orphaned' (not 'exited') so the tab stays in the bar as a faded
   * "click to restore" placeholder. IdleSuspendMonitor calls this for hidden,
   * quiet, background tabs to reclaim the PTY/CLI process; the resulting
   * 'sessions-changed' broadcast unmounts the browser xterm too. Restore goes
   * through the existing acceptRestore path. No-op if `id` is not a live
   * running session.
   */
  suspend(id: string, reason = 'idle'): void {
    this.endAsPlaceholder(id, reason, false);
  }

  /**
   * 대기: end the tab like suspend(), and mark the row as put to rest by the
   * app (standby_at). It then stays closed across app restarts (no automatic
   * reopen) until the user opens it, and reopens on its own conversation by
   * id (IdleSuspendMonitor decides when; only tabs with an id get here).
   */
  standby(id: string): void {
    this.endAsPlaceholder(id, 'standby', true);
  }

  private endAsPlaceholder(id: string, reason: string, standby: boolean): void {
    const tab = this.registry.live(id);
    if (!tab) { this.exits.settleStaleRow(id, 'orphaned'); return; }
    console.log(`[SessionManager] suspend sid=${id} (${reason})`);
    this.ptyManager.kill(tab.ptyId);
    if (this.registry.live(id)) {
      const ts = this.deps.now();
      this.teardown.end(tab, { kind: 'exit', code: 0, ts });
      if (standby) this.store.standbyOne(id, ts);
      else this.store.orphanOne(id, ts);
      this.emitMutation();
    }
  }

  /**
   * App quit: end every live tab and what it started — dev servers a CLI
   * launched included, exactly as closing the tab would — but leave the
   * rows alone. The caller has just marked them orphaned so they restore
   * (--continue) on the next start, and is about to close the store. The
   * mappings go first, so the PTYs' late data/exit callbacks find nothing
   * and never write into that closed store.
   */
  endAllForQuit(): void {
    const ptyIds = this.registry.liveTabs().map((t) => t.ptyId);
    if (ptyIds.length > 0) console.log(`[SessionManager] quit: ending ${ptyIds.length} tab(s)`);
    this.teardown.endAll();
    // The caller marks the rows orphaned; nothing left to record.
    this.exits.clear();
    for (const ptyId of ptyIds) {
      try { this.ptyManager.kill(ptyId); } catch { /* keep ending the rest */ }
    }
  }

  /** Each live session's processes, for the 실행 중인 세션 panel. */
  liveProcesses(): { sessionId: string; pids: number[]; tracked: boolean }[] {
    const out: { sessionId: string; pids: number[]; tracked: boolean }[] = [];
    for (const tab of this.registry.liveTabs()) {
      const p = this.ptyManager.processIds(tab.ptyId);
      if (p) out.push({ sessionId: tab.id, ...p });
    }
    return out;
  }

  /** Last time the tab was producing work (see OutputActivity), for the
   *  실행 중인 세션 panel's "출력 중". Null if not since launch. */
  lastBusyAt(id: string): number | null {
    return this.activity.lastBusyAt(id);
  }

  /** Every claude/codex tab's work state, for a client that just connected. */
  workStates(): Array<{ id: string } & WorkInfo> {
    return this.work.snapshot();
  }

  /** Work-state changes (null: the tab ended). Gateway, later standby and
   *  the mobile link listen here. */
  onWorkState(cb: (sid: string, info: WorkInfo | null) => void): () => void {
    return this.work.onChange(cb);
  }

  /** Subscribe to session-set mutations. Returns an unsubscribe function. */
  onMutation(cb: () => void): () => void {
    return this.mutations.onChange(cb);
  }

  /** Publicly trigger the session-set broadcast. Used when something mutates
   *  the store outside SessionManager's own methods (e.g. the Electron-import
   *  route writes orphan rows directly) and clients must re-fetch. */
  notifySessionsChanged(): void {
    this.emitMutation();
  }

  private emitMutation(): void {
    this.mutations.emit();
  }

  /** Called once at daemon startup. At this point THIS process owns no PTYs
   *  yet, so any 'running' row in the DB belongs to a dead prior process:
   *  either a dirty shutdown (recoverable) or a zombie left by a partially
   *  failed create() (a running row with no PTY/log — the "탭만 늘고 로딩 안
   *  됨" pile-up). Sweep them all to 'orphaned' so they route through the
   *  click→acceptRestore path instead of loading forever. closed_at uses the
   *  dirty heartbeat when known (last healthy time), else now. A clean
   *  shutdown leaves no running rows, so this is a no-op there. */
  bootstrap(opts: { dirtyHeartbeatAt?: number }): void {
    this.store.markRunningAsOrphaned(opts.dirtyHeartbeatAt ?? this.deps.now());
  }

  acceptRestore(
    oldId: string,
    dim: { cols: number; rows: number; yoloMode?: boolean },
    origin: ReplaceOrigin = 'client',
  ): string | null {
    return this.restorer.acceptRestore(oldId, dim, origin);
  }

  /**
   * Kill a running session and immediately spawn a fresh one in the same
   * cwd with the same tool / command / paneId / tabLabel / profile.
   * Resume the tab's own conversation by id when known (planConversation),
   * else via the tool's resume directive
   * (claude --continue, codex resume --last) — shellResolver wraps it
   * in a `(resumeCmd || bareCmd)` fallback so a missing history doesn't
   * leave the user staring at an exited terminal.
   *
   * Use for the "탭 다시 시작" UI action when a PTY appears stuck or stale.
   * Returns the new session id, or null when `oldId` is not a *running*
   * session (orphaned rows should route through acceptRestore instead).
   * `override`: the model and effort the new tab starts with instead of the
   * old row's (모델 바꾸기); the old row keeps its own.
   */
  restart(
    oldId: string,
    dim: { cols: number; rows: number; yoloMode?: boolean },
    origin: ReplaceOrigin = 'client',
    override?: TabModel,
  ): string | null {
    return this.restorer.restart(oldId, dim, origin, override);
  }

  /** The running tab that took the place of `id` (restart, restore, reopen),
   *  or null: `id` was not replaced, or not in this run. */
  replacementOf(id: string): string | null {
    return this.restorer.liveReplacement(id);
  }

  /**
   * A tab schedule's target was closed for good (row 'exited'): open a new
   * tab on the same folder, CLI, name and conversation. Only claude/codex tabs
   * whose conversation id is known (conversationOf) — never the folder's
   * newest conversation, which may be another tab's. No 세로탭 slot: the old
   * one may be taken; the client places it as a new tab.
   */
  reopenExited(
    oldId: string,
    dim: { cols: number; rows: number },
    origin: ReplaceOrigin = 'schedule',
  ): string | null {
    return this.restorer.reopenExited(oldId, dim, origin);
  }

  rename(id: string, label: string): void {
    if (label.length === 0) throw new Error('label must not be empty');
    this.store.updateTabLabel(id, label);
    this.emitMutation();
  }

  /** Model and effort of a tab that isn't running (모델 바꾸기 on a closed or
   *  standby tab): only the row changes, the next open applies it. False = no
   *  such row. */
  setTabModel(id: string, model: string | null, effort: string | null): boolean {
    const changed = this.store.updateTabModel(id, model, effort);
    if (changed) this.emitMutation();
    return changed;
  }

  setPinned(id: string, pinned: boolean): void {
    this.store.updatePinnedAt(id, pinned ? this.deps.now() : null);
    this.emitMutation();
  }

  /** 탭 메모: blank (after trimming) removes the note. */
  setNote(id: string, note: string): void {
    if (note.length > TAB_NOTE_MAX) throw new Error(`note is longer than ${TAB_NOTE_MAX} characters`);
    this.store.updateTabNote(id, note.trim() === '' ? null : note);
    this.emitMutation();
  }

  movePane(id: string, paneId: string): void {
    this.store.updatePaneId(id, paneId);
    this.emitMutation();
  }

  /** 세로탭 그룹 placement: several tabs change slot together (a swap, or a
   *  tab displaced to 미배치), so apply them as one step with one notify. */
  applyGroupMoves(moves: readonly { id: string; groupId: string | null; slot: number | null }[]): void {
    if (moves.length === 0) return;
    this.store.transaction(() => {
      for (const m of moves) this.store.setSessionGroup(m.id, m.groupId, m.slot);
    });
    this.emitMutation();
  }

  /** Delete a 세로탭 그룹. Its tabs stay open, ungrouped. */
  deleteGroup(id: string): boolean {
    const removed = this.store.deleteGroup(id);
    this.emitMutation();
    return removed;
  }

  openFolder(id: string): { ok: boolean; reason?: string } {
    const row = this.store.getSession(id);
    if (!row) return { ok: false, reason: 'session not found' };
    return osOpenFolder(row.cwd);
  }

  /** The folder with `id`'s event log, in the file manager. */
  openLogFolder(id: string): { ok: boolean; reason?: string } {
    const dir = this.logDirOf(id);
    return dir ? osOpenFolder(dir) : { ok: false, reason: 'session not found' };
  }

  /** Mark an orphaned session as exited without restoring it. Returns true if the row was actually orphaned. */
  discardRestore(oldId: string): boolean {
    const ok = this.store.discardOrphan(oldId, this.deps.now());
    if (ok) this.emitMutation();
    return ok;
  }

  write(id: string, data: string): void {
    const tab = this.registry.live(id);
    const log = tab?.log;
    if (!tab || !log) return;
    // Diagnostic traces (no behaviour change). The web client's xterm key
    // handler is supposed to suppress Ctrl+C / Ctrl+V; anything we see here
    // either came from a path that bypassed it (clipboard payload with an
    // embedded \x03, IME composition, terminal injection) or from paste
    // bracketing. Logging lets us correlate input with any subsequent CLI
    // exit when the user reports "Ctrl+C killed my CLI even though it
    // shouldn't have".
    if (data.includes('\x03')) {
      console.log(`[SessionManager] sid=${id} input contains ^C (\\x03) len=${data.length}`);
    }
    if (data.includes('\x1b[200~')) {
      const hasClose = data.includes('\x1b[201~');
      console.log(`[SessionManager] sid=${id} bracketed-paste write len=${data.length} closed=${hasClose}`);
    }
    const ev = this.events.record(id, log, { ts: this.deps.now(), kind: 'input', payload: { data } });
    this.events.emit(id, ev);
    // A mouse/focus report makes the CLI redraw; that answer is not work.
    const poked = isPokeInput(data);
    if (poked) this.activity.poke(id, this.deps.now());
    this.input.noteInput(id, data, poked);
    this.ptyManager.write(tab.ptyId, data);
  }

  resize(id: string, cols: number, rows: number): void {
    const tab = this.registry.live(id);
    const log = tab?.log;
    if (!tab || !log) return;
    const ev = this.events.record(id, log, { ts: this.deps.now(), kind: 'resize', payload: { cols, rows } });
    this.events.emit(id, ev);
    this.activity.poke(id, this.deps.now()); // the repaint that follows is not work
    this.ptyManager.resize(tab.ptyId, cols, rows);
  }

  /** A closed tab's last screen (see lastScreen.ts); null for an unknown id.
   *  Reads only the end of the log and never creates its folder. */
  lastScreen(id: string): ScreenStep[] | null {
    return this.logFiles.lastScreen(id);
  }

  /** The folder holding `id`'s event log (`events.ndjson`, then `events-N.ndjson`
   *  as it rotates), where it was written; null for an unknown id. Only works
   *  the path out: nothing is opened or created. */
  logDirOf(id: string): string | null {
    return this.logFiles.logDirOf(id);
  }

  /** The last events of `id`'s log, reading at most `maxBytes` from its end
   *  (see readLogTail); null for an unknown id. Never creates the folder. */
  readTail(id: string, maxBytes: number): { events: SessionEvent[]; complete: boolean } | null {
    return this.logFiles.readTail(id, maxBytes);
  }

  /** Read persisted events for a session from the given seq onward. */
  readEvents(id: string, fromSeq: number): IterableIterator<SessionEvent> {
    return this.logFiles.readEvents(id, fromSeq);
  }

  subscribe(sessionId: string, listener: EventListener): () => void {
    return this.events.subscribe(sessionId, listener);
  }

  private onPtyData(ptyId: string, data: string): void {
    const sid = this.registry.sidOfPty(ptyId);
    const tab = sid !== undefined ? this.registry.live(sid) : undefined;
    const log = tab?.log;
    if (!sid || !tab || !log) return;
    const processedData = tab.interceptor?.process(sid, data) ?? data;
    const ev = this.events.record(sid, log, { ts: this.deps.now(), kind: 'output', payload: { data: processedData } });
    this.events.emit(sid, ev);
    const now = this.deps.now();
    this.activity.note(sid, processedData, now);
    this.work.note(sid, processedData);
    if (tab.tool === 'agy') this.agyTasks.note(sid, processedData, now);
    tab.lastOutputAt = now;
    tab.notePasteMode(processedData);
    // After the paste mode: its "off" and the shell's title come together.
    this.signals.noteCliGone(tab);
    this.lastSeen.touch(tab, now);
  }

  /** A tab whose PTY exited by itself: its exit event, its log, and all of its
   *  in-memory state (ExitHandling.onPtyExit records the exit in the database). */
  private releaseTab(sid: string, exitCode: number): void {
    const tab = this.registry.live(sid);
    if (!tab) return;
    this.teardown.end(tab, { kind: 'exit', code: exitCode, ts: this.deps.now() });
  }
}
