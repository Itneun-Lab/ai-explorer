/**
 * Ctrl+Shift+T (닫은 탭 다시 열기): the reopened tab keeps the model and effort
 * the closed one had, on both screen styles; a tab that had none sends none.
 * It continues the conversation the closed tab was in (conversationId) when
 * the entry has one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import KeyboardShortcuts from './KeyboardShortcuts.svelte';
import { stubHost, unstubHost } from '../testHost';
import { closedTabsStore } from '../stores/closedTabsStore.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { historyStore } from '../stores/historyStore.svelte';
import { layoutStore } from '../stores/layoutStore.svelte';
import { groupsStore } from '../stores/groupsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import type { ClosedTab } from '../stores/closedTabsStore.svelte';
import type { SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let host: ReturnType<typeof stubHost>;
/** Requests that start with this fail. */
let failOn: string | null = null;

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';
const closed = (over: Partial<ClosedTab> = {}): ClosedTab =>
  ({ tool: 'claude', name: 'proj', label: 'proj', cwd: 'D:\\work\\proj', paneId: 'pane-top-left', ...over });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};
const reopen = async (): Promise<void> => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  await settle();
};
const creates = (): Record<string, unknown>[] => host.request.mock.calls
  .filter(([m, u]) => m === 'POST' && u === '/api/sessions').map(([, , b]) => JSON.parse(b as string) as Record<string, unknown>);

beforeEach(() => {
  document.body.innerHTML = '';
  failOn = null;
  host = stubHost((method, url) => {
    const ok = (b: unknown = {}): { status: number; body: string } => ({ status: 200, body: JSON.stringify(b) });
    if (failOn !== null && `${method} ${url}`.startsWith(failOn)) return { status: 500, body: JSON.stringify({ error: 'no' }) };
    if (method === 'POST' && url === '/api/sessions') return ok({ id: 'new-1' });
    if (method === 'GET' && url === '/api/sessions') return ok({ sessions: [] });
    return ok();
  });
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  closedTabsStore.buf = [];
  sessionsStore.sessions = [];
  historyStore.entries = [];
  layoutStore.activeByPane = {};
  groupsStore.groups = [];
  mounted = mount(KeyboardShortcuts, { target: document.body });
  flushSync();
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  closedTabsStore.buf = [];
  settingsStore.screenStyle = 'panes';
  toastStore.dismiss();
  unstubHost();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([['영역별 탭', 'panes'], ['세로탭', 'groups']] as const)('Ctrl+Shift+T — %s', (_name, style) => {
  beforeEach(() => { settingsStore.screenStyle = style; });

  it('reopens the closed tab on its model and effort', async () => {
    closedTabsStore.push(closed({ model: 'opus', effort: 'high' }));
    await reopen();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: 'D:\\work\\proj', tabLabel: 'proj', resume: true, model: 'opus', effort: 'high' });
    expect(closedTabsStore.size).toBe(0);
  });

  it('keeps only the part the tab had', async () => {
    closedTabsStore.push(closed({ effort: 'max' }));
    await reopen();
    expect(creates()[0]).toMatchObject({ effort: 'max' });
    expect(Object.keys(creates()[0]!)).not.toContain('model');
  });

  it('reopens on the closed tab’s own conversation (not the folder’s newest, which a twin tab may own)', async () => {
    closedTabsStore.push(closed({ cliSessionId: U, model: 'opus' }));
    await reopen();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: 'D:\\work\\proj', resume: true, conversationId: U, model: 'opus' });
  });

  it('an entry from before ids reopens as it did: resume, and no conversationId', async () => {
    closedTabsStore.push(closed());
    await reopen();
    expect(creates()[0]).toMatchObject({ resume: true });
    expect(Object.keys(creates()[0]!)).not.toContain('conversationId');
  });

  it('two closed tabs of one folder each reopen on their own conversation, last closed first', async () => {
    closedTabsStore.push(closed({ cliSessionId: U }));
    closedTabsStore.push(closed({ cliSessionId: V }));
    await reopen();
    await reopen();
    expect(creates().map((c) => c['conversationId'])).toEqual([V, U]);
  });

  it('a tab that could not be opened can be reopened again', async () => {
    closedTabsStore.push(closed({ cliSessionId: U }));
    failOn = 'POST /api/sessions';
    await reopen();
    expect(toastStore.message).toContain('복원 실패');
    expect(closedTabsStore.size).toBe(1);
    failOn = null;
    await reopen();
    expect(creates().at(-1)).toMatchObject({ conversationId: U });
    expect(closedTabsStore.size).toBe(0);
  });

  it('a tab that opened is not offered again because the recent list could not be saved', async () => {
    closedTabsStore.push(closed());
    failOn = 'POST /api/history';
    await reopen();
    expect(host.request.mock.calls.some(([m, u]) => m === 'POST' && String(u).startsWith('/api/history'))).toBe(true);
    expect(closedTabsStore.size).toBe(0);
    if (style === 'panes') expect(layoutStore.getActive('pane-top-left')).toBe('new-1');
  });

  const open = (over: Partial<SessionRow> = {}): SessionRow => ({
    id: 'open-1', tool: 'claude', cwd: 'D:\\work\\proj', command: null, profile: null, paneId: 'pane-top-left', tabLabel: 'proj',
    cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
    groupId: null, groupSlot: null, ...over,
  });

  it('the closed conversation is already open in a tab: goes there, starts no second process', async () => {
    sessionsStore.sessions = [open({ cliSessionId: U, cwd: 'D:\\elsewhere' })];
    closedTabsStore.push(closed({ cliSessionId: U }));
    await reopen();
    expect(creates()).toHaveLength(0);
    expect(toastStore.message).toContain("'proj'은(는) 이미 열려 있어 해당 탭으로 이동했습니다");
    expect(closedTabsStore.size).toBe(0);
    if (style === 'panes') expect(layoutStore.getActive('pane-top-left')).toBe('open-1');
  });

  it('a tab of the same CLI and folder with no tracked id may be on it: goes there too', async () => {
    sessionsStore.sessions = [open({ cliSessionId: null })];
    closedTabsStore.push(closed({ cliSessionId: U }));
    await reopen();
    expect(creates()).toHaveLength(0);
    expect(toastStore.message).toContain('이미 열려 있어');
  });

  it('a twin tab on another conversation does not stop the reopen', async () => {
    sessionsStore.sessions = [open({ cliSessionId: V })];
    closedTabsStore.push(closed({ cliSessionId: U }));
    await reopen();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ conversationId: U });
  });

  it('an entry with no id and a tab on the folder: goes there', async () => {
    sessionsStore.sessions = [open({ cliSessionId: V })];
    closedTabsStore.push(closed());
    await reopen();
    expect(creates()).toHaveLength(0);
  });

  it('a closed (faded) tab on the conversation is restored, not duplicated', async () => {
    const restore = vi.spyOn(sessionsStore, 'acceptRestore').mockResolvedValue('restored-1');
    sessionsStore.sessions = [open({ cliSessionId: U, status: 'orphaned' })];
    closedTabsStore.push(closed({ cliSessionId: U }));
    await reopen();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(creates()).toHaveLength(0);
  });

  it('a tab that had neither sends neither', async () => {
    closedTabsStore.push(closed());
    await reopen();
    expect(creates()).toHaveLength(1);
    expect(Object.keys(creates()[0]!)).not.toContain('model');
    expect(Object.keys(creates()[0]!)).not.toContain('effort');
  });
});

describe('global shortcuts while a dialog is open', () => {
  const dialog = (): HTMLElement => {
    const d = document.createElement('div');
    d.setAttribute('role', 'dialog');
    d.setAttribute('aria-modal', 'true');
    document.body.appendChild(d);
    return d;
  };

  it('Ctrl+Shift+T does nothing behind a modal dialog, and works again once it is gone', async () => {
    closedTabsStore.push(closed({ cliSessionId: U }));
    const d = dialog();
    const e = new KeyboardEvent('keydown', { key: 'T', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    d.dispatchEvent(e);
    await settle();
    expect(creates()).toHaveLength(0);
    expect(closedTabsStore.size).toBe(1);
    expect(e.defaultPrevented).toBe(false);
    d.remove();
    await reopen();
    expect(creates()).toHaveLength(1);
  });

  it('Ctrl+Tab and Alt+1 are left alone behind it too (not swallowed)', () => {
    dialog();
    for (const init of [{ key: 'Tab', ctrlKey: true }, { key: '1', altKey: true }, { key: 'ArrowRight', altKey: true, shiftKey: true }]) {
      const e = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
    }
  });
});
