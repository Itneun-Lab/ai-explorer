/**
 * Tab schedules (docs/superpowers/specs/2026-12-07-tab-schedule-design.md):
 * at a schedule's time, type its prompt into its tab — reopening the tab on
 * the same conversation if it is closed, in standby, closed for good or its
 * CLI exited — once the tab is idle, the user away and the CLI ready. Every
 * run is logged (schedule_runs) and watched until the work it started ends.
 *
 * Runs on a TICK_MS timer in the daemon. Reopen and delivery are async; a
 * run's phase keeps a tick from starting them twice, and a per-tab hold keeps
 * two runs from typing into one tab at once.
 */
import type { ScheduleNoticeKind as NoticeKind, ScheduleTargetState as TargetState } from '../../shared/api.js';
import { basename } from 'node:path';
import type { MetadataStore } from '../store/MetadataStore.js';
import type { SessionRow } from '../types/session.js';
import type { RecordState } from '../session/conversations.js';
import type { DeliverResult, SessionManager } from '../session/SessionManager.js';
import type { WorkInfo } from '../session/workState.js';
import { cleanPrompt, pasteBytes } from '../session/promptInput.js';
import {
  CLOCK_BACK_HOLD_MS, FIRST_TICK_AFTER_CLIENT_MS, FIRST_TICK_NO_CLIENT_MS, MAX_SCHEDULES, MAX_WAIT_MS, NAME_MAX, NOTICE_QUEUE_MAX,
  ONCE_MAX_DAYS, PROMPT_MAX, REOPEN_DIM, RUNS_KEEP, START_CHECK_MS, TICK_MS, WATCH_AFTER_DONE_MS,
} from './constants.js';
import { clockFix, due, latestSlot, nextSlot, parseDays, parseHm, parseLocal, type ScheduleWhen } from './scheduleTime.js';
import { nextStep, pace, type ConversationCheck, type ReopenHow, type Step, type TargetFacts } from './runStep.js';
import type { NewRun, RunOutcome, RunRow, ScheduleRow, ScheduleStore } from './ScheduleStore.js';
export type { ScheduleNoticeKind as NoticeKind, ScheduleTargetState as TargetState } from '../../shared/api.js';

export type ScheduleSessions = Pick<SessionManager,
  | 'workInfo' | 'cliState' | 'lastKeyedAt' | 'hasDraft' | 'draftSince' | 'readyForInput' | 'deliverPrompt' | 'shellUsers'
  | 'everWorked' | 'extraProcesses'
  | 'acceptRestore' | 'restart' | 'reopenExited' | 'onReplaced' | 'onWorkState' | 'conversationOf'>;

export interface ScheduleServiceDeps {
  store: ScheduleStore;
  sessions: Pick<MetadataStore, 'getSession'>;
  sm: ScheduleSessions;
  records: { claude: (id: string, cwd: string) => RecordState; codex: (id: string) => RecordState };
  /** The checks a route makes before starting a CLI (await warmCliPath →
   *  updateBlocking → data folder reachable): null = go, else why not yet. */
  prepareStart: (tool: string, command: string) => Promise<string | null>;
  /** codex reads key events (Windows): its paste goes as win32 input. */
  win32Input: boolean;
  /** How long a draft sits untouched before a run restarts the CLI to clear
   *  it (대기 전환's minutes, read each time). Unset: a draft only waits. */
  staleDraftMs?: () => number;
  /** The tab shows the background mark (BackgroundMonitor): never restarted
   *  for a stale draft. */
  inBackground?: (id: string) => boolean;
  now: () => number;
  idGen: () => string;
}

export interface Notice { kind: NoticeKind; name: string; label: string | null; reason?: string }
export type ScheduleEvent = { t: 'changed' } | ({ t: 'notice' } & Notice);

export type OutsideResult = { ok: true } | { ok: false; reason: string };

export interface ScheduleView {
  id: string;
  name: string;
  when: ScheduleWhen;
  prompt: string;
  enabled: boolean;
  createdAt: number;
  nextAt: number | null;
  target: { sessionId: string; label: string | null; state: TargetState };
  /** A run of it is under way: why it waits, or null while it acts. */
  running: { waitingReason: string | null } | null;
  /** Its last run delivered the prompt and the work it started is still
   *  followed (the end not seen yet). Not `running`: 지금 실행 is free then. */
  watching: boolean;
  lastRun: RunRow | null;
}

export type ServiceError = 'bad-request' | 'limit' | 'not-found' | 'unsupported-tab' | 'busy';
export type Result<T> = ({ ok: true } & T) | { ok: false; error: ServiceError; message: string };

export interface AddInput {
  name: string;
  prompt: string;
  /** 'HH:MM' every day (or on `days`) … */
  daily?: string;
  days?: readonly string[];
  /** … or once, 'YYYY-MM-DD HH:MM'. */
  at?: string;
}

interface ActiveRun {
  runId: number;
  scheduleId: string;
  name: string;
  label: string | null;
  prompt: string;
  sessionId: string;
  slotAt: number;
  manual: boolean;
  once: boolean;
  phase: 'pending' | 'reopening' | 'delivering' | 'watching';
  /** When this run reopened the tab itself. */
  reopenedAt: number | null;
  /** Next check of a tab this run has seen busy (runStep's pace), or null. */
  lookAt: number | null;
  /** When this run last saw a program in its CLI-off tab's shell. */
  shellBusyAt: number | null;
  waitReason: string | null;
  sawWorking: boolean;
  /** This run restarted the CLI to clear a stale draft (said on delivery). */
  clearedDraft?: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const LEFT_IN_INPUT = '(입력창에 붙여넣은 글이 남아 있을 수 있음)';

/** Why a delivery that did not end in 'sent' failed (also 'cancelled', which an
 *  outside prompt, never cancelled, cannot see). */
function deliverFailure(result: Exclude<DeliverResult, 'sent'>): string {
  switch (result) {
    case 'no-pty': return '넣는 사이 탭이 닫혔습니다';
    case 'cli-gone': return '넣는 사이 CLI가 종료되었습니다';
    case 'slow-echo': return `붙여넣기가 30초 안에 끝나지 않아 Enter를 보내지 않았습니다${LEFT_IN_INPUT}`;
    case 'busy': return `넣는 사이 CLI가 작업을 시작했거나 질문을 띄워 Enter를 보내지 않았습니다${LEFT_IN_INPUT}`;
    case 'interrupted':
    case 'cancelled': return `넣는 사이 입력이 있어 Enter를 보내지 않았습니다${LEFT_IN_INPUT}`;
  }
}

const fail = (error: ServiceError, message: string): { ok: false; error: ServiceError; message: string } => ({ ok: false, error, message });

function sameWhen(a: ScheduleWhen, b: ScheduleWhen): boolean {
  if (a.kind === 'once' || b.kind === 'once') return a.kind === b.kind && a.kind === 'once' && b.kind === 'once' && a.onceAt === b.onceAt;
  return a.timeHm === b.timeHm && a.days === b.days;
}

export class ScheduleService {
  private readonly active = new Map<number, ActiveRun>();
  /** sessionId → the run (its id) or outside prompt ("outside:<n>") that holds that tab. */
  private readonly holds = new Map<string, number | string>();
  private outsideSeq = 0;
  private readonly listeners = new Set<(e: ScheduleEvent) => void>();
  private readonly queued: Notice[] = [];
  private readonly offs: Array<() => void> = [];
  private firstTick: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;
  private clientSeen = false;
  /** Checks in a row that found a schedule ahead of the clock. */
  private clockBackTicks = 0;

  constructor(private readonly deps: ScheduleServiceDeps) {}

  // ── Life cycle ─────────────────────────────────────────────────────────

  /** Runs left waiting by the last session end as failed (their one-time
   *  schedules turn off); the first check waits for a client (see
   *  clientConnected) so tab restore runs first and notices reach a screen. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const reason = '앱이 종료되어 중단됨';
    const cut = this.deps.store.failWaiting(reason);
    if (cut.length > 0) console.log(`[schedules] ${cut.length} run(s) interrupted by the last app exit`);
    for (const r of cut) {
      this.notice({
        kind: 'failed', name: r.name, label: r.label,
        reason: r.turnedOff ? `${reason} (한 번 예약이라 다시 실행하지 않고 꺼 두었습니다)` : reason,
      });
    }
    this.offs.push(this.deps.sm.onReplaced((o, n) => this.onReplaced(o, n)));
    this.offs.push(this.deps.sm.onWorkState((sid, info) => this.onWorkState(sid, info)));
    this.firstTick = setTimeout(() => this.beginTicking(), FIRST_TICK_NO_CLIENT_MS);
    this.firstTick.unref?.();
  }

  /** A client connected: the notices kept while none was, to send it now.
   *  The first one also sets the first check FIRST_TICK_AFTER_CLIENT_MS on. */
  clientConnected(): Notice[] {
    if (this.started && !this.stopped && this.interval === null && !this.clientSeen) {
      this.clientSeen = true;
      if (this.firstTick) clearTimeout(this.firstTick);
      this.firstTick = setTimeout(() => this.beginTicking(), FIRST_TICK_AFTER_CLIENT_MS);
      this.firstTick.unref?.();
    }
    return this.queued.splice(0);
  }

  /** Timers off. Runs under way stay 'waiting' in the log; the next start
   *  marks them interrupted. */
  stop(): void {
    this.stopped = true;
    if (this.firstTick) clearTimeout(this.firstTick);
    if (this.interval) clearInterval(this.interval);
    this.firstTick = null;
    this.interval = null;
    for (const off of this.offs.splice(0)) off();
    for (const run of this.active.values()) if (run.timer) clearTimeout(run.timer);
    this.active.clear();
    this.holds.clear();
  }

  onEvent(cb: (e: ScheduleEvent) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private beginTicking(): void {
    this.firstTick = null;
    if (this.stopped || this.interval) return;
    this.interval = setInterval(() => this.tick(), TICK_MS);
    this.interval.unref?.();
    this.tick();
  }

  // ── Views and management (panel IPC and the tab's skill) ──────────────

  /** All schedules, or (sessionId) only that tab's. */
  list(sessionId?: string): ScheduleView[] {
    const now = this.deps.now();
    return this.deps.store.list()
      .filter((s) => sessionId === undefined || s.sessionId === sessionId)
      .map((s) => this.view(s, now));
  }

  runs(limit: number, sessionId?: string): RunRow[] {
    if (sessionId === undefined) return this.deps.store.listRuns(limit);
    const ids = this.deps.store.list().filter((s) => s.sessionId === sessionId).map((s) => s.id);
    return this.deps.store.listRuns(limit, ids);
  }

  add(input: AddInput, sessionId: string): Result<{ schedule: ScheduleView; existed: boolean }> {
    const now = this.deps.now();
    const name = (input.name ?? '').trim();
    // eslint-disable-next-line no-control-regex
    if (name.length === 0 || name.length > NAME_MAX || /[\x00-\x1f\x7f]/.test(name)) {
      return fail('bad-request', `이름은 1~${NAME_MAX}자로 주세요.`);
    }
    const prompt = cleanPrompt(input.prompt ?? '');
    if (prompt.length === 0) return fail('bad-request', '프롬프트가 비어 있습니다.');
    if (prompt.length > PROMPT_MAX) return fail('bad-request', `프롬프트는 ${PROMPT_MAX}자까지입니다.`);
    let when: ScheduleWhen;
    if ((input.daily === undefined) === (input.at === undefined)) {
      return fail('bad-request', '매일 시각(HH:MM)과 한 번 시각(YYYY-MM-DD HH:MM) 중 하나만 주세요.');
    }
    if (input.daily !== undefined) {
      if (!parseHm(input.daily)) return fail('bad-request', '시각은 24시간 HH:MM(예: 22:03)으로 주세요.');
      const days = parseDays(input.days ?? []);
      if (days === -1 || days === 0) return fail('bad-request', '요일은 sun mon tue wed thu fri sat(또는 일~토)로 주세요.');
      when = { kind: 'daily', timeHm: input.daily, days };
    } else {
      const at = parseLocal(input.at ?? '');
      if (at === null) return fail('bad-request', '한 번 시각은 YYYY-MM-DD HH:MM(이 PC 시간)으로 주세요.');
      if (at <= now) return fail('bad-request', '이미 지난 시각입니다.');
      if (at > now + ONCE_MAX_DAYS * 86_400_000) return fail('bad-request', `한 번 예약은 ${ONCE_MAX_DAYS}일 안으로만 됩니다.`);
      when = { kind: 'once', onceAt: at };
    }
    const row = this.deps.sessions.getSession(sessionId);
    if (!row || (row.tool !== 'claude' && row.tool !== 'codex')) {
      return fail('unsupported-tab', '예약은 AI Explorer의 Claude·Codex 탭에서만 됩니다.');
    }
    if (this.deps.sm.conversationOf(row) === null) {
      return fail('unsupported-tab', '이 탭은 대화 ID를 아직 몰라 예약할 수 없습니다(같은 대화로 다시 열 수 없음). 대화를 한 번 주고받은 뒤 다시 시도하세요.');
    }
    const existing = this.deps.store.list().find((s) =>
      s.sessionId === sessionId && s.name === name && s.prompt === prompt && sameWhen(s.when, when));
    if (existing) return { ok: true, schedule: this.view(existing, now), existed: true };
    if (this.deps.store.count() >= MAX_SCHEDULES) return fail('limit', `예약은 ${MAX_SCHEDULES}개까지입니다. 쓰지 않는 예약을 지워 주세요.`);
    const s: ScheduleRow = {
      id: this.deps.idGen(), name, sessionId, targetLabel: this.labelOf(row, null), when, prompt,
      enabled: true, createdAt: now, lastSlotAt: null,
    };
    this.deps.store.add(s);
    this.notice({ kind: 'added', name, label: s.targetLabel });
    this.emit({ t: 'changed' });
    return { ok: true, schedule: this.view(s, now), existed: false };
  }

  remove(id: string, sessionId?: string): Result<object> {
    const s = this.scoped(id, sessionId);
    if (!s) return fail('not-found', '그 예약이 없습니다.');
    this.deps.store.remove(id);
    // A run that is reopening its tab stops there too; one typing its prompt
    // gives up before Enter (deliverPrompt's stillWanted).
    for (const run of [...this.active.values()]) {
      if (run.scheduleId === id && (run.phase === 'pending' || run.phase === 'reopening')) {
        this.finish(run, 'skipped', '예약을 지웠습니다', false);
      }
    }
    this.emit({ t: 'changed' });
    return { ok: true };
  }

  /** Turning on skips the slots passed while off (they neither run nor show
   *  as missed); turning off drops a run still waiting. */
  setEnabled(id: string, on: boolean, sessionId?: string): Result<{ schedule: ScheduleView }> {
    const s = this.scoped(id, sessionId);
    if (!s) return fail('not-found', '그 예약이 없습니다.');
    const now = this.deps.now();
    this.deps.store.setEnabled(id, on, on ? latestSlot(s.when, now) : null);
    if (!on) {
      for (const run of [...this.active.values()]) {
        if (run.scheduleId === id && (run.phase === 'pending' || run.phase === 'reopening') && !run.manual) {
          this.finish(run, 'skipped', '예약을 껐습니다', false);
        }
      }
    }
    this.emit({ t: 'changed' });
    const after = this.deps.store.get(id);
    return after ? { ok: true, schedule: this.view(after, now) } : fail('not-found', '그 예약이 없습니다.');
  }

  /** Run it now (logged as manual; a one-time schedule stays as it is). */
  runNow(id: string, sessionId?: string): Result<object> {
    const s = this.scoped(id, sessionId);
    if (!s) return fail('not-found', '그 예약이 없습니다.');
    if ([...this.active.values()].some((r) => r.scheduleId === id)) return fail('busy', '이 예약은 이미 실행 중입니다.');
    const now = this.deps.now();
    const run = this.newRun(s, now, true);
    const runId = this.deps.store.insertRun(run);
    this.track(s, runId, now, true);
    this.emit({ t: 'changed' });
    if (this.interval) setTimeout(() => this.tick(), 0);
    return { ok: true };
  }

  // ── The clock ──────────────────────────────────────────────────────────

  tick(): void {
    if (this.stopped) return;
    try {
      this.tickOnce(this.deps.now());
    } catch (err) {
      console.error('[schedules] tick failed:', err);
    }
  }

  /** Schedules left ahead of a clock that was put back: moved to it once it
   *  has stayed so for CLOCK_BACK_HOLD_MS (counted in checks, not by the
   *  clock in question). */
  private followClockBack(now: number): boolean {
    const fixes = this.deps.store.list().flatMap((s) => {
      const t = clockFix(s, now);
      return t ? [{ id: s.id, t }] : [];
    });
    this.clockBackTicks = fixes.length > 0 ? this.clockBackTicks + 1 : 0;
    if (this.clockBackTicks * TICK_MS <= CLOCK_BACK_HOLD_MS) return false;
    for (const f of fixes) this.deps.store.setClock(f.id, f.t);
    this.clockBackTicks = 0;
    console.log(`[schedules] the PC clock was put back: ${fixes.length} schedule(s) moved to it`);
    return true;
  }

  private tickOnce(now: number): void {
    let changed = this.followClockBack(now);
    // 1. Too long waiting: skipped, before anything else is tried.
    for (const run of this.sorted()) {
      if (run.phase === 'pending' && now - run.slotAt > MAX_WAIT_MS) {
        this.finish(run, 'skipped', `3시간 동안 넣지 못했습니다${run.waitReason ? `: ${run.waitReason}` : ''}`);
        changed = true;
      }
    }
    // 2. Due slots: a run (slot and log row in one transaction), or missed.
    for (const s of this.deps.store.list()) {
      const d = due(s, now);
      if (d.kind === 'none') continue;
      if (d.kind === 'fire') {
        const runId = this.deps.store.claimSlot(s.id, d.slot, { ...this.newRun(s, now, false), slotAt: d.slot });
        if (runId !== null) { this.track(s, runId, d.slot, false); changed = true; }
        continue;
      }
      const label = this.labelOf(this.deps.sessions.getSession(s.sessionId), s.targetLabel);
      const reason = '그 시간에 앱이 꺼져 있었거나 PC가 절전 상태였습니다';
      const runId = this.deps.store.claimSlot(s.id, d.slot, {
        ...this.newRun(s, now, false), slotAt: d.slot, targetLabel: label, outcome: 'missed', reason,
      });
      if (runId === null) continue;
      if (s.when.kind === 'once') this.deps.store.setEnabled(s.id, false);
      this.notice({ kind: 'missed', name: s.name, label, reason });
      changed = true;
    }
    // 3. One step for each run that is not busy.
    for (const run of this.sorted()) {
      if (run.phase === 'pending' && this.step(run, now)) changed = true;
    }
    if (changed) {
      this.deps.store.pruneRuns(RUNS_KEEP);
      this.emit({ t: 'changed' });
    }
  }

  /** True when something a viewer sees changed. */
  private step(run: ActiveRun, now: number): boolean {
    const gone = this.unwanted(run);
    if (gone) { this.finish(run, 'skipped', gone, false); return true; }
    const s = this.decidePaced(run, now);
    switch (s.do) {
      case 'wait': {
        if (run.waitReason === s.reason) return false;
        run.waitReason = s.reason;
        return true;
      }
      case 'fail':
        this.finish(run, 'failed', s.reason);
        return true;
      case 'reopen':
        this.hold(run);
        run.phase = 'reopening';
        run.waitReason = null;
        this.guard(run, this.reopen(run, s.how));
        return true;
      case 'deliver':
        this.hold(run);
        run.phase = 'delivering';
        run.waitReason = null;
        this.guard(run, this.deliver(run));
        return true;
    }
  }

  /** decide, with busy tabs looked at only every BUSY_RECHECK_MS (pace) —
   *  except a tab this run reopened itself: nobody else is at work in it,
   *  and a 10-minute hold could let 대기 전환 close it before the prompt. */
  private decidePaced(run: ActiveRun, now: number): Step {
    const s = this.decide(run, now);
    if (run.reopenedAt !== null) return s;
    const paced = pace(s, run.lookAt, now);
    run.lookAt = paced.lookAt;
    return paced.step;
  }

  /** What to do with `run` now, from what is known about its tab. */
  private decide(run: ActiveRun, now: number): Step {
    const holder = this.holds.get(run.sessionId);
    return nextStep(this.factsFor(run.sessionId, run, now, {
      heldByOther: holder !== undefined && holder !== run.runId,
      ownKeysAt: null,
    }), now, run.reopenedAt);
  }

  /** What is known about tab `id` now. `run`: the schedule run asking (null
   *  for an outside prompt); `ownKeysAt`: keys at or before it were typed by
   *  the remote web itself, so they are neither recent typing nor a draft. */
  private factsFor(id: string, run: ActiveRun | null, now: number, opts: { heldByOther: boolean; ownKeysAt: number | null }): TargetFacts {
    const sm = this.deps.sm;
    const row = this.deps.sessions.getSession(id);
    const running = row?.status === 'running';
    const work = running ? sm.workInfo(id) : null;
    let keyedAt = running ? sm.lastKeyedAt(id) : null;
    let draft = running && sm.hasDraft(id);
    if (keyedAt !== null && opts.ownKeysAt !== null && keyedAt <= opts.ownKeysAt) { keyedAt = null; draft = false; }
    return {
      row: row ? { id: row.id, status: row.status, tool: row.tool } : null,
      conversation: () => (row ? this.conversationCheck(row) : 'unknown-id'),
      cli: running ? sm.cliState(id) : null,
      work: work?.state ?? null,
      workSince: work?.since ?? null,
      keyedAt,
      draft,
      // Only a schedule's own run restarts for a stale draft (the remote web
      // never reopens a tab).
      ...(run ? {
        draftSince: draft ? sm.draftSince(id) : null,
        staleDraftMs: this.deps.staleDraftMs?.() ?? 0,
        restartBlock: () => this.restartBlock(id),
      } : {}),
      ready: running && sm.readyForInput(id, now),
      heldByOther: opts.heldByOther,
      shellUsers: () => {
        const users = sm.shellUsers(id);
        if (run && users !== null && users.length > 0) run.shellBusyAt = now;
        return users;
      },
      // Read before shellUsers runs: when the shell is free now, the last
      // time a program was seen in it.
      shellBusyAt: run?.shellBusyAt ?? null,
    };
  }

  /** Why tab `id`'s CLI may not be restarted to clear a stale draft, or
   *  null: the rule 대기 전환 ends a CLI by (IdleSuspendMonitor.unrest) — no
   *  background work, and no process it started that would die with it. */
  private restartBlock(id: string): string | null {
    const sm = this.deps.sm;
    if (this.deps.inBackground?.(id) === true || (sm.workInfo(id)?.background ?? 0) > 0) return '백그라운드 작업이 있어 다시 시작하지 않음';
    if (!sm.everWorked(id)) return null;
    const extra = sm.extraProcesses(id);
    if (extra === null) return '탭의 프로세스를 확인할 수 없어 다시 시작하지 않음';
    if (extra.length > 0) return `탭에서 다른 프로그램이 실행 중(${[...new Set(extra)].slice(0, 3).join(', ')})이라 다시 시작하지 않음`;
    return null;
  }

  // ── Prompts from outside (the remote web) ──────────────────────────────

  /** Why a prompt from outside (the remote web) can't go into tab `id` now, or
   *  null. The schedule's own checks (runStep.nextStep) without any reopen.
   *  `ownKeysAt`: when the remote web last typed keys into this tab — keys at
   *  or before it are its own, not the PC user's, so they neither count as
   *  recent typing nor as a draft. */
  outsideBlock(id: string, ownKeysAt: number | null): string | null {
    const row = this.deps.sessions.getSession(id);
    if (!row) return '탭을 찾을 수 없습니다';
    if (row.tool !== 'claude' && row.tool !== 'codex') return '지시는 Claude·Codex 탭만 됩니다';
    const hold = this.holdOf(id);
    if (hold === 'watching') return '예약으로 넣은 작업이 끝나기를 기다리는 중입니다';
    if (hold === 'using') return '예약이 이 탭에 프롬프트를 넣는 중입니다';
    const closed = '대기 중이거나 닫힌 탭은 원격에서 지시할 수 없습니다';
    if (row.status !== 'running' || this.deps.sm.cliState(id) === 'gone') return closed;
    const now = this.deps.now();
    const s = nextStep(this.factsFor(id, null, now, { heldByOther: false, ownKeysAt }), now, null);
    switch (s.do) {
      case 'deliver': return null;
      case 'reopen': return closed;
      case 'fail': return s.reason;
      case 'wait':
        if (s.reason === '작업 중') return '작업 중입니다. 끝난 뒤 보낼 수 있습니다';
        if (s.reason === '승인·질문을 기다리는 중') return '승인·질문을 기다리는 중입니다. 번호를 입력해 보내세요';
        return s.reason;
    }
  }

  /** Who holds tab `id` right now: a schedule run that only follows the work
   *  its prompt started (until that ends, and WATCH_AFTER_DONE_MS more) is
   *  'watching'; one reopening the tab or putting its prompt in, or an outside
   *  prompt going in, is 'using'; nobody is null. */
  holdOf(id: string): 'using' | 'watching' | null {
    const holder = this.holds.get(id);
    if (holder === undefined) return null;
    return typeof holder === 'number' && this.active.get(holder)?.phase === 'watching' ? 'watching' : 'using';
  }

  /** Types `text` into tab `id` and presses Enter, the way a schedule does,
   *  holding the tab against schedule runs meanwhile. */
  async deliverOutside(id: string, text: string, ownKeysAt: number | null): Promise<OutsideResult> {
    if (text.trim().length === 0) return { ok: false, reason: '보낼 글이 없습니다' };
    if (text.length > 8000) return { ok: false, reason: '글이 너무 깁니다(8000자까지)' };
    const reason = this.outsideBlock(id, ownKeysAt);
    if (reason !== null) return { ok: false, reason };
    const tool = this.deps.sessions.getSession(id)?.tool === 'codex' ? 'codex' : 'claude';
    const token = `outside:${++this.outsideSeq}`;
    this.holds.set(id, token);
    try {
      const result = await this.deps.sm.deliverPrompt(id, pasteBytes(tool, text, this.deps.win32Input), () => true);
      if (result === 'sent') return { ok: true };
      return { ok: false, reason: deliverFailure(result) };
    } finally {
      if (this.holds.get(id) === token) this.holds.delete(id);
    }
  }
  /** Why `run` should stop before its prompt goes in (its schedule was
   *  removed, or turned off — a manual run goes on), or null. */
  private unwanted(run: ActiveRun): string | null {
    const s = this.deps.store.get(run.scheduleId);
    if (!s) return '예약을 지웠습니다';
    if (!s.enabled && !run.manual) return '예약을 껐습니다';
    return null;
  }

  /** A reopen or delivery that throws (the data folder gone, a PTY write
   *  failing) ends its run instead of holding the tab for good. */
  private guard(run: ActiveRun, work: Promise<void>): void {
    work.catch((err: unknown) => {
      console.error('[schedules] run failed:', err);
      if (!this.active.has(run.runId)) return;
      try {
        this.finish(run, 'failed', `처리 중 오류: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        this.endWatch(run); // the log row stays 'waiting'; the next start marks it interrupted
      }
      this.changed();
    });
  }

  /** A timer's work, with the same guard (a throw there is uncaught). */
  private later(run: ActiveRun, ms: number, fn: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      run.timer = null;
      try { fn(); } catch (err) {
        console.error('[schedules] run timer failed:', err);
        this.endWatch(run);
        this.changed();
      }
    }, ms);
  }

  private async reopen(run: ActiveRun, how: ReopenHow): Promise<void> {
    const sm = this.deps.sm;
    const before = this.deps.sessions.getSession(run.sessionId);
    if (!before) { this.finish(run, 'failed', '대상 탭을 찾을 수 없습니다'); this.changed(); return; }
    let blocked: string | null;
    try {
      blocked = await this.deps.prepareStart(before.tool, before.command ?? before.tool);
    } catch (err) {
      blocked = `CLI를 준비하지 못했습니다: ${(err as Error).message}`;
    }
    if (!this.active.has(run.runId) || this.stopped) return;
    const back = (reason: string | null): void => {
      run.phase = 'pending';
      run.waitReason = reason;
      this.release(run);
      this.changed();
    };
    if (blocked) { back(blocked); return; }
    const gone = this.unwanted(run);
    if (gone) { this.finish(run, 'skipped', gone, false); this.changed(); return; }
    // Decide again: meanwhile the user may have reopened it, started work or
    // typed into its shell. Only the same reopen goes ahead. Paced like a
    // tick, so work seen only here still sets the next 10-minute check.
    const again = this.decidePaced(run, this.deps.now());
    if (again.do !== 'reopen' || again.how !== how) { back(again.do === 'wait' ? again.reason : null); return; }
    const id = run.sessionId;
    let newId: string | null = null;
    try {
      newId = how === 'restore' ? sm.acceptRestore(id, REOPEN_DIM, 'schedule')
        : how === 'restart' ? sm.restart(id, REOPEN_DIM, 'schedule')
          : sm.reopenExited(id, REOPEN_DIM, 'schedule');
    } catch (err) {
      this.finish(run, 'failed', `다시 열지 못했습니다: ${(err as Error).message}`);
      this.changed();
      return;
    }
    if (!this.active.has(run.runId)) return;
    if (!newId) { this.finish(run, 'failed', '같은 대화로 다시 열지 못했습니다'); this.changed(); return; }
    this.retargetRun(run, newId);
    run.reopenedAt = this.deps.now();
    if (again.draft) run.clearedDraft = true;
    run.phase = 'pending';
    if (this.deps.sessions.getSession(newId)?.status !== 'running') {
      this.finish(run, 'failed', '다시 연 탭이 실행 중이 아닙니다');
    }
    this.changed();
  }

  private async deliver(run: ActiveRun): Promise<void> {
    const row = this.deps.sessions.getSession(run.sessionId);
    const tool = row?.tool === 'codex' ? 'codex' : 'claude';
    const result = await this.deps.sm.deliverPrompt(run.sessionId, pasteBytes(tool, run.prompt, this.deps.win32Input),
      () => this.unwanted(run) === null);
    if (!this.active.has(run.runId) || this.stopped) return;
    if (result === 'cancelled') {
      this.finish(run, 'skipped', `${this.unwanted(run) ?? '예약을 껐습니다'}(입력창에 붙여넣은 글이 남아 있을 수 있음)`, false);
      this.changed();
      return;
    }
    if (result !== 'sent') {
      this.finish(run, 'failed', deliverFailure(result));
      this.changed();
      return;
    }
    const now = this.deps.now();
    this.deps.store.updateRun(run.runId, {
      outcome: 'delivered', deliveredAt: now, sessionId: run.sessionId,
      reason: run.clearedDraft ? '입력창의 오래된 쓰다 만 글을 지우려고 CLI를 다시 시작함' : null,
    });
    if (run.once && !run.manual) this.deps.store.setEnabled(run.scheduleId, false);
    run.phase = 'watching';
    run.timer = this.later(run, START_CHECK_MS, () => {
      if (!this.active.has(run.runId) || run.sawWorking) return;
      const reason = '넣었지만 작업이 시작되지 않았습니다(입력이 제출되지 않았을 수 있음)';
      this.deps.store.updateRun(run.runId, { reason });
      this.notice({ kind: 'failed', name: run.name, label: run.label, reason });
      this.endWatch(run);
      this.changed();
    });
    this.changed();
  }

  // ── Following the tab ──────────────────────────────────────────────────

  private onReplaced(oldId: string, newId: string): void {
    const moved = this.deps.store.retarget(oldId, newId);
    let changed = moved > 0;
    for (const run of this.active.values()) {
      if (run.sessionId === oldId) { this.retargetRun(run, newId); changed = true; }
    }
    if (changed) this.changed();
  }

  private retargetRun(run: ActiveRun, newId: string): void {
    if (run.sessionId === newId) return;
    if (this.holds.get(run.sessionId) === run.runId) {
      this.holds.delete(run.sessionId);
      this.holds.set(newId, run.runId);
    }
    run.sessionId = newId;
    run.shellBusyAt = null; // a new tab, a new shell
  }

  /** The work a delivered prompt started: its end goes in the log, then the
   *  tab is free for the next run. */
  private onWorkState(sid: string, info: WorkInfo | null): void {
    for (const run of [...this.active.values()]) {
      if (run.phase !== 'watching' || run.sessionId !== sid) continue;
      if (info === null) { this.endWatch(run); this.changed(); continue; }
      if (info.state === 'working') { run.sawWorking = true; continue; }
      if (!run.sawWorking) continue;
      if (info.state === 'done') {
        this.deps.store.updateRun(run.runId, { workState: 'done', workEndAt: info.since });
        // claude may turn done into input a moment later (a late prompt).
        if (run.timer) clearTimeout(run.timer);
        run.timer = this.later(run, WATCH_AFTER_DONE_MS, () => { this.endWatch(run); this.changed(); });
        this.changed();
      } else if (info.state === 'input') {
        this.deps.store.updateRun(run.runId, { workState: 'input', workEndAt: info.since });
        this.endWatch(run);
        this.changed();
      } else {
        // A run too short to be work.
        this.endWatch(run);
        this.changed();
      }
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private newRun(s: ScheduleRow, now: number, manual: boolean): NewRun {
    return {
      scheduleId: s.id, scheduleName: s.name,
      targetLabel: this.labelOf(this.deps.sessions.getSession(s.sessionId), s.targetLabel),
      slotAt: now, manual, startedAt: now, deliveredAt: null, sessionId: s.sessionId, outcome: 'waiting',
      reason: null, workState: null, workEndAt: null,
    };
  }

  private track(s: ScheduleRow, runId: number, slotAt: number, manual: boolean): void {
    this.active.set(runId, {
      runId, scheduleId: s.id, name: s.name,
      label: this.labelOf(this.deps.sessions.getSession(s.sessionId), s.targetLabel),
      prompt: s.prompt, sessionId: s.sessionId, slotAt, manual, once: s.when.kind === 'once',
      phase: 'pending', reopenedAt: null, lookAt: null, shellBusyAt: null, waitReason: null, sawWorking: false, timer: null,
    });
  }

  private hold(run: ActiveRun): void {
    this.holds.set(run.sessionId, run.runId);
  }

  private release(run: ActiveRun): void {
    if (this.holds.get(run.sessionId) === run.runId) this.holds.delete(run.sessionId);
  }

  private endWatch(run: ActiveRun): void {
    if (run.timer) { clearTimeout(run.timer); run.timer = null; }
    this.release(run);
    this.active.delete(run.runId);
  }

  /** A run that ends without (or before) its prompt going in. */
  private finish(run: ActiveRun, outcome: Exclude<RunOutcome, 'waiting' | 'delivered'>, reason: string, notify = true): void {
    this.deps.store.updateRun(run.runId, { outcome, reason, sessionId: run.sessionId });
    if (run.once && !run.manual) this.deps.store.setEnabled(run.scheduleId, false);
    this.endWatch(run);
    if (notify && (outcome === 'skipped' || outcome === 'failed')) {
      this.notice({ kind: outcome, name: run.name, label: run.label, reason });
    }
  }

  private scoped(id: string, sessionId?: string): ScheduleRow | null {
    const s = this.deps.store.get(id);
    if (!s) return null;
    return sessionId === undefined || s.sessionId === sessionId ? s : null;
  }

  private conversationCheck(row: SessionRow): ConversationCheck {
    const conv = this.deps.sm.conversationOf(row);
    if (!conv) return 'unknown-id';
    const rec = row.tool === 'codex' ? this.deps.records.codex(conv) : this.deps.records.claude(conv, row.cwd);
    return rec === 'absent' ? 'absent' : 'known';
  }

  private labelOf(row: SessionRow | null, fallback: string | null): string | null {
    if (!row) return fallback;
    return row.tabLabel ?? (basename(row.cwd) || fallback);
  }

  private targetState(row: SessionRow | null): TargetState {
    if (!row) return 'gone';
    if (row.status === 'running') return this.deps.sm.cliState(row.id) === 'gone' ? 'cli-off' : 'running';
    if (row.status === 'orphaned') return row.standbyAt !== null ? 'standby' : 'closed';
    return 'closed';
  }

  private view(s: ScheduleRow, now: number): ScheduleView {
    const row = this.deps.sessions.getSession(s.sessionId);
    const run = [...this.active.values()].find((r) => r.scheduleId === s.id && r.phase !== 'watching');
    const lastRun = this.deps.store.listRuns(1, [s.id])[0] ?? null;
    const watched = lastRun !== null && [...this.active.values()]
      .some((r) => r.runId === lastRun.id && r.phase === 'watching');
    return {
      id: s.id, name: s.name, when: s.when, prompt: s.prompt, enabled: s.enabled, createdAt: s.createdAt,
      nextAt: s.enabled ? nextSlot(s.when, now) : null,
      target: { sessionId: s.sessionId, label: this.labelOf(row, s.targetLabel), state: this.targetState(row) },
      running: run ? { waitingReason: run.waitReason } : null,
      watching: watched,
      lastRun,
    };
  }

  private sorted(): ActiveRun[] {
    return [...this.active.values()].sort((a, b) => a.runId - b.runId);
  }

  private notice(n: Notice): void {
    if (this.listeners.size === 0) {
      this.queued.push(n);
      if (this.queued.length > NOTICE_QUEUE_MAX) this.queued.shift();
      return;
    }
    this.emit({ t: 'notice', ...n });
  }

  private changed(): void {
    this.emit({ t: 'changed' });
  }

  private emit(e: ScheduleEvent): void {
    for (const cb of this.listeners) {
      try { cb(e); } catch (err) { console.error('[schedules] listener threw:', err); }
    }
  }
}
