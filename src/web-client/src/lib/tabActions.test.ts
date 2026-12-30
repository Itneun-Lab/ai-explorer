import { stubHost } from './testHost';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutStore, type PaneId } from './stores/layoutStore.svelte';
import { sessionsStore } from './stores/sessionsStore.svelte';
import type { SessionRow } from './api/types';
import { toastStore } from './stores/toastStore.svelte';
import { activityStore } from './stores/activityStore.svelte';
import { closedTabsStore } from './stores/closedTabsStore.svelte';
import { ToolUpdatingError } from './api/httpClient';
import {
  closedSessions,
  closeTab, closeTabMessage, copyTabPath, discardTab, HANDOFF_HINT, leaveStoppedActive, openTabFolder, removeTab, renameTab,
  restartFailedText, restartTabMessage, restartTabWithNotice, suspendTab, suspendTabMessage, togglePin,
  wantsHandoffHint,
} from './tabActions';

const PANE: PaneId = 'pane-top-left';

function sess(id: string, status: 'running' | 'orphaned', standbyAt: number | null = null): SessionRow {
  return { id, tool: 'claude', cwd: '/x', paneId: PANE, status, standbyAt } as unknown as SessionRow;
}

beforeEach(() => {
  stubHost();
  layoutStore.activeByPane = {};
  (layoutStore as unknown as { activeHistory: Record<string, string[]> }).activeHistory = {};
});

describe('leaveStoppedActive (after a failed restart)', () => {
  it('shows another running tab instead of the faded one', () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('B', 'orphaned')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    leaveStoppedActive(PANE, 'B');
    expect(layoutStore.getActive(PANE)).toBe('A');
  });

  it('shows the pane prompt rather than another faded tab', () => {
    sessionsStore.sessions = [sess('A', 'orphaned'), sess('B', 'orphaned')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    leaveStoppedActive(PANE, 'B');
    expect(layoutStore.getActive(PANE)).toBeNull();
  });

  it('leaves a tab that is still running (the restart failed before touching it)', () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('B', 'running')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    leaveStoppedActive(PANE, 'B');
    expect(layoutStore.getActive(PANE)).toBe('B');
  });

  it('does nothing when the tab is not the active one', () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('B', 'orphaned')];
    layoutStore.setActive(PANE, 'A');
    leaveStoppedActive(PANE, 'B');
    expect(layoutStore.getActive(PANE)).toBe('A');
  });
});

describe('closedSessions (실행 중인 세션 › 세션 닫힘)', () => {
  it('lists every closed tab, the most recently closed first', () => {
    const rows = [
      sess('run', 'running'),
      sess('old', 'orphaned', 1_000),
      sess('closed', 'orphaned'),
      sess('new', 'orphaned', 5_000),
    ];
    expect(closedSessions(rows).map((s) => s.id)).toEqual(['new', 'old', 'closed']);
  });
});

describe('discardTab (removing a closed tab)', () => {
  beforeEach(() => {
    vi.spyOn(sessionsStore, 'discardRestore').mockImplementation(async (id: string) => {
      sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== id);
    });
  });

  it('removes the tab and shows the tab used before it', async () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('S', 'orphaned', 1)];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'S');
    await discardTab(sess('S', 'orphaned', 1));
    expect(sessionsStore.discardRestore).toHaveBeenCalledWith('S');
    expect(layoutStore.getActive(PANE)).toBe('A');
  });

  it('may show another tab closed on purpose', async () => {
    sessionsStore.sessions = [sess('T', 'orphaned', 2), sess('S', 'orphaned', 1)];
    layoutStore.setActive(PANE, 'T');
    layoutStore.setActive(PANE, 'S');
    await discardTab(sess('S', 'orphaned', 1));
    expect(layoutStore.getActive(PANE)).toBe('T');
  });

  it('shows the pane prompt rather than a closed tab', async () => {
    sessionsStore.sessions = [sess('C', 'orphaned'), sess('S', 'orphaned', 1)];
    layoutStore.setActive(PANE, 'C');
    layoutStore.setActive(PANE, 'S');
    await discardTab(sess('S', 'orphaned', 1));
    expect(layoutStore.getActive(PANE)).toBeNull();
  });

  it('leaves the pane alone when the tab was not on display', async () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('S', 'orphaned', 1)];
    layoutStore.setActive(PANE, 'A');
    await discardTab(sess('S', 'orphaned', 1));
    expect(layoutStore.getActive(PANE)).toBe('A');
  });
});

describe('closeTab / suspendTab (the tab on display goes away)', () => {
  beforeEach(() => {
    // 탭 닫기 removes the tab; 세션 닫기 keeps it as a closed (faded) tab.
    vi.spyOn(sessionsStore, 'kill').mockImplementation(async (id: string) => {
      sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== id);
    });
    vi.spyOn(sessionsStore, 'suspend').mockImplementation(async (id: string) => {
      sessionsStore.sessions = sessionsStore.sessions.map((s) => (s.id === id ? sess(id, 'orphaned') : s));
    });
  });

  it('탭 닫기 keeps the tab’s model and effort for 닫은 탭 다시 열기, and only the ones it had', async () => {
    closedTabsStore.buf = [];
    sessionsStore.sessions = [sess('X', 'running')];
    await closeTab({ ...sess('X', 'running'), model: 'opus', effort: 'high' } as SessionRow);
    expect(closedTabsStore.buf).toEqual([{ tool: 'claude', name: 'claude', label: 'claude', cwd: '/x', paneId: PANE, model: 'opus', effort: 'high' }]);

    closedTabsStore.buf = [];
    sessionsStore.sessions = [sess('Y', 'running')];
    await closeTab({ ...sess('Y', 'running'), model: null, effort: 'max' } as SessionRow);
    expect(closedTabsStore.buf).toEqual([{ tool: 'claude', name: 'claude', label: 'claude', cwd: '/x', paneId: PANE, effort: 'max' }]);
    expect(Object.keys(closedTabsStore.buf[0]!)).not.toContain('model');
    closedTabsStore.buf = [];
  });

  it('탭 닫기 keeps the tab’s conversation id for 닫은 탭 다시 열기 (the row as it is now), only when it is one', async () => {
    const U = '11111111-2222-4333-8444-555555555555';
    const W = '99999999-8888-4777-8666-555555555555';
    const withId = (id: string | null): SessionRow => ({ ...sess('X', 'running'), cliSessionId: id } as SessionRow);

    closedTabsStore.buf = [];
    sessionsStore.sessions = [withId(U)];
    await closeTab(withId(U));
    expect(closedTabsStore.buf).toEqual([{ tool: 'claude', name: 'claude', label: 'claude', cwd: '/x', paneId: PANE, cliSessionId: U }]);

    // A /clear after the row was handed over: the store's row has the new id.
    closedTabsStore.buf = [];
    sessionsStore.sessions = [withId(W)];
    await closeTab(withId(U));
    expect(closedTabsStore.buf[0]).toMatchObject({ cliSessionId: W });

    // No id yet, or something that is not a conversation id: the key is left out.
    for (const id of [null, 'not-a-uuid', '']) {
      closedTabsStore.buf = [];
      sessionsStore.sessions = [withId(id)];
      await closeTab(withId(id));
      expect(Object.keys(closedTabsStore.buf[0]!)).not.toContain('cliSessionId');
    }
    closedTabsStore.buf = [];
  });

  it('a tab that was closed (유휴 탭 자동 종료) while the close dialog was open is removed, not killed', async () => {
    const discard = vi.spyOn(sessionsStore, 'discardRestore').mockImplementation(async (id: string) => {
      sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== id);
    });
    sessionsStore.sessions = [sess('A', 'running'), sess('X', 'orphaned', 5)];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'X');
    await closeTab(sess('X', 'running')); // the row the dialog was opened with
    expect(discard).toHaveBeenCalledWith('X');
    expect(sessionsStore.kill).not.toHaveBeenCalled();
    expect(sessionsStore.sessions.map((s) => s.id)).toEqual(['A']);
    expect(layoutStore.getActive(PANE)).toBe('A');
  });

  it('shows the pane prompt when only closed tabs are left (VM 16(c): one would reopen at start)', async () => {
    sessionsStore.sessions = [sess('C', 'orphaned'), sess('X', 'running')];
    layoutStore.setActive(PANE, 'C');
    layoutStore.setActive(PANE, 'X');
    await closeTab(sess('X', 'running'));
    expect(layoutStore.getActive(PANE)).toBeNull();
  });

  it('does the same for 세션 닫기, whose tab stays behind faded', async () => {
    sessionsStore.sessions = [sess('C', 'orphaned'), sess('X', 'running')];
    layoutStore.setActive(PANE, 'C');
    layoutStore.setActive(PANE, 'X');
    await suspendTab(sess('X', 'running'));
    expect(layoutStore.getActive(PANE)).toBeNull();
  });

  it('shows a tab closed on purpose, even one used before a tab the next start would reopen', async () => {
    sessionsStore.sessions = [sess('S', 'orphaned', 1), sess('C', 'orphaned'), sess('X', 'running')];
    layoutStore.setActive(PANE, 'S');
    layoutStore.setActive(PANE, 'C');
    layoutStore.setActive(PANE, 'X');
    await closeTab(sess('X', 'running'));
    expect(layoutStore.getActive(PANE)).toBe('S');
  });

  it('prefers a running tab', async () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('S', 'orphaned', 1), sess('X', 'running')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'S');
    layoutStore.setActive(PANE, 'X');
    await closeTab(sess('X', 'running'));
    expect(layoutStore.getActive(PANE)).toBe('A');
  });
});

describe('탭 다시 시작 wording (tab strip and group tab menu share it)', () => {
  it('says the tab resumes its own conversation when it knows one', () => {
    const s = { ...sess('A', 'running'), tabLabel: 'x', cliSessionId: 'c1' } as SessionRow;
    expect(restartTabMessage(s)).toContain('이 탭의 대화로 이어집니다');
  });

  it('falls back to --continue wording without a known conversation', () => {
    expect(restartTabMessage(sess('A', 'running'))).toContain('--continue');
  });

  it('names the action in the failure text', () => {
    expect(restartFailedText(new Error('boom'))).toBe('탭 다시 시작 실패: boom');
  });
});

describe('세션 닫기 인계 메모 안내', () => {
  it('applies to Claude·Codex tabs only', () => {
    const t = (tool: string): SessionRow => ({ ...sess('A', 'running'), tool } as SessionRow);
    expect(wantsHandoffHint(t('claude'))).toBe(true);
    expect(wantsHandoffHint(t('codex'))).toBe(true);
    expect(wantsHandoffHint(t('shell'))).toBe(false);
    expect(wantsHandoffHint(t('opencode'))).toBe(false);
  });

  it('asks with the tab name and the hint, which says to send a message after /clear', () => {
    const msg = suspendTabMessage({ ...sess('A', 'running'), tabLabel: '원격 웹' } as SessionRow);
    expect(msg).toContain("'원격 웹' 세션을 닫을까요?");
    expect(msg).toContain(HANDOFF_HINT);
    expect(HANDOFF_HINT).toContain('/clear');
    expect(HANDOFF_HINT).toContain('한 마디');
  });
});

describe('menu actions shared by the 가로탭 and 세로탭 menus', () => {
  afterEach(() => { vi.restoreAllMocks(); toastStore.dismiss(); });

  it('closeTabMessage names the tab (its label, else the CLI) and the session that ends', () => {
    expect(closeTabMessage({ ...sess('A', 'running'), tabLabel: 'x' } as SessionRow))
      .toBe("'x' 탭을 종료하시겠습니까? 실행 중인 Claude 세션이 종료됩니다.");
    expect(closeTabMessage(sess('A', 'running'))).toBe("'Claude' 탭을 종료하시겠습니까? 실행 중인 Claude 세션이 종료됩니다.");
  });

  it('openTabFolder asks the daemon, says so, and throws on failure', async () => {
    const open = vi.spyOn(sessionsStore, 'openFolder').mockResolvedValue();
    await openTabFolder('A');
    expect(open).toHaveBeenCalledWith('A');
    expect(toastStore.message).toBe('폴더를 열었습니다.');
    toastStore.dismiss();
    open.mockRejectedValue(new Error('boom'));
    await expect(openTabFolder('A')).rejects.toThrow('boom');
    expect(toastStore.message).toBeNull();
  });

  it('copyTabPath writes the folder to the clipboard, says so, and throws on failure', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await copyTabPath({ cwd: 'D:\\x' });
    expect(writeText).toHaveBeenCalledWith('D:\\x');
    expect(toastStore.message).toBe('경로를 복사했습니다: D:\\x');
    writeText.mockRejectedValueOnce(new Error('nope'));
    await expect(copyTabPath({ cwd: 'D:\\x' })).rejects.toThrow('nope');
  });

  it('renameTab trims, ignores a blank name, and reports a failure itself', async () => {
    const rename = vi.spyOn(sessionsStore, 'rename').mockResolvedValue();
    await renameTab('A', '  새 이름 ');
    expect(rename).toHaveBeenCalledWith('A', '새 이름');
    rename.mockClear();
    await renameTab('A', '   ');
    expect(rename).not.toHaveBeenCalled();
    rename.mockRejectedValue(new Error('boom'));
    await renameTab('A', 'x');
    expect(toastStore.message).toBe('이름 변경 실패: boom');
  });

  it('togglePin flips the pin and reports a failure itself', async () => {
    const pin = vi.spyOn(sessionsStore, 'setPinned').mockResolvedValue();
    await togglePin({ id: 'A', pinnedAt: null });
    expect(pin).toHaveBeenLastCalledWith('A', true);
    await togglePin({ id: 'A', pinnedAt: 5 });
    expect(pin).toHaveBeenLastCalledWith('A', false);
    pin.mockRejectedValue('plain');
    await togglePin({ id: 'A', pinnedAt: null });
    expect(toastStore.message).toBe('고정 변경 실패: plain');
  });

  it('removeTab drops the tab and its activity dot but leaves the pane’s active tab; discardTab also moves it', async () => {
    vi.spyOn(sessionsStore, 'discardRestore').mockImplementation(async (id: string) => {
      sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== id);
    });
    sessionsStore.sessions = [sess('A', 'running'), sess('S', 'orphaned', 1), sess('T', 'orphaned', 2)];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'S');
    activityStore.mark('S');
    await removeTab(sess('S', 'orphaned', 1));
    expect(activityStore.has('S')).toBe(false);
    expect(layoutStore.getActive(PANE)).toBe('S');

    layoutStore.setActive(PANE, 'T');
    await discardTab(sess('T', 'orphaned', 2));
    expect(layoutStore.getActive(PANE)).toBe('A');
  });
});

describe('restartTabWithNotice', () => {
  const place = (over: Record<string, unknown> = {}) => ({
    dims: vi.fn(() => ({ cols: 80, rows: 24 })),
    started: vi.fn(),
    stopped: vi.fn(),
    ...over,
  });
  let refresh: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    sessionsStore.sessions = [sess('A', 'running')];
    refresh = vi.spyOn(sessionsStore, 'refresh').mockResolvedValue();
  });
  afterEach(() => { vi.restoreAllMocks(); toastStore.dismiss(); });

  it('measures, restarts and hands the new id over', async () => {
    const restart = vi.spyOn(sessionsStore, 'restart').mockResolvedValue('B');
    const p = place();
    await restartTabWithNotice('A', p);
    expect(restart).toHaveBeenCalledWith('A', { cols: 80, rows: 24 }, { yoloMode: false });
    expect(p.started).toHaveBeenCalledWith('B');
    expect(toastStore.message).toBeNull();
  });

  it('does nothing for a tab that is gone', async () => {
    const restart = vi.spyOn(sessionsStore, 'restart').mockResolvedValue('B');
    await restartTabWithNotice('nope', place());
    expect(restart).not.toHaveBeenCalled();
  });

  it('recheckRunning: a tab that stopped running meanwhile is left alone; without it the restart is asked anyway', async () => {
    const restart = vi.spyOn(sessionsStore, 'restart').mockResolvedValue('B');
    sessionsStore.sessions = [sess('A', 'orphaned')];
    await restartTabWithNotice('A', place({ recheckRunning: true }));
    expect(restart).not.toHaveBeenCalled();
    await restartTabWithNotice('A', place());
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('a failure after the old tab stopped: says so, reads the list again, tells the screen', async () => {
    vi.spyOn(sessionsStore, 'restart').mockRejectedValue(new Error('boom'));
    const p = place();
    await restartTabWithNotice('A', p);
    expect(toastStore.message).toBe('탭 다시 시작 실패: boom');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(p.stopped).toHaveBeenCalledTimes(1);
    expect(p.started).not.toHaveBeenCalled();
  });

  it('refused while the CLI updates: says so; reads the list again only when asked to; never tells the screen a tab stopped', async () => {
    vi.spyOn(sessionsStore, 'restart').mockRejectedValue(new ToolUpdatingError('claude'));
    const quiet = place();
    await restartTabWithNotice('A', quiet);
    expect(toastStore.message).toContain('업데이트가 진행 중');
    expect(refresh).not.toHaveBeenCalled();
    expect(quiet.stopped).not.toHaveBeenCalled();

    const reading = place({ refreshWhenRefused: true });
    await restartTabWithNotice('A', reading);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reading.stopped).not.toHaveBeenCalled();
  });

  it('a failing refresh is not an error', async () => {
    vi.spyOn(sessionsStore, 'restart').mockRejectedValue(new Error('boom'));
    refresh.mockRejectedValue(new Error('down'));
    const p = place();
    await restartTabWithNotice('A', p);
    expect(p.stopped).toHaveBeenCalledTimes(1);
  });

  it('an error from showing the new tab is reported as a failed restart', async () => {
    vi.spyOn(sessionsStore, 'restart').mockResolvedValue('B');
    await restartTabWithNotice('A', place({ started: () => { throw new Error('screen'); } }));
    expect(toastStore.message).toBe('탭 다시 시작 실패: screen');
  });
});

describe('changeModelFailedText', () => {
  it('says in words that the tab was already restarted with other values', async () => {
    const { changeModelFailedText } = await import('./tabActions');
    const { HttpError } = await import('./api/httpClient');
    const replaced = new HttpError(409, '/api/sessions/x/model', 'Conflict', JSON.stringify({ error: 'tab-replaced' }));
    expect(changeModelFailedText(replaced)).toContain('이미 다른 값으로 다시 시작');
    expect(changeModelFailedText(new Error('boom'))).toBe('이 CLI 기본모델 변경 실패: boom');
  });
});
