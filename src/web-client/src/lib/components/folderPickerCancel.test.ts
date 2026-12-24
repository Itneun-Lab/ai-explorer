/**
 * The folder picker was cancelled (the Windows dialog closed): the keyboard
 * goes back to the terminal of the pane or slot it was opened from, as it does
 * after the 같은 탭 window and the 새 탭 menu are closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabBar from './TabBar.svelte';
import TabLauncher from './TabLauncher.svelte';
import { stubHost, unstubHost } from '../testHost';
import { HttpClient } from '../api/httpClient';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { layoutStore } from '../stores/layoutStore.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import { registerInstance, unregisterInstance, type ResizeMeasurer } from '../terminal/instanceRegistry';
import type { ModelList, SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const MODELS: ModelList = { tool: 'claude', efforts: [], models: [] };
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};
const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 'run-1', tool: 'claude', cwd: 'D:\\work\\proj', command: null, profile: null, paneId: 'pane-top-left', tabLabel: 'proj',
  cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

beforeEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  stubHost();
  // The Windows dialog, cancelled.
  (window as unknown as { aiExplorerHost: { app?: unknown } }).aiExplorerHost.app = { pickFolder: async () => null };
  vi.spyOn(HttpClient.prototype, 'listModels').mockResolvedValue(MODELS);
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  settingsStore.paneMode = 'free';
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  unregisterInstance('run-1');
  sessionsStore.sessions = [];
  layoutStore.activeByPane = {};
  settingsStore.paneMode = 'cli';
  unstubHost();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('after the folder picker is cancelled', () => {
  it('TabLauncher hands the keyboard back through onEscape (GroupSlot passes its own)', async () => {
    const onEscape = vi.fn();
    mounted = mount(TabLauncher, {
      target: document.body,
      props: { paneTool: 'claude', target: null, measure: () => ({ cols: 100, rows: 28 }), onEscape },
    });
    expect((mounted as unknown as { openExistingFolder(): boolean }).openExistingFolder()).toBe(true);
    await settle();
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('TabBar puts the keyboard back in the pane’s running terminal', async () => {
    const focus = vi.fn();
    registerInstance('run-1', { focus } as unknown as ResizeMeasurer);
    sessionsStore.sessions = [row()];
    layoutStore.activeByPane = { 'pane-top-left': 'run-1' };
    mounted = mount(TabBar, { target: document.body, props: { paneId: 'pane-top-left' } });
    flushSync();
    (document.querySelector('button.new') as HTMLElement).click();
    flushSync();
    const cli = [...document.querySelectorAll<HTMLElement>('.cli-tab')].find((b) => b.textContent?.trim() === 'Claude');
    cli?.click();
    flushSync();
    const existing = [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.includes('기존 폴더 열기'));
    expect(existing).toBeDefined();
    existing!.click();
    await settle();
    expect(focus).toHaveBeenCalled();
  });
});
