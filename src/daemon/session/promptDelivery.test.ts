import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventLog } from '../store/EventLog.js';
import {
  ENTER_MAX_WAIT_MS, ENTER_MIN_GAP_MS, ENTER_QUIET_MS, READY_MIN_AGE_MS, READY_QUIET_MS,
} from '../schedule/constants.js';
import { UNKNOWN } from './inputDraft.js';
import type { CliState } from './liveTab.js';
import { PromptDelivery, type DeliveryTab } from './promptDelivery.js';
import type { WorkInfo } from './workState.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(100_000); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const tab: DeliveryTab = {
    ptyId: 'pty-1', log: {} as EventLog, inputGen: 0, lastOutputAt: undefined, startedAt: 1, pasteMode: true, waits: null,
  };
  const state = {
    live: true,
    cli: 'up' as CliState | null,
    work: null as WorkInfo | null,
    resting: true,
  };
  const calls: string[] = [];
  const draft = { v: 0 };
  const typed = vi.fn();
  const written: string[] = [];
  const delivery = new PromptDelivery({
    now: () => Date.now(),
    live: (id) => (id === 't1' && state.live ? tab : undefined),
    events: {
      record: ((_sid: string, _log: unknown, input: { payload: { data: string } }) => { calls.push(`record:${JSON.stringify(input.payload.data)}`); return { seq: 1, ts: 1, kind: 'input', payload: input.payload }; }) as never,
      emit: (() => { calls.push('emit'); }) as never,
    },
    pty: { write: (_id, data) => { written.push(data); } },
    work: { get: () => state.work, titleState: () => ({ cliSeen: true, shellTitle: false, resting: state.resting }) },
    composer: { setDraft: (_id, n) => { draft.v = n; calls.push(`draft:${n === UNKNOWN ? 'unknown' : n}`); }, markTyped: () => { typed(); } },
    cliState: () => state.cli,
  });
  return { delivery, tab, state, draft, typed, written, calls };
}

describe('PromptDelivery.deliverPrompt', () => {
  it('pastes, waits for the output to go quiet, presses Enter, and the draft is empty again', async () => {
    const s = setup();
    const p = s.delivery.deliverPrompt('t1', 'hello');
    expect(s.written).toEqual(['hello']);
    expect(s.draft.v).toBe(UNKNOWN);
    await vi.advanceTimersByTimeAsync(ENTER_MIN_GAP_MS + ENTER_QUIET_MS + 10);
    await expect(p).resolves.toBe('sent');
    expect(s.written).toEqual(['hello', '\r']);
    expect(s.draft.v).toBe(0);
    expect(s.typed).toHaveBeenCalledTimes(1);
  });

  it('is told "no-pty" at once for a tab that is not live', async () => {
    const s = setup();
    s.state.live = false;
    await expect(s.delivery.deliverPrompt('t1', 'x')).resolves.toBe('no-pty');
    await expect(s.delivery.deliverPrompt('other', 'x')).resolves.toBe('no-pty');
    expect(s.written).toEqual([]);
  });

  it('a tab that ends while it waits answers "no-pty", and its pending waits can be cancelled', async () => {
    const s = setup();
    const p = s.delivery.deliverPrompt('t1', 'x');
    expect(s.tab.waits?.size).toBe(1);
    s.state.live = false;
    for (const cancel of [...s.tab.waits!]) cancel();
    await expect(p).resolves.toBe('no-pty');
    expect(s.written).toEqual(['x']);
  });

  it('a key of the user\'s meanwhile: no Enter ("interrupted")', async () => {
    const s = setup();
    const p = s.delivery.deliverPrompt('t1', 'x');
    s.tab.inputGen += 1;
    await vi.advanceTimersByTimeAsync(ENTER_MIN_GAP_MS + ENTER_QUIET_MS + 10);
    await expect(p).resolves.toBe('interrupted');
    expect(s.written).toEqual(['x']);
  });

  it('the CLI gone, busy, or the caller no longer wanting it: no Enter, the paste counts as a draft', async () => {
    const gone = setup();
    const a = gone.delivery.deliverPrompt('t1', 'x');
    gone.state.cli = 'gone';
    await vi.advanceTimersByTimeAsync(ENTER_MIN_GAP_MS + ENTER_QUIET_MS + 10);
    await expect(a).resolves.toBe('cli-gone');

    const busy = setup();
    const b = busy.delivery.deliverPrompt('t1', 'x');
    busy.state.work = { state: 'working', since: 1 };
    await vi.advanceTimersByTimeAsync(ENTER_MIN_GAP_MS + ENTER_QUIET_MS + 10);
    await expect(b).resolves.toBe('busy');
    expect(busy.draft.v).toBe(UNKNOWN);
    expect(busy.written).toEqual(['x']);

    const cancelled = setup();
    const c = cancelled.delivery.deliverPrompt('t1', 'x', () => false);
    await vi.advanceTimersByTimeAsync(ENTER_MIN_GAP_MS + ENTER_QUIET_MS + 10);
    await expect(c).resolves.toBe('cancelled');
    expect(cancelled.draft.v).toBe(UNKNOWN);
  });

  it('output that never goes quiet ends as "slow-echo" after the longest wait', async () => {
    const s = setup();
    const p = s.delivery.deliverPrompt('t1', 'x');
    const keepPrinting = setInterval(() => { s.tab.lastOutputAt = Date.now(); }, 50);
    await vi.advanceTimersByTimeAsync(ENTER_MAX_WAIT_MS + ENTER_MIN_GAP_MS + 1000);
    clearInterval(keepPrinting);
    await expect(p).resolves.toBe('slow-echo');
    expect(s.written).toEqual(['x']);
    expect(s.draft.v).toBe(UNKNOWN);
  });
});

describe('PromptDelivery.readyForInput', () => {
  it('needs a live tab that started a while ago, is up and resting, quiet, with bracketed paste on', () => {
    const s = setup();
    s.tab.startedAt = 1000;
    const late = 1000 + Math.max(READY_MIN_AGE_MS, READY_QUIET_MS) + 1;
    expect(s.delivery.readyForInput('t1', late)).toBe(true);
    expect(s.delivery.readyForInput('t1', 1000 + READY_MIN_AGE_MS - 1)).toBe(false);
    s.tab.lastOutputAt = late - 1;
    expect(s.delivery.readyForInput('t1', late)).toBe(false);
    s.tab.lastOutputAt = undefined;
    s.tab.pasteMode = false;
    expect(s.delivery.readyForInput('t1', late)).toBe(false);
    s.tab.pasteMode = true;
    s.state.resting = false;
    expect(s.delivery.readyForInput('t1', late)).toBe(false);
    s.state.resting = true;
    s.state.cli = 'starting';
    expect(s.delivery.readyForInput('t1', late)).toBe(false);
    s.state.cli = 'up';
    s.state.live = false;
    expect(s.delivery.readyForInput('t1', late)).toBe(false);
  });
});
