import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import SchedulePanel from './SchedulePanel.svelte';
import { scheduleStore } from '../stores/scheduleStore.svelte';
import type { ScheduleRunView, ScheduleView } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let onClose: ReturnType<typeof vi.fn>;

const sched: ScheduleView = {
  id: 's1', name: '야간 점검', kind: 'daily', timeHm: '22:03', days: null, onceAt: null,
  prompt: 'p', enabled: true, createdAt: '2026-12-01T00:00:00Z', nextAt: null,
  target: { sessionId: 't1', label: 'api', state: 'running' }, running: null, watching: false, lastRun: null,
};

const runButton = (): HTMLButtonElement =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '지금 실행') as HTMLButtonElement;
const dialogButton = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('.overlay button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

beforeEach(() => {
  document.body.innerHTML = '';
  vi.spyOn(scheduleStore, 'load').mockResolvedValue();
  vi.spyOn(scheduleStore, 'loadRuns').mockResolvedValue();
  vi.spyOn(scheduleStore, 'runNow').mockResolvedValue();
  scheduleStore.schedules = [sched];
  scheduleStore.runs = [];
  onClose = vi.fn();
  mounted = mount(SchedulePanel, { target: document.body, props: { onClose } });
  flushSync();
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.restoreAllMocks();
});

describe('SchedulePanel — 지금 실행', () => {
  it('asks first, naming the schedule and its tab, and runs nothing yet', () => {
    runButton().click();
    flushSync();
    const text = document.querySelector('.overlay')?.textContent ?? '';
    expect(text).toContain('야간 점검');
    expect(text).toContain('api');
    expect(scheduleStore.runNow).not.toHaveBeenCalled();
  });

  it('runs on 실행', async () => {
    runButton().click();
    flushSync();
    dialogButton('실행')!.click();
    flushSync();
    await Promise.resolve();
    expect(scheduleStore.runNow).toHaveBeenCalledWith('s1');
    expect(document.querySelector('.overlay')).toBeNull();
  });

  it('취소 runs nothing and keeps the panel open', () => {
    runButton().click();
    flushSync();
    dialogButton('취소')!.click();
    flushSync();
    expect(scheduleStore.runNow).not.toHaveBeenCalled();
    expect(document.querySelector('.overlay')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape closes the dialog, not the panel', () => {
    runButton().click();
    flushSync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('SchedulePanel — the work a delivered prompt started', () => {
  const run: ScheduleRunView = {
    id: 7, scheduleId: 's1', scheduleName: '야간 점검', targetLabel: 'api',
    slotAt: '2026-12-10T13:00:00Z', manual: true, startedAt: '2026-12-10T13:00:00Z',
    deliveredAt: '2026-12-10T13:00:05Z', sessionId: 't1', outcome: 'delivered', reason: null,
    workState: null, workEndAt: null,
  };
  const stateLine = (): string => document.querySelector('section.sched .state')?.textContent ?? '';
  const runsTab = (): void => {
    ([...document.querySelectorAll('[role=tab]')].find((b) => b.textContent?.trim() === '실행 기록') as HTMLButtonElement).click();
    flushSync();
  };

  it('still followed by the daemon: 작업 중, in the list and in the run log (12-10 VM: it said 끝을 확인하지 못함)', () => {
    scheduleStore.schedules = [{ ...sched, lastRun: run, watching: true }];
    scheduleStore.runs = [run];
    flushSync();
    expect(stateLine()).toContain('작업 중');
    expect(stateLine()).not.toContain('끝을 확인하지 못함');
    runsTab();
    expect(document.querySelector('section.run .state')?.textContent).toBe('작업 중');
  });

  it('no longer followed and no end seen: 끝을 확인하지 못함', () => {
    scheduleStore.schedules = [{ ...sched, lastRun: run, watching: false }];
    scheduleStore.runs = [run];
    flushSync();
    expect(stateLine()).toContain('끝을 확인하지 못함');
    runsTab();
    expect(document.querySelector('section.run .state')?.textContent).toBe('끝을 확인하지 못함');
  });
});
