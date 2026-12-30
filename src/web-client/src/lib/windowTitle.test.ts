import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushSync } from 'svelte';
import type { SessionRow, TabGroupDto } from './api/types';
import { stubHost, unstubHost } from './testHost';
import { groupsStore } from './stores/groupsStore.svelte';
import { layoutStore } from './stores/layoutStore.svelte';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { frontTab, windowTitle } from './windowTitle';

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\work\\${id}`, command: null, profile: null, paneId: null, tabLabel: null, cliSessionId: null,
  status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});
const title = (): string => { flushSync(); return windowTitle(frontTab()); };

beforeEach(() => { stubHost(); });
afterEach(() => {
  settingsStore.screenStyle = 'panes';
  sessionsStore.sessions = [];
  groupsStore.groups = [];
  groupsStore.show(null);
  groupsStore.maximizedSlot = null;
  layoutStore.activeByPane = {};
  layoutStore.maximizedPaneId = null;
  layoutStore.focusedPaneId = null;
  unstubHost();
});

describe('windowTitle', () => {
  it('is the folder, the CLI and the app; the app alone without a tab', () => {
    expect(windowTitle({ cwd: 'D:\\Data\\빼꼼', tool: 'claude' })).toBe('빼꼼 - Claude - AI Explorer');
    expect(windowTitle({ cwd: 'D:/Data/빼꼼/', tool: 'codex' })).toBe('빼꼼 - Codex - AI Explorer');
    expect(windowTitle(null)).toBe('AI Explorer');
  });
  it('leaves out the tab name, which can say anything', () => {
    expect(windowTitle(row('web', { tabLabel: '로그인 고치기' }))).toBe('web - Claude - AI Explorer');
  });
});

describe('frontTab', () => {
  it('영역별 탭: follows the active tab, the focused pane and the maximized one', () => {
    layoutStore.setMode('two');
    sessionsStore.sessions = [
      row('a', { paneId: 'pane-left' }), row('b', { paneId: 'pane-left', tool: 'codex' }),
      row('c', { paneId: 'pane-right', tool: 'agy', status: 'orphaned' }),
    ];
    expect(title()).toBe('AI Explorer');
    layoutStore.setActive('pane-left', 'a');
    layoutStore.setActive('pane-right', 'c');
    expect(title()).toBe('a - Claude - AI Explorer'); // nothing focused yet: the first pane with a tab
    layoutStore.setActive('pane-left', 'b');
    expect(title()).toBe('b - Codex - AI Explorer');
    layoutStore.setFocused('pane-right');
    expect(title()).toBe('c - Antigravity - AI Explorer'); // a closed tab counts too
    layoutStore.toggleMaximize('pane-left');
    expect(title()).toBe('b - Codex - AI Explorer');
    layoutStore.setActive('pane-left', null);
    expect(title()).toBe('AI Explorer');
  });

  it('세로탭 그룹: follows the screen and the focused slot', () => {
    settingsStore.screenStyle = 'groups';
    const g: TabGroupDto = { id: 'g', name: '그룹', layout: 'two', sortOrder: 1, collapsed: false, color: null, closedAt: null };
    groupsStore.groups = [g];
    sessionsStore.sessions = [
      row('a', { groupId: 'g', groupSlot: 0 }), row('b', { groupId: 'g', groupSlot: 1, tool: 'codex' }), row('u', { status: 'orphaned' }),
    ];
    groupsStore.show({ kind: 'group', id: 'g' }, 0);
    expect(title()).toBe('a - Claude - AI Explorer');
    groupsStore.focusSlot(1);
    expect(title()).toBe('b - Codex - AI Explorer');
    groupsStore.show({ kind: 'tab', id: 'u' });
    expect(title()).toBe('u - Claude - AI Explorer');
    sessionsStore.sessions = [];
    groupsStore.groups = [];
    expect(title()).toBe('AI Explorer');
  });
});
