/**
 * 새 탭 menu on a folder that already has a tab of the same CLI, on both
 * screens that open tabs from it (가로탭 TabBar, 세로탭 TabLauncher): claude
 * asks — 기존 탭으로 이동 or 새 대화로 하나 더 열기 — and the other CLIs move to
 * the open tab as before. A model or effort picked keeps its own path
 * (newTabModel.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabBar from './TabBar.svelte';
import TabLauncher from './TabLauncher.svelte';
import { stubHost, unstubHost } from '../testHost';
import { HttpClient } from '../api/httpClient';
import { historyStore } from '../stores/historyStore.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { layoutStore } from '../stores/layoutStore.svelte';
import { groupsStore } from '../stores/groupsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import { slotPaneId } from '../groups/groupModel';
import type { ClaudeNewConversation, ModelList, SessionRow, Tool } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let host: ReturnType<typeof stubHost>;
let naming: ClaudeNewConversation;

const MODELS: ModelList = { tool: 'claude', efforts: [], models: [] };
const FOLDER = 'D:\\work\\proj-a';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};
const byText = (selector: string, label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>(selector)].find((b) => b.textContent?.trim() === label);
const click = (b: Element | null | undefined): void => { if (!b) throw new Error('no such button'); (b as HTMLElement).click(); flushSync(); };
const creates = (): Record<string, unknown>[] => host.request.mock.calls
  .filter(([m, u]) => m === 'POST' && u === '/api/sessions').map(([, , b]) => JSON.parse(b as string) as Record<string, unknown>);
const modal = (): Element | null => document.querySelector('[aria-labelledby="twin-title"]');
const choice = (label: string): HTMLButtonElement | undefined => byText('[aria-labelledby="twin-title"] button', label);

const LABEL: Partial<Record<Tool, string>> = { claude: 'Claude', codex: 'Codex' };

/** The 새 탭 menu open on `tool`'s tab, ready to click its recent folder. */
interface Screen { name: string; open(tool: Tool): void }
const screens: Screen[] = [
  {
    name: '가로탭 (TabBar)',
    open(tool) {
      mounted = mount(TabBar, { target: document.body, props: { paneId: 'pane-top-left' } });
      flushSync();
      click(document.querySelector('button.new'));
      click(byText('.cli-tab', LABEL[tool]!));
    },
  },
  {
    name: '세로탭 (TabLauncher)',
    open(tool) {
      mounted = mount(TabLauncher, {
        target: document.body,
        props: { paneTool: null, target: null, measure: () => ({ cols: 100, rows: 28 }) },
      });
      (mounted as unknown as { openMenuAt(x: number, y: number): void }).openMenuAt(40, 40);
      flushSync();
      click(byText('.cli-tab', LABEL[tool]!));
    },
  },
];

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 'old-1', tool: 'claude', cwd: FOLDER, command: null, profile: null, paneId: 'pane-top-left', tabLabel: 'proj-a',
  cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

beforeEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  naming = { available: true, reason: null };
  host = stubHost((method, url) => {
    const ok = (b: unknown = {}): { status: number; body: string } => ({ status: 200, body: JSON.stringify(b) });
    if (method === 'POST' && url === '/api/sessions') return ok({ id: 'new-1' });
    if (method === 'GET' && url === '/api/sessions') return ok({ sessions: [] });
    if (method === 'GET' && url === '/api/tools/claude-new-conversation') return ok(naming);
    return ok();
  });
  vi.spyOn(HttpClient.prototype, 'listModels').mockResolvedValue(MODELS);
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  settingsStore.paneMode = 'free';
  historyStore.entries = [
    { tool: 'claude', name: 'proj-a', path: FOLDER, usedAt: 5 },
    { tool: 'codex', name: 'proj-a', path: FOLDER, usedAt: 4 },
  ];
  sessionsStore.sessions = [];
  layoutStore.activeByPane = {};
  groupsStore.groups = [];
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  historyStore.entries = [];
  sessionsStore.sessions = [];
  settingsStore.paneMode = 'cli';
  toastStore.dismiss();
  unstubHost();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe.each(screens)('$name — 같은 폴더에 같은 CLI 탭이 있을 때', (screen) => {
  async function pickRecent(tool: Tool = 'claude'): Promise<void> {
    screen.open(tool);
    click(document.querySelector('.recent'));
    await settle();
  }

  describe('claude', () => {
    it('asks first, naming the open tab, and opens nothing yet', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      expect(modal()).not.toBeNull();
      expect(modal()!.querySelector('h3')!.textContent).toBe("'proj-a'이(가) 이미 열려 있습니다.");
      expect(creates()).toHaveLength(0);
      expect(toastStore.message ?? '').not.toContain('이미 열려 있어');
    });

    it('기존 탭으로 이동 goes to the open tab, as before: a notice and no new tab', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      click(choice('기존 탭으로 이동'));
      await settle();
      expect(creates()).toHaveLength(0);
      expect(toastStore.message).toContain("'proj-a'은(는) 이미 열려 있어 해당 탭으로 이동했습니다");
      expect(modal()).toBeNull();
    });

    it('새 대화로 하나 더 열기 creates the tab with resume:false and no model or effort', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      click(choice('새 대화로 하나 더 열기'));
      await settle();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: FOLDER, tabLabel: 'proj-a', resume: false });
      expect(Object.keys(creates()[0]!)).not.toContain('model');
      expect(Object.keys(creates()[0]!)).not.toContain('effort');
      expect(Object.keys(creates()[0]!)).not.toContain('conversationId');
      expect(modal()).toBeNull();
      expect(toastStore.message ?? '').not.toContain('이미 열려 있어');
    });

    it('the second button is disabled, with the reason, when the daemon cannot name conversations', async () => {
      naming = { available: false, reason: 'version' };
      sessionsStore.sessions = [row()];
      await pickRecent();
      expect(choice('새 대화로 하나 더 열기')!.disabled).toBe(true);
      expect(modal()!.querySelector('.reason')!.textContent).toContain('Claude 버전');
      click(choice('새 대화로 하나 더 열기'));
      await settle();
      expect(creates()).toHaveLength(0);
      // 기존 탭으로 이동 still works.
      click(choice('기존 탭으로 이동'));
      await settle();
      expect(toastStore.message).toContain('이미 열려 있어 해당 탭으로 이동했습니다');
    });

    it('Esc cancels: nothing opened, no notice', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      flushSync();
      expect(modal()).toBeNull();
      expect(creates()).toHaveLength(0);
      expect(toastStore.message ?? '').not.toContain('이미 열려 있어');
    });

    it('a click outside the window cancels too', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      const overlay = modal()!.parentElement!;
      overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSync();
      expect(modal()).toBeNull();
      expect(creates()).toHaveLength(0);
    });

    it('a closed (faded) or 대기 tab of the folder is asked about too', async () => {
      for (const over of [{ status: 'orphaned' }, { status: 'orphaned', standbyAt: 9 }] as const) {
        sessionsStore.sessions = [row(over)];
        await pickRecent();
        expect(modal()).not.toBeNull();
        expect(creates()).toHaveLength(0);
        unmount(mounted!); mounted = null; document.body.innerHTML = '';
      }
    });

    it('a row that ended (exited) is no open tab: the tab opens at once and resumes as it always did', async () => {
      sessionsStore.sessions = [row({ status: 'exited' })];
      await pickRecent();
      expect(modal()).toBeNull();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: FOLDER, resume: true });
    });

    it('no tab on the folder: no window, a plain resume', async () => {
      await pickRecent();
      expect(modal()).toBeNull();
      expect(creates()[0]).toMatchObject({ tool: 'claude', resume: true });
    });

    it('the open tab went away while the window was open: 기존 탭으로 이동 opens the tab like any other', async () => {
      sessionsStore.sessions = [row()];
      await pickRecent();
      sessionsStore.sessions = [];
      click(choice('기존 탭으로 이동'));
      await settle();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: FOLDER, resume: true });
    });

    it('a twin on another folder, or another CLI, is not asked about', async () => {
      sessionsStore.sessions = [row({ cwd: 'D:\\work\\other' }), row({ id: 'x', tool: 'codex' })];
      await pickRecent();
      expect(modal()).toBeNull();
      expect(creates()).toHaveLength(1);
    });
  });

  describe('codex (and the other CLIs): no window, as before', () => {
    it('goes to the open tab with the notice, and opens nothing', async () => {
      sessionsStore.sessions = [row({ id: 'cx', tool: 'codex', tabLabel: 'proj-a' })];
      await pickRecent('codex');
      expect(modal()).toBeNull();
      expect(creates()).toHaveLength(0);
      expect(toastStore.message).toContain("'proj-a'은(는) 이미 열려 있어 해당 탭으로 이동했습니다");
    });

    it('never asks the daemon about claude', async () => {
      sessionsStore.sessions = [row({ id: 'cx', tool: 'codex' })];
      await pickRecent('codex');
      expect(host.request.mock.calls.some(([, u]) => u === '/api/tools/claude-new-conversation')).toBe(false);
    });
  });
});

describe('세로탭 (TabLauncher) — the slot is the one the window was opened for', () => {
  type Target = { groupId: string; slot: number; layout: 'two' | 'four' } | null;
  let current: Target;

  function openAsk(): void {
    sessionsStore.sessions = [row()];
    mounted = mount(TabLauncher, {
      target: document.body,
      // A getter: `target` is read when it is used, as the parent's reactive prop is.
      props: { paneTool: null, get target() { return current; }, measure: () => ({ cols: 100, rows: 28 }) },
    });
    (mounted as unknown as { openMenuAt(x: number, y: number): void }).openMenuAt(40, 40);
    flushSync();
    click(byText('.cli-tab', 'Claude'));
    click(document.querySelector('.recent'));
  }

  it('새 대화로 하나 더 열기 goes to the slot of the click, not to one focused since', async () => {
    current = { groupId: 'g1', slot: 1, layout: 'four' };
    openAsk();
    await settle();
    expect(modal()).not.toBeNull();
    current = { groupId: 'g2', slot: 0, layout: 'two' };
    click(choice('새 대화로 하나 더 열기'));
    await settle();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ groupId: 'g1', groupSlot: 1, resume: false, paneId: slotPaneId('four', 1) });
  });

  it('a failure in 기존 탭으로 이동 is a notice, not an unhandled rejection', async () => {
    current = null;
    openAsk();
    await settle();
    vi.spyOn(groupsStore, 'showSession').mockImplementation(() => { throw new Error('화면 없음'); });
    click(choice('기존 탭으로 이동'));
    await settle();
    expect(toastStore.message).toContain('탭 생성 실패: 화면 없음');
  });
});

describe('가로탭 (TabBar) — a failure in 기존 탭으로 이동 is a notice', () => {
  it('shows it', async () => {
    sessionsStore.sessions = [row()];
    mounted = mount(TabBar, { target: document.body, props: { paneId: 'pane-top-left' } });
    flushSync();
    click(document.querySelector('button.new'));
    click(byText('.cli-tab', 'Claude'));
    click(document.querySelector('.recent'));
    await settle();
    vi.spyOn(layoutStore, 'setActive').mockImplementation(() => { throw new Error('창 없음'); });
    click(choice('기존 탭으로 이동'));
    await settle();
    expect(toastStore.message).toContain('탭 생성 실패: 창 없음');
  });
});

