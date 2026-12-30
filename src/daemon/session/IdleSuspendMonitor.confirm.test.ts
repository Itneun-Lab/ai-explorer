import { describe, expect, it, vi } from 'vitest';
import { IdleSuspendMonitor, type StandbyOffer } from './IdleSuspendMonitor.js';
import type { PaneRow, SessionRow } from '../types/session.js';
import type { WorkInfo } from './workState.js';

/** 세션 닫는 방식 확인 후 (confirmFirst). The 자동 path is covered, unchanged,
 *  by IdleSuspendMonitor.test.ts. */

const MIN = 60_000;
const CONV = '11111111-2222-3333-4444-555555555555';

function row(over: Partial<SessionRow>): SessionRow {
  return {
    id: 'a', tool: 'claude', cwd: 'D:/p', command: 'claude', profile: null,
    paneId: 'pane-top-left', tabLabel: 'main', cliSessionId: CONV,
    status: 'running', exitCode: null, createdAt: 0, lastSeenAt: 0, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, standbyAt: null, tabOrder: null, tabNote: null, model: null, effort: null,
    ...over,
  };
}

/** A world the test changes between ticks. Defaults: tab 'a' (claude, known
 *  conversation) finished its work at minute 5, hidden, nothing typed. */
function world() {
  const w = {
    now: 20 * MIN,
    confirm: true,
    enabled: true,
    running: [row({ id: 'a' })] as SessionRow[],
    panes: [{ paneId: 'pane-top-left', tool: null, activeSessionId: 'other' }] as PaneRow[],
    visible: new Set<string>(),
    visibleStandby: false,
    work: new Map<string, WorkInfo>([['a', { state: 'done', since: 5 * MIN }]]),
    typedAt: new Map<string, number>(),
    background: new Set<string>(),
    extra: new Map<string, string[] | null>(),
  };
  const suspend = vi.fn((id: string, _reason?: string) => { w.running = w.running.filter((r) => r.id !== id); });
  const monitor = new IdleSuspendMonitor({
    store: {
      listSessions: (status: string) => (status === 'running' ? w.running : []),
      listPanes: () => w.panes,
    } as never,
    sm: {
      suspend,
      workInfo: (id: string) => w.work.get(id) ?? null,
      everWorked: () => true,
      extraProcesses: (id: string) => (w.extra.has(id) ? w.extra.get(id)! : []),
      conversationOf: (s: Pick<SessionRow, 'tool' | 'cliSessionId'>) =>
        (s.tool === 'claude' || s.tool === 'codex') ? s.cliSessionId : null,
      lastTypedAt: (id: string) => w.typedAt.get(id) ?? null,
      hasDraft: () => false,
      cliState: () => 'up',
      shellUsers: () => [],
    },
    now: () => w.now,
    getConfig: () => ({ enabled: w.enabled, minutes: 10 }),
    intervalMs: 60_000,
    isVisible: (id) => w.visible.has(id),
    panesShown: () => true,
    visibleStandby: () => w.visibleStandby,
    inBackground: (id) => w.background.has(id),
    confirmFirst: () => w.confirm,
  });
  const seen: StandbyOffer[][] = [];
  monitor.onOffers((o) => seen.push(o));
  return { w, monitor, suspend, seen };
}

describe('IdleSuspendMonitor 확인 후', () => {
  it('offers a tab the rest rule picks instead of closing it', () => {
    const { monitor, suspend, seen } = world();
    monitor.tick();
    expect(suspend).not.toHaveBeenCalled();
    expect(monitor.offers()).toEqual([{ id: 'a', since: 5 * MIN }]);
    expect(seen).toHaveLength(1);
  });

  it('tells listeners only when the list changes', () => {
    const { w, monitor, seen } = world();
    monitor.tick();
    w.now += MIN;
    monitor.tick();
    monitor.tick();
    expect(seen).toHaveLength(1);
  });

  it('offers nothing the rest rule would not pick', () => {
    const { w, monitor } = world();
    w.work.set('a', { state: 'done', since: 15 * MIN }); // ended 5 minutes ago
    monitor.tick();
    expect(monitor.offers()).toEqual([]);
  });

  it('leaves the other tabs\' rule automatic', () => {
    const { w, monitor, suspend } = world();
    w.running.push(row({ id: 'g', tool: 'opencode', command: 'opencode', cliSessionId: null }));
    monitor.tick();
    expect(suspend).toHaveBeenCalledWith('g', 'idle');
    expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
  });

  it('a tab on screen is not offered unless 보고 있는 탭도 닫기 is on', () => {
    const { w, monitor } = world();
    w.visible.add('a');
    monitor.tick();
    expect(monitor.offers()).toEqual([]);
    w.visibleStandby = true;
    monitor.tick();
    expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
  });

  it('keeps the offer when 보기 brings the tab on screen', () => {
    const { w, monitor } = world();
    monitor.tick();
    w.visible.add('a');
    w.now += MIN;
    monitor.tick();
    expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
  });

  it('withdraws the offer when the tab works again or is typed into', () => {
    const { w, monitor } = world();
    monitor.tick();
    w.work.set('a', { state: 'working', since: 21 * MIN });
    w.now = 21 * MIN;
    monitor.tick();
    expect(monitor.offers()).toEqual([]);

    const t = world();
    t.monitor.tick();
    t.w.typedAt.set('a', t.w.now);
    t.monitor.tick();
    expect(t.monitor.offers()).toEqual([]);
  });

  it('withdraws every offer when idle suspend is turned off or set back to 자동', () => {
    const { w, monitor, suspend } = world();
    monitor.tick();
    w.enabled = false;
    monitor.tick();
    expect(monitor.offers()).toEqual([]);
    expect(suspend).not.toHaveBeenCalled();

    w.enabled = true;
    monitor.tick();
    w.confirm = false;
    monitor.tick();
    expect(monitor.offers()).toEqual([]);
    expect(suspend).toHaveBeenCalledWith('a', 'idle'); // 자동 again: as before
  });

  describe('accept (세션 닫기)', () => {
    it('puts the tab to rest and drops its offer', () => {
      const { monitor, suspend } = world();
      monitor.tick();
      expect(monitor.accept('a')).toEqual({ ok: true });
      expect(suspend).toHaveBeenCalledWith('a', 'idle');
      expect(monitor.offers()).toEqual([]);
    });

    it('works on screen too, the user having asked', () => {
      const { w, monitor, suspend } = world();
      monitor.tick();
      w.visible.add('a'); // 보기
      expect(monitor.accept('a')).toEqual({ ok: true });
      expect(suspend).toHaveBeenCalledWith('a', 'idle');
    });

    it('checks again and says why it left the tab alone', () => {
      const cases: Array<[string, (w: ReturnType<typeof world>['w']) => void]> = [
        ['working', (w) => w.work.set('a', { state: 'working', since: w.now })],
        ['input', (w) => w.work.set('a', { state: 'input', since: 5 * MIN })],
        ['typed', (w) => w.typedAt.set('a', w.now - MIN)],
        ['background', (w) => w.background.add('a')],
        ['process', (w) => w.extra.set('a', ['node.exe'])],
        ['not-ready', (w) => w.work.set('a', { state: 'done', since: w.now - MIN })],
        ['closed', (w) => { w.running = []; }],
      ];
      for (const [reason, change] of cases) {
        const { w, monitor, suspend } = world();
        monitor.tick();
        change(w);
        expect(monitor.accept('a')).toEqual({ ok: false, reason });
        expect(suspend).not.toHaveBeenCalled();
        expect(monitor.offers()).toEqual([]);
      }
    });

    it('refuses a tab whose conversation the app does not know', () => {
      const { w, monitor } = world();
      monitor.tick();
      w.running = [row({ id: 'a', cliSessionId: null })];
      expect(monitor.accept('a')).toEqual({ ok: false, reason: 'no-conversation' });
    });

    it('acts only on a tab still offered, the same offer, with 확인 후 still on', () => {
      const none = world();
      expect(none.monitor.accept('a')).toEqual({ ok: false, reason: 'withdrawn' }); // never offered
      expect(none.suspend).not.toHaveBeenCalled();

      const stale = world();
      stale.monitor.tick();
      expect(stale.monitor.accept('a', 1)).toEqual({ ok: false, reason: 'withdrawn' }); // another offer
      expect(stale.monitor.accept('a', 5 * MIN)).toEqual({ ok: true });

      const off = world();
      off.monitor.tick();
      off.w.enabled = false; // turned off, before the next scan
      expect(off.monitor.accept('a')).toEqual({ ok: false, reason: 'withdrawn' });
      off.w.enabled = true;
      off.w.confirm = false; // back to 자동
      expect(off.monitor.accept('a')).toEqual({ ok: false, reason: 'withdrawn' });
      expect(off.suspend).not.toHaveBeenCalled();
    });
  });

  describe('workChanged', () => {
    it('withdraws the offer as soon as the tab works, waits for input or ends', () => {
      for (const state of ['working', 'input', null] as const) {
        const { monitor } = world();
        monitor.tick();
        monitor.workChanged('a', state);
        expect(monitor.offers()).toEqual([]);
      }
    });

    it('keeps it while the tab stays done or idle', () => {
      const { monitor, seen } = world();
      monitor.tick();
      monitor.workChanged('a', 'done');
      monitor.workChanged('a', 'idle');
      monitor.workChanged('other', 'working');
      expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
      expect(seen).toHaveLength(1);
    });
  });

  describe('keyTyped', () => {
    it('withdraws the offer at once, and only that tab’s', () => {
      const { monitor, seen } = world();
      monitor.tick();
      monitor.keyTyped('other');
      expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
      monitor.keyTyped('a');
      expect(monitor.offers()).toEqual([]);
      expect(seen.at(-1)).toEqual([]);
    });
  });

  describe('dismiss (× / 돌아가기)', () => {
    it('is not offered again until the tab works and finishes again', () => {
      const { w, monitor } = world();
      monitor.tick();
      monitor.dismiss('a');
      expect(monitor.offers()).toEqual([]);
      w.now += 30 * MIN;
      monitor.tick();
      expect(monitor.offers()).toEqual([]);

      w.work.set('a', { state: 'done', since: w.now }); // new work ended
      w.now += 10 * MIN;
      monitor.tick();
      expect(monitor.offers()).toEqual([{ id: 'a', since: w.now - 10 * MIN }]);
    });

    it('is forgotten when the tab ends', () => {
      const { w, monitor } = world();
      monitor.tick();
      monitor.dismiss('a');
      w.running = [];
      monitor.tick();
      w.running = [row({ id: 'a' })]; // same id back (not in practice; the record is gone)
      monitor.tick();
      expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
    });

    it('ignores a tab with no offer', () => {
      const { monitor, seen } = world();
      monitor.dismiss('nope');
      expect(seen).toEqual([]);
    });

    it('a late dismissal of an older offer leaves the newer one', () => {
      const { monitor } = world();
      monitor.tick();
      monitor.dismiss('a', 1);
      expect(monitor.offers().map((o) => o.id)).toEqual(['a']);
      monitor.dismiss('a', 5 * MIN);
      expect(monitor.offers()).toEqual([]);
    });
  });
});
