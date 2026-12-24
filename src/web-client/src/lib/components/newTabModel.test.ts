/**
 * The model and effort picked in the 새 탭 menu reach the create request, on
 * both screens that open tabs from it (가로탭 TabBar, 세로탭 TabLauncher), for
 * each way of opening one (새 프로젝트…, 기존 폴더 열기…, a recent folder);
 * and a tab opened with nothing picked sends neither field.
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
import type { ModelList, SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let host: ReturnType<typeof stubHost>;

const CLAUDE: ModelList = {
  tool: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};
const byText = (selector: string, label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>(selector)].find((b) => b.textContent?.trim() === label);
const click = (b: Element | null | undefined): void => { if (!b) throw new Error('no such button'); (b as HTMLElement).click(); flushSync(); };
const row = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.modal .row')].find((r) => r.querySelector('.name')?.textContent?.trim() === name);
const creates = (): Record<string, unknown>[] => host.request.mock.calls
  .filter(([m, u]) => m === 'POST' && u === '/api/sessions').map(([, , b]) => JSON.parse(b as string) as Record<string, unknown>);

/** Pick opus·high in the open 새 탭 menu. */
async function pickOpusHigh(): Promise<void> {
  click(document.querySelector('.model-btn'));
  await settle();
  click(row('opus'));
  click(byText('.modal .chip', 'high'));
  click(byText('.modal button', '적용'));
}

interface Screen {
  name: string;
  open(): void;
}

const screens: Screen[] = [
  {
    name: '가로탭 (TabBar)',
    open() {
      mounted = mount(TabBar, { target: document.body, props: { paneId: 'pane-top-left' } });
      flushSync();
      click(document.querySelector('button.new'));
      click(byText('.cli-tab', 'Claude'));
    },
  },
  {
    name: '세로탭 (TabLauncher)',
    open() {
      mounted = mount(TabLauncher, {
        target: document.body,
        props: { paneTool: null, target: null, measure: () => ({ cols: 100, rows: 28 }) },
      });
      // The menu opens through TabLauncher's exported function.
      (mounted as unknown as { openMenuAt(x: number, y: number): void }).openMenuAt(40, 40);
      flushSync();
      click(byText('.cli-tab', 'Claude'));
    },
  },
];

beforeEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  host = stubHost((method, url) => {
    const ok = (b: unknown = {}): { status: number; body: string } => ({ status: 200, body: JSON.stringify(b) });
    if (method === 'POST' && url === '/api/sessions') return ok({ id: 'new-1' });
    if (method === 'GET' && url === '/api/sessions') return ok({ sessions: [] });
    return ok();
  });
  vi.spyOn(HttpClient.prototype, 'listModels').mockResolvedValue(CLAUDE);
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  settingsStore.paneMode = 'free';
  historyStore.entries = [{ tool: 'claude', name: 'proj-a', path: 'D:\\work\\proj-a', usedAt: 5 }];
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

describe.each(screens)('$name — 모델 고르고 새 탭', (screen) => {
  it('a recent folder: the create request carries the model and effort', async () => {
    screen.open();
    await pickOpusHigh();
    click(document.querySelector('.recent'));
    await settle();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: 'D:\\work\\proj-a', resume: true, model: 'opus', effort: 'high' });
  });

  it('a recent folder with nothing picked: neither field is sent', async () => {
    screen.open();
    click(document.querySelector('.recent'));
    await settle();
    expect(creates()).toHaveLength(1);
    expect(Object.keys(creates()[0]!)).not.toContain('model');
    expect(Object.keys(creates()[0]!)).not.toContain('effort');
  });

  it('only the part that was picked is sent', async () => {
    screen.open();
    click(document.querySelector('.model-btn'));
    await settle();
    click(row('sonnet'));
    click(byText('.modal button', '적용'));
    click(document.querySelector('.recent'));
    await settle();
    expect(creates()[0]).toMatchObject({ model: 'sonnet' });
    expect(Object.keys(creates()[0]!)).not.toContain('effort');
  });

  it('새 프로젝트…: the choice waits behind the name window and goes with the new tab', async () => {
    screen.open();
    await pickOpusHigh();
    click(byText('.new-btn', '＋ 새 프로젝트…'));
    const name = document.querySelector<HTMLInputElement>('.overlay input')!;
    name.value = 'fresh';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    click(byText('.overlay button', '확인'));
    await settle();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({ tool: 'claude', tabLabel: 'fresh', model: 'opus', effort: 'high' });
  });

  describe('the same folder is already open with the same CLI', () => {
    const open = (): SessionRow => ({
      id: 'old-1', tool: 'claude', cwd: 'D:\\work\\proj-a', command: null, profile: null, paneId: 'pane-top-left', tabLabel: 'proj-a',
      cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
      groupId: null, groupSlot: null,
    });

    it('with nothing picked it asks (twinTabChoice.test.ts); 기존 탭으로 이동 opens no new tab (as before)', async () => {
      sessionsStore.sessions = [open()];
      screen.open();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()).toHaveLength(0);
      click(byText('[aria-labelledby="twin-title"] button', '기존 탭으로 이동'));
      await settle();
      expect(creates()).toHaveLength(0);
      expect(toastStore.message).toContain('이미 열려 있어 해당 탭으로 이동했습니다');
    });

    it('with a model picked it opens a new tab of its own, with the choice', async () => {
      sessionsStore.sessions = [open()];
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ tool: 'claude', cwd: 'D:\\work\\proj-a', model: 'opus', effort: 'high' });
      expect(toastStore.message ?? '').not.toContain('이미 열려 있어');
    });

    it('that new tab does not resume: it must not pick up the conversation the open one has', async () => {
      sessionsStore.sessions = [open()];
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ resume: false });
    });

    it('a closed (faded) tab of that folder counts as open too: no resume', async () => {
      sessionsStore.sessions = [{ ...open(), status: 'orphaned' }];
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()[0]).toMatchObject({ resume: false, model: 'opus' });
    });

    it('another CLI’s tab on that folder is no twin: the new tab resumes as it always did', async () => {
      sessionsStore.sessions = [{ ...open(), tool: 'codex' }];
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()[0]).toMatchObject({ tool: 'claude', resume: true, model: 'opus' });
    });

    it('no tab open on the folder: a model picked still resumes (the folder’s own conversation)', async () => {
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()[0]).toMatchObject({ resume: true, model: 'opus' });
    });

    it('with only an effort picked it opens a new tab too', async () => {
      sessionsStore.sessions = [open()];
      screen.open();
      click(document.querySelector('.model-btn'));
      await settle();
      click(byText('.modal .chip', 'max'));
      click(byText('.modal button', '적용'));
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()).toHaveLength(1);
      expect(creates()[0]).toMatchObject({ effort: 'max' });
    });

    it('a model picked and then put back to 기본 goes to the tab again', async () => {
      sessionsStore.sessions = [open()];
      screen.open();
      await pickOpusHigh();
      click(document.querySelector('.model-btn'));
      await settle();
      click(row('기본 (CLI 설정을 따름)'));
      click(byText('.modal .chip', '기본'));
      click(byText('.modal button', '적용'));
      click(document.querySelector('.recent'));
      await settle();
      expect(creates()).toHaveLength(0);
    });
  });

  it('새 프로젝트… cancelled, the next one starts on the defaults', async () => {
    screen.open();
    await pickOpusHigh();
    click(byText('.new-btn', '＋ 새 프로젝트…'));
    click(byText('.overlay button', '취소'));
    // A new opening of the menu: nothing is carried over.
    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    screen.open();
    expect(document.querySelector('.model-btn')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('모델: 기본 ▾');
  });
});
