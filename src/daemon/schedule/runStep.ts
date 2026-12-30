/**
 * One step of a tab schedule run, as a pure decision over what is known about
 * the target tab right now. ScheduleService gathers the facts and carries the
 * step out. Order matters: a tab another run holds is left alone; a running
 * tab at work is never restarted, nor one whose shell the user may be using
 * after the CLI exited; a reopen happens only on the same conversation; then
 * the prompt waits for the CLI to be idle, the user to be away and the CLI to
 * be ready — a draft left untouched long enough is cleared by a restart
 * (staleDraft). A busy tab (the CLI working, a program in its shell) is looked at
 * again only every BUSY_RECHECK_MS (pace).
 */
import { MIN_RUN_MS } from '../session/workState.js';
import { BUSY_RECHECK_MS, KEYED_QUIET_MS, READY_TIMEOUT_MS, SHELL_QUIET_MS } from './constants.js';

export type ConversationCheck = 'known' | 'absent' | 'unknown-id';

export interface TargetFacts {
  row: { id: string; status: 'running' | 'orphaned' | 'exited'; tool: string } | null;
  /** Asked only when a reopen is due (it reads the CLI's session folders). */
  conversation: () => ConversationCheck;
  /** Running rows: the CLI in the tab (SessionManager.cliState). */
  cli: 'starting' | 'up' | 'gone' | null;
  work: 'idle' | 'working' | 'done' | 'input' | null;
  /** When the current work state began (WorkInfo.since). */
  workSince: number | null;
  keyedAt: number | null;
  draft: boolean;
  /** While `draft`: when the composer was last touched
   *  (SessionManager.draftSince). */
  draftSince?: number | null;
  /** A draft untouched this long is cleared by restarting the CLI on the same
   *  conversation (유휴 탭 자동 종료's minutes). Unset or 0: a draft only waits (the
   *  remote web, which never reopens). */
  staleDraftMs?: number;
  /** Asked only then: why the CLI can't be restarted now (the rule 유휴 탭 자동 종료
   *  ends a CLI by: background work, a process it left), or null. */
  restartBlock?: () => string | null;
  ready: boolean;
  /** Another run of the same tab holds it (one run per tab at a time). */
  heldByOther: boolean;
  /** Running rows whose CLI is gone: what else runs in the tab's shell (a
   *  restart would end it); null = can't tell. Asked only then. */
  shellUsers: () => string[] | null;
  /** When this run last saw a program in the tab's shell (null = never). */
  shellBusyAt: number | null;
}

export type ReopenHow = 'restore' | 'restart' | 'recreate';

export type Step =
  /** `busy`: the tab is at work (paced: looked at again every BUSY_RECHECK_MS). */
  | { do: 'wait'; reason: string; busy?: true }
  /** `draft`: a restart to clear a stale draft from the composer. */
  | { do: 'reopen'; how: ReopenHow; draft?: true }
  | { do: 'deliver' }
  | { do: 'fail'; reason: string };

/** `reopenedAt`: when this run reopened the tab itself (null if it did not). */
export function nextStep(f: TargetFacts, now: number, reopenedAt: number | null): Step {
  const r = f.row;
  if (!r) return { do: 'fail', reason: '대상 탭을 찾을 수 없습니다' };
  if (r.tool !== 'claude' && r.tool !== 'codex') return { do: 'fail', reason: '예약은 Claude·Codex 탭만 됩니다' };
  if (f.heldByOther) return { do: 'wait', reason: '같은 탭의 다른 예약 차례' };
  // A running tab that is working is never restarted, whatever its title says.
  // It counts as busy (paced) once the work has gone on MIN_RUN_MS: codex
  // blinks its spinner at start-up, which is not work.
  if (r.status === 'running' && f.work === 'working') {
    const busy = f.workSince !== null && now - f.workSince >= MIN_RUN_MS;
    return busy ? { do: 'wait', reason: '작업 중', busy: true } : { do: 'wait', reason: '작업 중' };
  }
  if (r.status !== 'running' || f.cli === 'gone') {
    if (reopenedAt !== null) return { do: 'fail', reason: '다시 연 탭(CLI)이 닫혔습니다' };
    const conv = f.conversation();
    if (conv === 'unknown-id') return { do: 'fail', reason: '이 탭은 대화 ID를 몰라 같은 대화로 다시 열 수 없습니다' };
    if (conv === 'absent') return { do: 'fail', reason: '이전 대화 기록이 없어 다시 열지 않았습니다' };
    if (r.status === 'running') {
      // The CLI exited but the tab's shell lives: the user may be using it.
      // A restart ends everything in it, so only an unused shell is restarted.
      // What runs in it is asked first, on every check, so a program's end is
      // seen (shellBusyAt) even while recent keys or a draft hold the run.
      const users = f.shellUsers();
      if (users === null) return { do: 'wait', reason: '탭의 셸에서 무엇이 실행 중인지 확인할 수 없음' };
      if (users.length > 0) {
        return { do: 'wait', reason: `탭의 셸에서 다른 프로그램이 실행 중(${[...new Set(users)].slice(0, 3).join(', ')})`, busy: true };
      }
      if (f.keyedAt !== null && now - f.keyedAt < KEYED_QUIET_MS) return { do: 'wait', reason: '최근에 입력한 내용이 있음' };
      if (f.draft) return { do: 'wait', reason: '셸 입력줄에 쓰다 만 명령이 있는 것 같음' };
      // The user may be reading what it printed, about to type the next command.
      if (f.shellBusyAt !== null && now - f.shellBusyAt < SHELL_QUIET_MS) {
        return { do: 'wait', reason: '탭의 셸에서 실행하던 프로그램이 끝난 지 2분이 안 됨' };
      }
    }
    return { do: 'reopen', how: r.status === 'running' ? 'restart' : r.status === 'exited' ? 'recreate' : 'restore' };
  }
  if (f.work === 'input') return { do: 'wait', reason: '승인·질문을 기다리는 중' };
  if (f.keyedAt !== null && now - f.keyedAt < KEYED_QUIET_MS) return { do: 'wait', reason: '최근에 입력한 내용이 있음' };
  if (f.draft) return staleDraft(f, now, reopenedAt) ?? { do: 'wait', reason: '입력창에 쓰다 만 글이 있는 것 같음' };
  if (!f.ready) {
    if (reopenedAt !== null && now - reopenedAt > READY_TIMEOUT_MS) {
      return { do: 'fail', reason: '다시 연 CLI가 2분 안에 준비되지 않았습니다' };
    }
    return { do: 'wait', reason: 'CLI 준비 중' };
  }
  return { do: 'deliver' };
}

/**
 * A draft left untouched for staleDraftMs (the user decided, 2026-12-12: the
 * same minutes as 유휴 탭 자동 종료) no longer holds the run: the CLI is restarted
 * on the same conversation, which empties its composer — the draft is lost —
 * and the prompt goes into the fresh one. Never pasted on top of it (that
 * would submit both). Only once per run, and only when 유휴 탭 자동 종료's rule would
 * end the CLI too. Null: just wait.
 */
function staleDraft(f: TargetFacts, now: number, reopenedAt: number | null): Step | null {
  const ms = f.staleDraftMs ?? 0;
  if (ms <= 0 || reopenedAt !== null || f.draftSince == null || now - f.draftSince < ms) return null;
  const base = '입력창에 오래된 쓰다 만 글이 있는 것 같음';
  if (f.conversation() !== 'known') return { do: 'wait', reason: `${base} · 같은 대화로 다시 시작할 수 없음` };
  const why = f.restartBlock ? f.restartBlock() : '다시 시작해도 되는지 알 수 없음';
  if (why !== null) return { do: 'wait', reason: `${base} · ${why}` };
  return { do: 'reopen', how: 'restart', draft: true };
}

/** HH:MM, this PC's local time. */
function hm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Busy-tab pacing. The first busy wait a run meets sets its next check
 * BUSY_RECHECK_MS on (`lookAt`); until then the run neither reopens nor
 * delivers, even if the tab is free by then, and a check that finds the tab
 * busy again sets the next one. Other waits (keys, a draft, readiness) are
 * not paced. Returns the step to take and the run's new `lookAt`.
 */
export function pace(s: Step, lookAt: number | null, now: number): { step: Step; lookAt: number | null } {
  if (s.do === 'wait' && s.busy) {
    const next = lookAt === null || now >= lookAt ? now + BUSY_RECHECK_MS : lookAt;
    return { step: { ...s, reason: `${s.reason} · ${hm(next)}에 다시 확인` }, lookAt: next };
  }
  if ((s.do === 'reopen' || s.do === 'deliver') && lookAt !== null && now < lookAt) {
    return { step: { do: 'wait', reason: `지금은 쉬는 중 · ${hm(lookAt)}에 다시 확인` }, lookAt };
  }
  return { step: s, lookAt };
}
