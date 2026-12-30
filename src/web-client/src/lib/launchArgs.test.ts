import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRow } from './api/types';

vi.mock('./terminal/measure', () => ({
  paneDimensionsById: () => ({ cols: 100, rows: 30 }),
  paneCellDimensions: () => ({ cols: 80, rows: 24 }),
}));

import { autoRestoreOrphans, handleLaunchArgs } from './launchArgs';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { layoutStore } from './stores/layoutStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { historyStore } from './stores/historyStore.svelte';
import { toastStore } from './stores/toastStore.svelte';
import { groupsStore } from './stores/groupsStore.svelte';
import { setRetiredTools } from './retiredTools.svelte';

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: 'pane-top-left',
    tabLabel: id, cliSessionId: null, status: 'running', exitCode: null,
    createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, standbyAt: null, ...over,
  };
}

let create: ReturnType<typeof vi.fn>;
let acceptRestore: ReturnType<typeof vi.fn>;
let movePane: ReturnType<typeof vi.fn>;
let toast: ReturnType<typeof vi.fn>;

beforeEach(() => {
  layoutStore.setMode('four');
  for (const p of layoutStore.panes()) layoutStore.setActive(p, null);
  sessionsStore.sessions = [];
  settingsStore.screenStyle = 'panes';
  settingsStore.paneMode = 'cli';
  settingsStore.yoloMode = false;
  settingsStore.paneAssignments = { 'pane-top-left': 'claude', 'pane-top-right': 'codex' };
  create = vi.spyOn(sessionsStore, 'create').mockResolvedValue('new-id') as never;
  acceptRestore = vi.spyOn(sessionsStore, 'acceptRestore').mockResolvedValue('restored-id') as never;
  movePane = vi.spyOn(sessionsStore, 'movePane').mockResolvedValue(undefined) as never;
  vi.spyOn(historyStore, 'add').mockResolvedValue(undefined as never);
  toast = vi.spyOn(toastStore, 'show').mockImplementation(() => undefined) as never;
});
afterEach(() => { vi.restoreAllMocks(); setRetiredTools([]); });

describe('handleLaunchArgs (영역별 탭)', () => {
  it('does nothing without a folder or a tool', async () => {
    await handleLaunchArgs({ cwd: null, tool: null });
    expect(create).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('says so instead of opening a tab of a retired tool', async () => {
    setRetiredTools(['shell']);
    await handleLaunchArgs({ cwd: 'D:\\a', tool: 'shell' });
    expect(toast).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it('opens a new tab in the pane assigned to the tool', async () => {
    await handleLaunchArgs({ cwd: 'D:\\proj\\demo', tool: 'codex' });
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).toMatchObject({
      tool: 'codex', cwd: 'D:\\proj\\demo', paneId: 'pane-top-right', tabLabel: 'demo', cols: 100, rows: 30, resume: true,
    });
    expect(layoutStore.getActive('pane-top-right')).toBe('new-id');
  });

  it('focuses the running tab of the same folder instead of stacking a twin', async () => {
    sessionsStore.sessions = [row('a', { tool: 'codex', cwd: 'D:\\Proj\\Demo', paneId: 'pane-top-right' })];
    await handleLaunchArgs({ cwd: 'd:\\proj\\demo', tool: 'codex' });
    expect(create).not.toHaveBeenCalled();
    expect(layoutStore.getActive('pane-top-right')).toBe('a');
  });

  it('rehomes a running tab whose pane is not in the current layout', async () => {
    layoutStore.setMode('single');
    sessionsStore.sessions = [row('a', { cwd: 'D:\\x', paneId: 'pane-top-left' })];
    await handleLaunchArgs({ cwd: 'D:\\x', tool: 'claude' });
    expect(movePane).toHaveBeenCalledWith('a', 'pane-only');
    expect(layoutStore.getActive('pane-only')).toBe('a');
  });

  it('restores an orphaned tab of the same folder', async () => {
    sessionsStore.sessions = [row('o', { status: 'orphaned', tool: 'claude', cwd: 'D:\\x', paneId: 'pane-top-left' })];
    await handleLaunchArgs({ cwd: 'D:\\x', tool: 'claude' });
    expect(acceptRestore).toHaveBeenCalledWith('o', { cols: 100, rows: 30 }, { yoloMode: false });
    expect(create).not.toHaveBeenCalled();
    expect(layoutStore.getActive('pane-top-left')).toBe('restored-id');
  });

  it('reports a failed create', async () => {
    create.mockRejectedValueOnce(new Error('boom'));
    await handleLaunchArgs({ cwd: 'D:\\proj\\demo', tool: 'claude' });
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});

describe('handleLaunchArgs (세로탭 그룹)', () => {
  it('shows the running tab of the same folder', async () => {
    settingsStore.screenStyle = 'groups';
    const showSession = vi.spyOn(groupsStore, 'showSession').mockImplementation(() => undefined as never);
    sessionsStore.sessions = [row('a', { cwd: 'D:\\x' })];
    await handleLaunchArgs({ cwd: 'D:\\X', tool: 'claude' });
    expect(showSession).toHaveBeenCalledWith('a');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('autoRestoreOrphans', () => {
  it('restores the tab a pane showed and leaves one closed on purpose closed', async () => {
    sessionsStore.sessions = [
      row('shown', { status: 'orphaned', paneId: 'pane-top-left' }),
      row('idle', { status: 'orphaned', paneId: 'pane-top-right', standbyAt: 5 }),
    ];
    await autoRestoreOrphans(new Map([['pane-top-left', 'shown'], ['pane-top-right', 'idle']]));
    expect(acceptRestore).toHaveBeenCalledOnce();
    expect(acceptRestore).toHaveBeenCalledWith('shown', { cols: 100, rows: 30 }, { yoloMode: false });
    expect(layoutStore.getActive('pane-top-left')).toBe('restored-id');
    expect(layoutStore.getActive('pane-top-right')).toBe('idle');
  });

  it('opens nothing for a pane with no record, and reports a failed restore', async () => {
    sessionsStore.sessions = [
      row('x', { status: 'orphaned', paneId: 'pane-top-left' }),
      row('y', { status: 'orphaned', paneId: 'pane-top-right', tabLabel: '이름' }),
    ];
    acceptRestore.mockRejectedValueOnce(new Error('nope'));
    await autoRestoreOrphans(new Map([['pane-top-right', 'y']]));
    expect(acceptRestore).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('이름'));
    expect(layoutStore.getActive('pane-top-left')).toBeNull();
  });
});
