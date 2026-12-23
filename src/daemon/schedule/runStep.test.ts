import { describe, expect, it, vi } from 'vitest';
import { nextStep, pace, type Step, type TargetFacts } from './runStep.js';
import { BUSY_RECHECK_MS, KEYED_QUIET_MS, READY_TIMEOUT_MS, SHELL_QUIET_MS } from './constants.js';
import { MIN_RUN_MS } from '../session/workState.js';

const NOW = 10_000_000;
const facts = (over: Partial<TargetFacts> = {}): TargetFacts => ({
  row: { id: 't', status: 'running', tool: 'claude' },
  conversation: () => 'known',
  cli: 'up', work: 'idle', workSince: null, keyedAt: null, draft: false, ready: true, heldByOther: false,
  shellUsers: () => [], shellBusyAt: null,
  ...over,
});
const hm = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

describe('nextStep', () => {
  it('delivers to a ready, idle tab', () => {
    expect(nextStep(facts(), NOW, null)).toEqual({ do: 'deliver' });
    expect(nextStep(facts({ work: 'done' }), NOW, null)).toEqual({ do: 'deliver' });
  });

  it('fails without a row or for other tools', () => {
    expect(nextStep(facts({ row: null }), NOW, null)).toMatchObject({ do: 'fail' });
    expect(nextStep(facts({ row: { id: 't', status: 'running', tool: 'shell' } }), NOW, null)).toMatchObject({ do: 'fail' });
  });

  it('waits while another run holds the tab, before anything else', () => {
    expect(nextStep(facts({ heldByOther: true, row: { id: 't', status: 'orphaned', tool: 'claude' } }), NOW, null))
      .toEqual({ do: 'wait', reason: '같은 탭의 다른 예약 차례' });
  });

  it('a working tab is never restarted, even when its title looks like cmd', () => {
    expect(nextStep(facts({ work: 'working', workSince: NOW - MIN_RUN_MS, cli: 'gone' }), NOW, null))
      .toEqual({ do: 'wait', reason: '작업 중', busy: true });
  });

  it('work counts as busy (paced) only once it has gone on MIN_RUN_MS — not codex’s start-up blink', () => {
    expect(nextStep(facts({ work: 'working', workSince: NOW - MIN_RUN_MS + 1 }), NOW, null)).toEqual({ do: 'wait', reason: '작업 중' });
    expect(nextStep(facts({ work: 'working', workSince: null }), NOW, null)).toEqual({ do: 'wait', reason: '작업 중' });
  });

  it('reopens by status, only on a known conversation', () => {
    const conversation = vi.fn(() => 'known' as const);
    expect(nextStep(facts({ row: { id: 't', status: 'orphaned', tool: 'claude' }, conversation }), NOW, null)).toEqual({ do: 'reopen', how: 'restore' });
    expect(nextStep(facts({ row: { id: 't', status: 'exited', tool: 'codex' } }), NOW, null)).toEqual({ do: 'reopen', how: 'recreate' });
    expect(nextStep(facts({ cli: 'gone' }), NOW, null)).toEqual({ do: 'reopen', how: 'restart' });
    expect(nextStep(facts({ cli: 'gone', conversation: () => 'unknown-id' }), NOW, null)).toMatchObject({ do: 'fail' });
    expect(nextStep(facts({ cli: 'gone', conversation: () => 'absent' }), NOW, null))
      .toEqual({ do: 'fail', reason: '이전 대화 기록이 없어 다시 열지 않았습니다' });
    expect(conversation).toHaveBeenCalledTimes(1);
  });

  it('a CLI that exited back to its shell: restarted only when nobody uses the shell', () => {
    const gone = (over: Partial<TargetFacts>) => nextStep(facts({ cli: 'gone', ...over }), NOW, null);
    expect(gone({ keyedAt: NOW - 1000 })).toEqual({ do: 'wait', reason: '최근에 입력한 내용이 있음' });
    expect(gone({ draft: true })).toEqual({ do: 'wait', reason: '셸 입력줄에 쓰다 만 명령이 있는 것 같음' });
    expect(gone({ shellUsers: () => ['node.exe', 'node.exe', 'npm.exe'] }))
      .toEqual({ do: 'wait', reason: '탭의 셸에서 다른 프로그램이 실행 중(node.exe, npm.exe)', busy: true });
    expect(gone({ shellUsers: () => null })).toEqual({ do: 'wait', reason: '탭의 셸에서 무엇이 실행 중인지 확인할 수 없음' });
    expect(gone({ keyedAt: NOW - KEYED_QUIET_MS })).toEqual({ do: 'reopen', how: 'restart' });
    // A program the run saw in the shell must have ended 2 minutes ago.
    expect(gone({ shellBusyAt: NOW - SHELL_QUIET_MS + 1 }))
      .toEqual({ do: 'wait', reason: '탭의 셸에서 실행하던 프로그램이 끝난 지 2분이 안 됨' });
    expect(gone({ shellBusyAt: NOW - SHELL_QUIET_MS })).toEqual({ do: 'reopen', how: 'restart' });
    // The shell is asked first, so a program is seen even while keys or a draft hold the run.
    const asked = vi.fn(() => ['npm.exe']);
    expect(gone({ keyedAt: NOW - 1000, draft: true, shellUsers: asked })).toMatchObject({ busy: true });
    expect(asked).toHaveBeenCalledTimes(1);
    // A closed tab has no shell to ask about.
    const shellUsers = vi.fn(() => ['x.exe']);
    expect(nextStep(facts({ row: { id: 't', status: 'orphaned', tool: 'claude' }, shellUsers }), NOW, null)).toEqual({ do: 'reopen', how: 'restore' });
    expect(shellUsers).not.toHaveBeenCalled();
  });

  it('does not look at the conversation when no reopen is needed', () => {
    const conversation = vi.fn(() => 'known' as const);
    nextStep(facts({ conversation }), NOW, null);
    nextStep(facts({ conversation, work: 'working' }), NOW, null);
    expect(conversation).not.toHaveBeenCalled();
  });

  it('a tab this run reopened that closed again fails', () => {
    expect(nextStep(facts({ row: { id: 't', status: 'orphaned', tool: 'claude' } }), NOW, NOW - 1000)).toMatchObject({ do: 'fail' });
  });

  it('waits for input, recent keys, a draft, readiness — in that order', () => {
    expect(nextStep(facts({ work: 'input', keyedAt: NOW, draft: true, ready: false }), NOW, null)).toMatchObject({ reason: '승인·질문을 기다리는 중' });
    expect(nextStep(facts({ keyedAt: NOW - 1000, draft: true, ready: false }), NOW, null)).toMatchObject({ reason: '최근에 입력한 내용이 있음' });
    expect(nextStep(facts({ keyedAt: NOW - KEYED_QUIET_MS, draft: true, ready: false }), NOW, null)).toMatchObject({ reason: '입력창에 쓰다 만 글이 있는 것 같음' });
    expect(nextStep(facts({ ready: false }), NOW, null)).toEqual({ do: 'wait', reason: 'CLI 준비 중' });
  });

  it('a draft untouched for staleDraftMs: restart on the same conversation (schedules only)', () => {
    const MS = 10 * 60_000;
    const stale = { draft: true, keyedAt: NOW - MS, draftSince: NOW - MS, staleDraftMs: MS, restartBlock: () => null };
    expect(nextStep(facts(stale), NOW, null)).toEqual({ do: 'reopen', how: 'restart', draft: true });
    // Fresher, no staleness given (the remote web), or already reopened: wait.
    const waitDraft = { do: 'wait', reason: '입력창에 쓰다 만 글이 있는 것 같음' };
    expect(nextStep(facts({ ...stale, draftSince: NOW - MS + 1 }), NOW, null)).toEqual(waitDraft);
    expect(nextStep(facts({ ...stale, staleDraftMs: 0 }), NOW, null)).toEqual(waitDraft);
    expect(nextStep(facts(stale), NOW, NOW - 1000)).toEqual(waitDraft);
    // Recent keys still come first.
    expect(nextStep(facts({ ...stale, keyedAt: NOW - 1000 }), NOW, null)).toMatchObject({ reason: '최근에 입력한 내용이 있음' });
    // Not when the CLI must not be ended, or can't resume its own conversation.
    expect(nextStep(facts({ ...stale, restartBlock: () => '백그라운드 작업이 있어 다시 시작하지 않음' }), NOW, null))
      .toEqual({ do: 'wait', reason: '입력창에 오래된 쓰다 만 글이 있는 것 같음 · 백그라운드 작업이 있어 다시 시작하지 않음' });
    expect(nextStep(facts({ ...stale, conversation: () => 'absent' }), NOW, null))
      .toEqual({ do: 'wait', reason: '입력창에 오래된 쓰다 만 글이 있는 것 같음 · 같은 대화로 다시 시작할 수 없음' });
    // A question on screen still waits for the user.
    expect(nextStep(facts({ ...stale, work: 'input' }), NOW, null)).toMatchObject({ reason: '승인·질문을 기다리는 중' });
  });

  it('a reopened CLI that never gets ready fails after the limit', () => {
    expect(nextStep(facts({ ready: false, cli: 'starting' }), NOW, NOW - READY_TIMEOUT_MS)).toEqual({ do: 'wait', reason: 'CLI 준비 중' });
    expect(nextStep(facts({ ready: false, cli: 'starting' }), NOW, NOW - READY_TIMEOUT_MS - 1)).toMatchObject({ do: 'fail' });
    // Not when it is busy for another reason (the user works in it).
    expect(nextStep(facts({ ready: false, keyedAt: NOW - 10 }), NOW, NOW - READY_TIMEOUT_MS - 1)).toMatchObject({ do: 'wait' });
  });
});

describe('pace', () => {
  const busy: Step = { do: 'wait', reason: '작업 중', busy: true };
  const deliver: Step = { do: 'deliver' };

  it('the first busy wait sets the next check BUSY_RECHECK_MS on and names it', () => {
    const next = NOW + BUSY_RECHECK_MS;
    expect(pace(busy, null, NOW)).toEqual({ step: { ...busy, reason: `작업 중 · ${hm(next)}에 다시 확인` }, lookAt: next });
    // Still busy before then: the same check.
    expect(pace(busy, next, NOW + 5_000).lookAt).toBe(next);
  });

  it('a free tab waits for the check; at it, the step goes ahead', () => {
    const next = NOW + BUSY_RECHECK_MS;
    expect(pace(deliver, next, next - 1))
      .toEqual({ step: { do: 'wait', reason: `지금은 쉬는 중 · ${hm(next)}에 다시 확인` }, lookAt: next });
    expect(pace({ do: 'reopen', how: 'restart' }, next, next - 1).step).toMatchObject({ do: 'wait' });
    expect(pace(deliver, next, next)).toEqual({ step: deliver, lookAt: next });
  });

  it('busy again at the check: the next check', () => {
    const next = NOW + BUSY_RECHECK_MS;
    expect(pace(busy, next, next + 3_000).lookAt).toBe(next + 3_000 + BUSY_RECHECK_MS);
  });

  it('other waits and failures are not paced', () => {
    const keys: Step = { do: 'wait', reason: '최근에 입력한 내용이 있음' };
    expect(pace(keys, null, NOW)).toEqual({ step: keys, lookAt: null });
    expect(pace(keys, NOW + 1_000, NOW)).toEqual({ step: keys, lookAt: NOW + 1_000 });
    expect(pace(deliver, null, NOW)).toEqual({ step: deliver, lookAt: null });
    const failed: Step = { do: 'fail', reason: 'x' };
    expect(pace(failed, NOW + 1_000, NOW)).toEqual({ step: failed, lookAt: NOW + 1_000 });
  });
});
