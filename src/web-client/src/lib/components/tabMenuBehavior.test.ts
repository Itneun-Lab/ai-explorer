/**
 * What a tab's menu does on each screen style, as the user meets it: the
 * items shown per tab state, the requests each action sends, what happens
 * after (the pane's active tab moves, the screen follows a restart) and the
 * notice when one fails. The 가로탭 (TabBar) and 세로탭 (GroupMenus) menus
 * share most of it; the rest is spelled out per screen below, so a change on
 * one side that the other doesn't get shows up here.
 *
 * Driven through the DOM only (right-click / groupUi.open, the menu and
 * dialog buttons); observed through the requests stubHost sees, the toast
 * and the stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabBar from './TabBar.svelte';
import GroupMenus from './GroupMenus.svelte';
import { stubHost, unstubHost } from '../testHost';
import { groupUi } from '../groups/groupUi.svelte';
import { groupsStore } from '../stores/groupsStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
import { closedTabsStore } from '../stores/closedTabsStore.svelte';
import { activityStore } from '../stores/activityStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import { tabNoteStore } from '../stores/tabNoteStore.svelte';
import { tabInfoStore } from '../stores/tabInfoStore.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import type { SessionRow, TabGroupDto } from '../api/types';

const PANE: PaneId = 'pane-top-left';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let host: ReturnType<typeof stubHost>;
let clip: ReturnType<typeof vi.fn>;
/** Requests that fail: "METHOD url" → status/body, plus an optional effect
 *  on the daemon's rows (a restart that fails after stopping the old tab). */
const failures = new Map<string, { status: number; body: unknown; effect?: (() => void) | undefined }>();
let daemonRows: SessionRow[] = [];

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) { await new Promise<void>((r) => setTimeout(r, 0)); flushSync(); }
};

// ─── Fixture: the same tabs on both screens ───────────────────────────────
const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `D:\\${id}`, command: null, profile: null, paneId: PANE, tabLabel: id, cliSessionId: null,
  status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});

/** alpha, beta, gamma, delta sit in group a (slots ①–④) on the 세로탭. */
function fixture(grouped: boolean): SessionRow[] {
  const g = (slot: number): Partial<SessionRow> => (grouped ? { groupId: 'a', groupSlot: slot } : {});
  return [
    row('alpha', g(0)), // Claude, running
    row('beta', { tool: 'shell', ...g(1) }), // not Claude/Codex: no 인계 메모 question
    row('gamma', { status: 'orphaned', ...g(2) }), // cut off by an app quit
    row('delta', { tool: 'codex', status: 'orphaned', standbyAt: 9, ...g(3) }), // closed on purpose
    row('zeta'), // another running tab (never in the group)
    row('plain', { tabLabel: null }), // no name of its own
  ];
}

const grp = (id: string): TabGroupDto =>
  ({ id, name: `그룹 ${id}`, layout: 'four', sortOrder: 1, collapsed: false, color: null, closedAt: null });

// ─── A small stand-in daemon ──────────────────────────────────────────────
function startDaemon(): void {
  host = stubHost((method, url, body) => {
    const key = `${method} ${url}`;
    const fail = failures.get(key);
    if (fail) { fail.effect?.(); return { status: fail.status, body: JSON.stringify(fail.body) }; }
    const ok = (b: unknown = {}): { status: number; body: string } => ({ status: 200, body: JSON.stringify(b) });
    if (key === 'GET /api/sessions') return ok({ sessions: daemonRows });
    const m = /^\w+ \/api\/sessions\/([^/]+)(?:\/([\w-]+))?$/.exec(key);
    const at = m ? daemonRows.findIndex((s) => s.id === m[1]) : -1;
    if (m && at >= 0) {
      const s = daemonRows[at]!;
      if (method === 'DELETE') daemonRows.splice(at, 1);
      else if (m[2] === 'suspend') s.status = 'orphaned';
      else if (m[2] === 'pin') s.pinnedAt = (JSON.parse(body!) as { pinned: boolean }).pinned ? 5 : null;
      else if (m[2] === 'restart') {
        const next = { ...s, id: `${s.id}-r`, status: 'running' as const };
        daemonRows.splice(at, 1, next);
        return ok({ id: next.id });
      } else if (m[2] === 'model') {
        // A running tab is restarted on the new choice (new id); one with no process only keeps it.
        const b = JSON.parse(body!) as { model: string | null; effort: string | null };
        if (s.status === 'running') {
          const next = { ...s, id: `${s.id}-m`, model: b.model, effort: b.effort };
          daemonRows.splice(at, 1, next);
          return ok({ id: next.id });
        }
        s.model = b.model;
        s.effort = b.effort;
        return ok({ id: s.id });
      }
    }
    if (key === 'GET /api/models/codex') {
      return ok({
        tool: 'codex', efforts: ['low', 'medium', 'high'], effortsByModel: { 'gpt-5.5': ['low', 'medium', 'high', 'xhigh'] },
        models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }],
      });
    }
    if (key === 'GET /api/models/claude') {
      return ok({
        tool: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        models: [{ id: 'fable', label: 'fable' }, { id: 'opus', label: 'opus' }, { id: 'sonnet', label: 'sonnet' }],
      });
    }
    if (key === 'POST /api/sessions/discard-restore') {
      const id = (JSON.parse(body!) as { id: string }).id;
      daemonRows = daemonRows.filter((s) => s.id !== id);
    }
    return ok();
  });
}

const fails = (key: string, status = 500, body: unknown = { error: 'boom' }, effect?: () => void): void => {
  failures.set(key, { status, body, effect });
};

/** Every request but the sessions refresh, as "METHOD url body". */
const writes = (): string[] => host.request.mock.calls
  .map(([m, u, b]) => (b ? `${m} ${u} ${b}` : `${m} ${u}`))
  .filter((s) => s !== 'GET /api/sessions');
const refreshes = (): number => host.request.mock.calls.filter(([m, u]) => m === 'GET' && u === '/api/sessions').length;
const putActive = (sid: string | null, tool = 'claude'): string =>
  `PUT /api/panes/${PANE} ${JSON.stringify({ tool: sid ? tool : null, activeSessionId: sid })}`;

// ─── DOM helpers ──────────────────────────────────────────────────────────
const menuLabels = (): string[] => [...document.querySelectorAll('.menu button')].map((b) => b.textContent!.trim());
const menuItem = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.menu button')].find((b) => b.textContent?.trim() === label);
const dialog = (): HTMLElement | null => document.querySelector('.overlay');
const dialogButton = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.overlay button')].find((b) => b.textContent?.trim() === label);
const choose = (label: string): void => {
  const b = menuItem(label);
  if (!b) throw new Error(`no menu item ${label}; have ${menuLabels().join(' | ')}`);
  b.click();
  flushSync();
};
const press = (label: string): void => {
  const b = dialogButton(label);
  if (!b) throw new Error(`no dialog button ${label}`);
  b.click();
  flushSync();
};
function typeIntoDialog(text: string): void {
  const input = document.querySelector<HTMLInputElement>('.overlay input')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

// ─── The two screens ──────────────────────────────────────────────────────
interface Screen {
  name: string;
  grouped: boolean;
  mount(): void;
  /** Open the menu of tab `sid` (right-click on its tab / groupUi). */
  openMenu(sid: string): void;
}

const paneScreen: Screen = {
  name: '가로탭', grouped: false,
  mount() { mounted = mount(TabBar, { target: document.body, props: { paneId: PANE } }); flushSync(); },
  openMenu(sid) {
    const label = sessionsStore.sessions.find((s) => s.id === sid)!.tabLabel ?? 'claude';
    const tab = [...document.querySelectorAll('.tabs .tab')].find((t) => t.textContent!.includes(label));
    if (!tab) throw new Error(`no tab ${sid}`);
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    flushSync();
  },
};

const groupScreen: Screen = {
  name: '세로탭', grouped: true,
  mount() { mounted = mount(GroupMenus, { target: document.body }); flushSync(); },
  openMenu(sid) { groupUi.open({ kind: 'tab', sid, x: 10, y: 10 }); flushSync(); },
};

function setup(screen: Screen): void {
  daemonRows = fixture(screen.grouped).map((r) => ({ ...r }));
  sessionsStore.sessions = fixture(screen.grouped).map((r) => ({ ...r }));
  if (screen.grouped) { groupsStore.groups = [grp('a')]; groupsStore.savedScreen = 't:zeta'; }
  screen.mount();
  host.request.mockClear();
}

beforeEach(() => {
  document.body.innerHTML = '';
  failures.clear();
  startDaemon();
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  // jsdom's CSS has no escape().
  if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') vi.stubGlobal('CSS', { escape: (s: string) => s });
  // ...nor scrollIntoView (the open tab list scrolls its row into view).
  Element.prototype.scrollIntoView = () => undefined;
  clip = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clip }, configurable: true });
  layoutStore.activeByPane = {};
  (layoutStore as unknown as { activeHistory: Record<string, string[]> }).activeHistory = {};
  closedTabsStore.buf = [];
  settingsStore.yoloMode = false;
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  groupUi.close();
  tabNoteStore.close();
  tabInfoStore.close();
  groupsStore.groups = [];
  groupsStore.savedScreen = null;
  sessionsStore.sessions = [];
  toastStore.dismiss();
  unstubHost();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** zeta shown before alpha: closing or stopping alpha falls back to zeta. */
function showAlphaAfterZeta(): void {
  layoutStore.setActive(PANE, 'zeta');
  layoutStore.setActive(PANE, 'alpha');
  flushSync();
  host.request.mockClear();
}

// ═══ What both screens do the same way ═══════════════════════════════════
describe.each([paneScreen, groupScreen])('$name 탭 메뉴 — 두 화면이 같은 동작', (screen) => {
  beforeEach(() => setup(screen));

  it('메모 쓰기와 정보 보기는 그 탭의 창을 연다', () => {
    screen.openMenu('alpha');
    choose('메모 쓰기…');
    expect(tabNoteStore.sid).toBe('alpha');
    screen.openMenu('beta');
    choose('정보 보기…');
    expect(tabInfoStore.sid).toBe('beta');
    expect(writes()).toEqual([]);
  });

  it('폴더 열기: 요청을 보내고 알린다', async () => {
    screen.openMenu('alpha');
    choose('폴더 열기');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/alpha/open-folder']);
    expect(toastStore.message).toBe('폴더를 열었습니다.');
  });

  it('경로 복사: 클립보드에 쓰고 알린다', async () => {
    screen.openMenu('alpha');
    choose('경로 복사');
    await settle();
    expect(clip).toHaveBeenCalledWith('D:\\alpha');
    expect(toastStore.message).toBe('경로를 복사했습니다: D:\\alpha');
    expect(writes()).toEqual([]);
  });

  it('이름 변경: 입력 창 → 앞뒤 공백을 뗀 이름을 보낸다. 취소하면 아무것도 안 보낸다', async () => {
    screen.openMenu('alpha');
    choose('이름 변경');
    expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 이름 변경');
    press('취소');
    await settle();
    expect(dialog()).toBeNull();
    expect(writes()).toEqual([]);

    screen.openMenu('alpha');
    choose('이름 변경');
    expect(document.querySelector<HTMLInputElement>('.overlay input')!.value).toBe('alpha');
    typeIntoDialog('  새 이름  ');
    press('확인');
    await settle();
    expect(dialog()).toBeNull();
    expect(writes()).toEqual(['POST /api/sessions/alpha/rename {"label":"새 이름"}']);
    expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.tabLabel).toBe('새 이름');
  });

  it('이름 변경이 실패하면 알린다', async () => {
    fails('POST /api/sessions/alpha/rename');
    screen.openMenu('alpha');
    choose('이름 변경');
    typeIntoDialog('새 이름');
    press('확인');
    await settle();
    expect(toastStore.message).toBe('이름 변경 실패: boom');
    expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.tabLabel).toBe('alpha');
  });

  it('세션 닫기(Claude): 인계 메모 안내와 함께 묻고, 취소하면 그대로, 확인하면 닫는다', async () => {
    showAlphaAfterZeta();
    screen.openMenu('alpha');
    choose('세션 닫기');
    expect(dialog()!.querySelector('h3')!.textContent).toBe('세션 닫기');
    const text = dialog()!.querySelector('p')!.textContent!;
    expect(text).toContain("'alpha' 세션을 닫을까요?");
    expect(text).toContain('인계 메모(docs/handoff.md)');
    expect(dialogButton('세션 닫기')).toBeDefined();
    press('취소');
    await settle();
    expect(writes()).toEqual([]);

    screen.openMenu('alpha');
    choose('세션 닫기');
    press('세션 닫기');
    await settle();
    // The tab stays, faded; the pane moves on to the tab used before it.
    expect(writes()).toEqual(['POST /api/sessions/alpha/suspend', putActive('zeta')]);
    expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.status).toBe('orphaned');
    expect(layoutStore.getActive(PANE)).toBe('zeta');
    expect(closedTabsStore.size).toBe(0);
  });

  it('세션 닫기(Claude): 확인한 뒤 실패하면 알린다', async () => {
    fails('POST /api/sessions/alpha/suspend');
    screen.openMenu('alpha');
    choose('세션 닫기');
    press('세션 닫기');
    await settle();
    expect(toastStore.message).toBe('세션 닫기 실패: boom');
  });

  it('세션 닫기(Claude·Codex가 아닌 도구): 묻지 않고 바로 닫는다', async () => {
    screen.openMenu('beta');
    choose('세션 닫기');
    await settle();
    expect(dialog()).toBeNull();
    expect(writes()).toEqual(['POST /api/sessions/beta/suspend']);
  });

  it('탭 닫기(실행 중): 묻고, 취소하면 그대로, 확인하면 끝내고 탭을 지운다', async () => {
    showAlphaAfterZeta();
    activityStore.mark('alpha');
    screen.openMenu('alpha');
    choose('탭 닫기');
    expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 종료');
    expect(dialog()!.querySelector('p')!.textContent).toBe("'alpha' 탭을 종료하시겠습니까? 실행 중인 Claude 세션이 종료됩니다.");
    expect(dialogButton('종료')).toBeDefined();
    press('취소');
    await settle();
    expect(writes()).toEqual([]);
    expect(sessionsStore.sessions.some((s) => s.id === 'alpha')).toBe(true);

    screen.openMenu('alpha');
    choose('탭 닫기');
    press('종료');
    await settle();
    expect(writes()).toEqual(['DELETE /api/sessions/alpha', putActive('zeta')]);
    expect(sessionsStore.sessions.some((s) => s.id === 'alpha')).toBe(false);
    expect(layoutStore.getActive(PANE)).toBe('zeta');
    // 닫은 탭 can bring it back; its activity dot is dropped.
    expect(closedTabsStore.buf).toEqual([{ tool: 'claude', name: 'alpha', label: 'alpha', cwd: 'D:\\alpha', paneId: PANE }]);
    expect(activityStore.has('alpha')).toBe(false);
  });

  it('탭 닫기: 묻는 사이 유휴로 닫힌 탭은 끝낼 프로세스가 없어 지우기만 한다', async () => {
    screen.openMenu('alpha');
    choose('탭 닫기');
    const live = sessionsStore.sessions.find((s) => s.id === 'alpha')!;
    live.status = 'orphaned';
    live.standbyAt = 5;
    press('종료');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/discard-restore {"id":"alpha"}']);
  });

  it('탭 닫기(닫힌 탭): 묻지 않고 지운다', async () => {
    for (const sid of ['gamma', 'delta']) {
      screen.openMenu(sid);
      choose('탭 닫기');
      await settle();
      expect(dialog()).toBeNull();
    }
    expect(writes()).toEqual([
      'POST /api/sessions/discard-restore {"id":"gamma"}',
      'POST /api/sessions/discard-restore {"id":"delta"}',
    ]);
    expect(sessionsStore.sessions.map((s) => s.id)).toEqual(['alpha', 'beta', 'zeta', 'plain']);
  });

  it('탭 닫기(닫힌 탭): 지우지 못하면 알린다', async () => {
    fails('POST /api/sessions/discard-restore');
    screen.openMenu('gamma');
    choose('탭 닫기');
    await settle();
    expect(toastStore.message).toBe('탭 제거 실패: boom');
    expect(sessionsStore.sessions.some((s) => s.id === 'gamma')).toBe(true);
  });

  describe('이 CLI 기본모델 변경…', () => {
    const picker = (): HTMLElement | null => document.querySelector('[role="dialog"][aria-label^="모델 선택"]');
    const row = (name: string): HTMLButtonElement | undefined =>
      [...document.querySelectorAll<HTMLButtonElement>('.overlay .row')].find((r) => r.querySelector('.name')?.textContent === name);
    const chip = (name: string): HTMLButtonElement | undefined =>
      [...document.querySelectorAll<HTMLButtonElement>('.overlay .chip')].find((c) => c.textContent?.trim() === name);
    const click = (b: HTMLButtonElement | undefined, what: string): void => {
      if (!b) throw new Error(`no ${what}`);
      b.click();
      flushSync();
    };
    /** What was sent, but for reading the model list. */
    const sent = (): string[] => writes().filter((w) => !w.startsWith('GET /api/models/'));
    const modelWrites = (): string[] => sent().filter((w) => w.includes('/model'));
    /** Open 이 CLI 기본모델 변경… on `sid` and wait for the model list. */
    async function openPicker(sid: string): Promise<void> {
      screen.openMenu(sid);
      choose('이 CLI 기본모델 변경…');
      await settle();
      expect(picker()).not.toBeNull();
    }
    /** Is the screen showing tab `sid` now (the restarted tab takes the old one's place)? */
    const showing = (sid: string): boolean => (screen.grouped ? JSON.stringify(groupsStore.screen) === JSON.stringify({ kind: 'group', id: 'a' }) : layoutStore.getActive(PANE) === sid);

    it('실행 중인 탭: 고르고 적용하면 다시 시작한다고 묻고, 확인하면 새 값으로 다시 시작해 새 탭을 보인다', async () => {
      await openPicker('alpha');
      expect(picker()!.textContent).toContain('적용하면 대화를 이어서 탭을 다시 시작합니다');
      click(row('opus'), 'opus');
      click(chip('high'), 'high');
      press('적용');
      expect(picker()).toBeNull();
      expect(dialog()!.querySelector('h3')!.textContent).toBe('이 CLI 기본모델 변경');
      expect(dialog()!.querySelector('p')!.textContent).toContain("'alpha' 탭을 opus·high(으)로 바꿔 다시 시작할까요?");
      press('취소');
      await settle();
      expect(sent()).toEqual([]);

      await openPicker('alpha');
      click(row('opus'), 'opus');
      click(chip('high'), 'high');
      press('적용');
      press('다시 시작');
      await settle();
      expect(modelWrites()).toEqual(['POST /api/sessions/alpha/model {"model":"opus","effort":"high","cols":100,"rows":28}']);
      expect(sessionsStore.sessions.map((s) => s.id)).toContain('alpha-m');
      expect(sessionsStore.sessions.map((s) => s.id)).not.toContain('alpha');
      expect(sessionsStore.sessions.find((s) => s.id === 'alpha-m')).toMatchObject({ model: 'opus', effort: 'high' });
      expect(showing('alpha-m')).toBe(true);
      expect(toastStore.message).toBeNull();
    });

    it('지금 값이 골라져 열리고, 바꾸지 않고 적용하면 아무것도 보내지 않는다', async () => {
      const a = sessionsStore.sessions.find((s) => s.id === 'alpha')!;
      a.model = 'opus';
      a.effort = 'high';
      await openPicker('alpha');
      expect(row('opus')!.getAttribute('aria-selected')).toBe('true');
      expect(chip('high')!.getAttribute('aria-pressed')).toBe('true');
      press('적용');
      await settle();
      expect(dialog()).toBeNull();
      expect(sent()).toEqual([]);
    });

    it('기본으로 되돌리면 model·effort를 null로 보낸다', async () => {
      const a = sessionsStore.sessions.find((s) => s.id === 'alpha')!;
      a.model = 'opus';
      a.effort = 'high';
      await openPicker('alpha');
      click(row('기본 (CLI 설정을 따름)'), '기본');
      click(chip('기본'), 'effort 기본');
      press('적용');
      press('다시 시작');
      await settle();
      expect(modelWrites()).toEqual(['POST /api/sessions/alpha/model {"model":null,"effort":null,"cols":100,"rows":28}']);
    });

    it('닫힌 탭: 묻지 않고 값만 저장하고, 탭은 그대로(다시 시작하지 않는다)', async () => {
      for (const [sid, model, effort] of [['gamma', 'sonnet', null], ['delta', 'gpt-5.5', 'xhigh']] as const) {
        screen.openMenu(sid);
        choose('이 CLI 기본모델 변경…');
        await settle();
        expect(picker()!.textContent).toContain('값만 저장하고 다음에 열 때 적용합니다');
        expect(picker()!.textContent).not.toContain('다시 시작합니다');
        click(row(model), model);
        if (effort) click(chip(effort), effort);
        press('적용');
        await settle();
        expect(dialog()).toBeNull();
      }
      expect(sent()).toEqual([
        'POST /api/sessions/gamma/model {"model":"sonnet","effort":null,"cols":100,"rows":28}',
        'POST /api/sessions/delta/model {"model":"gpt-5.5","effort":"xhigh","cols":100,"rows":28}',
      ]);
      expect(sessionsStore.sessions.map((s) => s.id)).toEqual(['alpha', 'beta', 'gamma', 'delta', 'zeta', 'plain']);
      expect(sessionsStore.sessions.find((s) => s.id === 'gamma')).toMatchObject({ model: 'sonnet', status: 'orphaned' });
      expect(sessionsStore.sessions.find((s) => s.id === 'delta')).toMatchObject({ model: 'gpt-5.5', effort: 'xhigh', status: 'orphaned' });
    });

    it('셸 탭에는 항목이 없다', () => {
      screen.openMenu('beta');
      expect(menuLabels()).not.toContain('이 CLI 기본모델 변경…');
    });

    it('중지된 뒤 실패하면 알리고 목록을 새로 읽는다', async () => {
      fails('POST /api/sessions/alpha/model', 500, { error: 'boom' }, () => {
        daemonRows.find((s) => s.id === 'alpha')!.status = 'orphaned';
      });
      await openPicker('alpha');
      click(row('opus'), 'opus');
      press('적용');
      press('다시 시작');
      await settle();
      expect(toastStore.message).toBe('이 CLI 기본모델 변경 실패: boom');
      expect(refreshes()).toBe(1);
      expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.status).toBe('orphaned');
    });

    it('업데이트 중이라 거절되면 알린다', async () => {
      fails('POST /api/sessions/alpha/model', 409, { error: 'tool-updating', tool: 'claude' });
      await openPicker('alpha');
      click(row('opus'), 'opus');
      press('적용');
      press('다시 시작');
      await settle();
      expect(toastStore.message).toBe('이 CLI 기본모델 변경 실패: Claude 업데이트가 진행 중이라 지금은 열 수 없습니다. 업데이트가 끝나면 다시 시도하세요.');
      expect(sessionsStore.sessions.map((s) => s.id)).toContain('alpha');
    });

    it('Esc는 고르기 창만 닫고 아무것도 보내지 않는다', async () => {
      await openPicker('alpha');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      flushSync();
      expect(picker()).toBeNull();
      expect(dialog()).toBeNull();
      expect(sent()).toEqual([]);
    });
  });
});

// ═══ 가로탭 only ═════════════════════════════════════════════════════════
describe('가로탭 탭 메뉴 — 항목은 탭 상태에 따라', () => {
  beforeEach(() => setup(paneScreen));

  it('실행 중: 폴더·경로·이름·메모·정보·모델·고정, 세션 닫기, 탭 닫기 순', () => {
    paneScreen.openMenu('alpha');
    expect(menuLabels()).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '세션 닫기', '탭 닫기']);
    expect(menuItem('탭 닫기')!.classList.contains('danger')).toBe(true);
    expect(menuItem('세션 닫기')!.classList.contains('danger')).toBe(false);
  });

  it('메모가 있으면 메모 보기·고치기…, 고정돼 있으면 고정 해제', () => {
    const a = sessionsStore.sessions.find((s) => s.id === 'alpha')!;
    a.tabNote = '메모';
    a.pinnedAt = 3;
    paneScreen.openMenu('alpha');
    expect(menuLabels()).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 보기·고치기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정 해제', '세션 닫기', '탭 닫기']);
  });

  it('닫힌 탭: 세션 닫기가 없다', () => {
    for (const sid of ['gamma', 'delta']) {
      groupUi.close();
      paneScreen.openMenu(sid);
      expect(menuLabels()).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '탭 닫기']);
      document.body.click();
      flushSync();
    }
  });

  it('탭 다시 시작은 메뉴에 없다(↻ 버튼이 한다)', () => {
    paneScreen.openMenu('alpha');
    expect(menuLabels()).not.toContain('탭 다시 시작');
    expect(menuLabels()).not.toContain('그룹으로 이동…');
  });
});

describe('가로탭 탭 메뉴 — 가로탭만의 동작', () => {
  beforeEach(() => setup(paneScreen));

  it('이름 변경의 처음 글자: 이름이 없는 탭은 도구 이름(claude)', () => {
    paneScreen.openMenu('plain');
    choose('이름 변경');
    expect(document.querySelector<HTMLInputElement>('.overlay input')!.value).toBe('claude');
  });

  it('고정 → 고정 해제, 실패하면 알린다', async () => {
    paneScreen.openMenu('alpha');
    choose('고정');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/alpha/pin {"pinned":true}']);
    expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.pinnedAt).toBe(5);

    host.request.mockClear();
    paneScreen.openMenu('alpha');
    choose('고정 해제');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/alpha/pin {"pinned":false}']);

    fails('POST /api/sessions/alpha/pin');
    paneScreen.openMenu('alpha');
    choose('고정');
    await settle();
    expect(toastStore.message).toBe('고정 변경 실패: boom');
  });

  it('탭의 📌 버튼도 같은 고정이고, 고정된 탭에는 📌·× 버튼이 없다', async () => {
    const tabOf = (label: string): Element => [...document.querySelectorAll('.tabs .tab')].find((t) => t.textContent!.includes(label))!;
    tabOf('alpha').querySelector<HTMLButtonElement>('button.pin')!.click();
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/alpha/pin {"pinned":true}']);
    expect(tabOf('alpha').querySelector('button.pin')).toBeNull();
    expect(tabOf('alpha').querySelector('button.x')).toBeNull();
  });

  it('폴더 열기·경로 복사·세션 닫기(확인 없는 도구)가 실패하면 그 이름으로 알린다', async () => {
    fails('POST /api/sessions/alpha/open-folder');
    paneScreen.openMenu('alpha');
    choose('폴더 열기');
    await settle();
    expect(toastStore.message).toBe('폴더 열기 실패: boom');

    clip.mockRejectedValueOnce(new Error('nope'));
    paneScreen.openMenu('alpha');
    choose('경로 복사');
    await settle();
    expect(toastStore.message).toBe('경로 복사 실패: nope');

    fails('POST /api/sessions/beta/suspend');
    paneScreen.openMenu('beta');
    choose('세션 닫기');
    await settle();
    expect(toastStore.message).toBe('세션 닫기 실패: boom');
  });

  it('탭 이름을 두 번 눌러 바꾸는 것도 같은 요청이고, 실패하면 같은 알림', async () => {
    const edit = async (from: string, next: string): Promise<void> => {
      const tab = [...document.querySelectorAll('.tabs .tab')].find((t) => t.textContent!.includes(from))!;
      tab.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      flushSync();
      await Promise.resolve();
      const input = tab.querySelector<HTMLInputElement>('input')!;
      input.value = next;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await settle();
    };
    await edit('alpha', 'inline');
    expect(writes()).toEqual(['POST /api/sessions/alpha/rename {"label":"inline"}']);

    fails('POST /api/sessions/alpha/rename');
    await edit('inline', 'again');
    expect(toastStore.message).toBe('이름 변경 실패: boom');
  });

  it('탭의 × 버튼은 메뉴의 탭 닫기와 같은 질문을 한다', async () => {
    [...document.querySelectorAll('.tabs .tab')].find((t) => t.textContent!.includes('alpha'))!
      .querySelector<HTMLButtonElement>('button.x')!.click();
    flushSync();
    expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 종료');
    press('종료');
    await settle();
    expect(writes()).toEqual(['DELETE /api/sessions/alpha']);
  });

  it('닫힌 탭을 지우면 활성 탭이 직전에 쓰던 탭으로 옮겨진다', async () => {
    layoutStore.setActive(PANE, 'zeta');
    layoutStore.setActive(PANE, 'gamma');
    host.request.mockClear();
    paneScreen.openMenu('gamma');
    choose('탭 닫기');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/discard-restore {"id":"gamma"}', putActive('zeta')]);
    expect(layoutStore.getActive(PANE)).toBe('zeta');
  });

  describe('↻ 탭 다시 시작', () => {
    const button = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('button.restart')!;

    it('활성 탭이 실행 중일 때만 누를 수 있다', () => {
      expect(button().disabled).toBe(true);
      layoutStore.setActive(PANE, 'gamma');
      flushSync();
      expect(button().disabled).toBe(true);
      layoutStore.setActive(PANE, 'alpha');
      flushSync();
      expect(button().disabled).toBe(false);
      expect(button().getAttribute('aria-label')).toBe('탭 다시 시작');
    });

    it('묻고, 다시 시작하고, 새 탭을 활성으로 한다', async () => {
      layoutStore.setActive(PANE, 'alpha');
      flushSync();
      host.request.mockClear();
      button().click();
      flushSync();
      expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 다시 시작');
      expect(dialog()!.querySelector('p')!.textContent).toContain("'alpha' 탭을 다시 시작할까요?");
      expect(dialogButton('다시 시작')).toBeDefined();
      press('취소');
      await settle();
      expect(writes()).toEqual([]);

      button().click();
      flushSync();
      press('다시 시작');
      await settle();
      expect(writes()).toEqual([
        'POST /api/sessions/alpha/restart {"cols":100,"rows":28,"yoloMode":false}',
        putActive('alpha-r'),
      ]);
      expect(layoutStore.getActive(PANE)).toBe('alpha-r');
    });

    it('중지된 뒤 실패하면 알리고, 목록을 새로 읽고, 멈춘 탭 대신 다른 실행 중 탭을 보인다', async () => {
      showAlphaAfterZeta();
      fails('POST /api/sessions/alpha/restart', 500, { error: 'boom' }, () => {
        daemonRows.find((s) => s.id === 'alpha')!.status = 'orphaned';
      });
      button().click();
      flushSync();
      press('다시 시작');
      await settle();
      expect(toastStore.message).toBe('탭 다시 시작 실패: boom');
      expect(refreshes()).toBe(1);
      expect(layoutStore.getActive(PANE)).toBe('zeta');
      expect(writes()).toContain(putActive('zeta'));
    });

    it('업데이트 중이라 거절되면 알리기만 한다(아무것도 멈추지 않았으니 새로 읽지도, 탭을 옮기지도 않는다)', async () => {
      showAlphaAfterZeta();
      fails('POST /api/sessions/alpha/restart', 409, { error: 'tool-updating', tool: 'claude' });
      button().click();
      flushSync();
      press('다시 시작');
      await settle();
      expect(toastStore.message).toBe('탭 다시 시작 실패: Claude 업데이트가 진행 중이라 지금은 열 수 없습니다. 업데이트가 끝나면 다시 시도하세요.');
      expect(refreshes()).toBe(0);
      expect(layoutStore.getActive(PANE)).toBe('alpha');
      expect(writes()).toEqual(['POST /api/sessions/alpha/restart {"cols":100,"rows":28,"yoloMode":false}']);
    });

    it('묻는 사이 유휴로 닫힌 탭도 그대로 다시 시작을 요청한다(실행 중인지 다시 보지 않는다)', async () => {
      layoutStore.setActive(PANE, 'alpha');
      flushSync();
      host.request.mockClear();
      button().click();
      flushSync();
      sessionsStore.sessions.find((s) => s.id === 'alpha')!.status = 'orphaned';
      press('다시 시작');
      await settle();
      expect(writes()[0]).toBe('POST /api/sessions/alpha/restart {"cols":100,"rows":28,"yoloMode":false}');
    });
  });
});

describe('가로탭 탭 메뉴 — 목록으로 접힌 탭 줄(설정 › 탭 표시 방식 › 목록)', () => {
  beforeEach(() => {
    settingsStore.tabStyle = 'list';
    setup(paneScreen);
    layoutStore.setActive(PANE, 'alpha');
    flushSync();
    host.request.mockClear();
  });
  afterEach(() => { settingsStore.tabStyle = 'tabs'; });

  const header = (): HTMLElement => document.querySelector<HTMLElement>('button.header')!;
  const openList = (): void => { header().click(); flushSync(); };
  const rowOf = (label: string): HTMLElement =>
    [...document.querySelectorAll<HTMLElement>('.list .row')].find((r) => r.querySelector('.label')!.textContent === label)!;

  it('머리글(보이는 탭)을 우클릭하면 그 탭의 같은 메뉴가 열린다', () => {
    header().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    flushSync();
    expect(menuLabels()).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '세션 닫기', '탭 닫기']);
    choose('이름 변경');
    expect(document.querySelector<HTMLInputElement>('.overlay input')!.value).toBe('alpha');
  });

  it('목록의 행을 우클릭하면 그 행 탭의 메뉴, × 는 탭 닫기 질문, 📌 는 고정', async () => {
    openList();
    rowOf('gamma').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    flushSync();
    expect(menuLabels()).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '탭 닫기']);
    document.body.click();
    flushSync();

    rowOf('alpha').querySelector<HTMLButtonElement>('button.x')!.click();
    flushSync();
    expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 종료');
    press('취소');

    rowOf('beta').querySelector<HTMLButtonElement>('button.pin')!.click();
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/beta/pin {"pinned":true}']);
  });
});

// ═══ 세로탭 only ═════════════════════════════════════════════════════════
describe('세로탭 탭 메뉴 — 항목은 탭 상태에 따라', () => {
  beforeEach(() => setup(groupScreen));

  it('그룹 안의 실행 중 탭: 이름·메모·정보·모델·폴더·경로, 이동·빼기, 다시 시작·세션 닫기·탭 닫기 순', () => {
    groupScreen.openMenu('alpha');
    expect(menuLabels()).toEqual([
      '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '그룹에서 빼기',
      '탭 다시 시작', '세션 닫기', '탭 닫기',
    ]);
    expect(menuItem('탭 닫기')!.classList.contains('danger')).toBe(true);
  });

  it('그룹 밖의 탭은 그룹에서 빼기가 없다', () => {
    groupScreen.openMenu('zeta');
    expect(menuLabels()).toEqual([
      '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '탭 다시 시작', '세션 닫기', '탭 닫기',
    ]);
  });

  it('닫힌 탭: 다시 시작·세션 닫기가 없고, 메모가 있으면 메모 보기·고치기…', () => {
    sessionsStore.sessions.find((s) => s.id === 'gamma')!.tabNote = '메모';
    groupScreen.openMenu('gamma');
    expect(menuLabels()).toEqual([
      '이름 변경', '메모 보기·고치기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '그룹에서 빼기', '탭 닫기',
    ]);
    groupUi.close();
    flushSync();
    groupScreen.openMenu('delta');
    expect(menuLabels()).toEqual([
      '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '그룹에서 빼기', '탭 닫기',
    ]);
  });

  it('고정은 없다', () => {
    groupScreen.openMenu('alpha');
    expect(menuLabels()).not.toContain('고정');
    expect(menuLabels()).not.toContain('고정 해제');
  });
});

describe('세로탭 탭 메뉴 — 세로탭만의 동작', () => {
  beforeEach(() => setup(groupScreen));

  it('이름 변경의 처음 글자: 이름이 없는 탭은 도구의 표시 이름(Claude)', () => {
    groupScreen.openMenu('plain');
    choose('이름 변경');
    expect(document.querySelector<HTMLInputElement>('.overlay input')!.value).toBe('Claude');
  });

  it('폴더 열기·경로 복사·세션 닫기(확인 없는 도구)가 실패하면 작업 실패로 알린다', async () => {
    fails('POST /api/sessions/alpha/open-folder');
    groupScreen.openMenu('alpha');
    choose('폴더 열기');
    await settle();
    expect(toastStore.message).toBe('작업 실패: boom');

    clip.mockRejectedValueOnce(new Error('nope'));
    groupScreen.openMenu('alpha');
    choose('경로 복사');
    await settle();
    expect(toastStore.message).toBe('작업 실패: nope');

    fails('POST /api/sessions/beta/suspend');
    groupScreen.openMenu('beta');
    choose('세션 닫기');
    await settle();
    expect(toastStore.message).toBe('작업 실패: boom');
  });

  it('탭 닫기를 확인한 뒤 실패하면 알린다', async () => {
    fails('DELETE /api/sessions/alpha');
    groupScreen.openMenu('alpha');
    choose('탭 닫기');
    press('종료');
    await settle();
    expect(toastStore.message).toBe('탭 닫기 실패: boom');
    expect(sessionsStore.sessions.some((s) => s.id === 'alpha')).toBe(true);
  });

  it('닫힌 탭을 지워도 활성 탭은 옮기지 않는다(PUT /api/panes 없음)', async () => {
    layoutStore.setActive(PANE, 'zeta');
    layoutStore.setActive(PANE, 'gamma');
    host.request.mockClear();
    groupScreen.openMenu('gamma');
    choose('탭 닫기');
    await settle();
    expect(writes()).toEqual(['POST /api/sessions/discard-restore {"id":"gamma"}']);
    expect(layoutStore.getActive(PANE)).toBe('gamma');
  });

  it('그룹으로 이동…: 이 클릭이 끝난 다음 차례에 그룹 고르기 창이 뜬다', async () => {
    groupScreen.openMenu('alpha');
    choose('그룹으로 이동…');
    expect(document.querySelector('.picker[aria-label="그룹으로 이동"]')).toBeNull();
    await settle();
    expect(groupUi.menu).toEqual({ kind: 'place', sid: 'alpha', x: 10, y: 10 });
    expect(document.querySelector('.picker[aria-label="그룹으로 이동"]')).not.toBeNull();
    expect(writes()).toEqual([]);
  });

  it('그룹에서 빼기: 그 탭만 미배치로 옮긴다', async () => {
    groupScreen.openMenu('alpha');
    choose('그룹에서 빼기');
    await settle();
    expect(writes()).toEqual([`POST /api/sessions/group-moves ${JSON.stringify({ moves: [{ id: 'alpha', groupId: null, slot: null }] })}`]);
    expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.groupId).toBeNull();
  });

  it('그룹에서 빼기가 실패하면 작업 실패로 알린다', async () => {
    fails('POST /api/sessions/group-moves');
    groupScreen.openMenu('alpha');
    choose('그룹에서 빼기');
    await settle();
    expect(toastStore.message).toBe('작업 실패: boom');
  });

  describe('탭 다시 시작', () => {
    it('묻고, 다시 시작하고, 새 탭이 있는 그룹 화면·영역을 보인다', async () => {
      groupScreen.openMenu('alpha');
      choose('탭 다시 시작');
      expect(dialog()!.querySelector('h3')!.textContent).toBe('탭 다시 시작');
      expect(dialog()!.querySelector('p')!.textContent).toContain("'alpha' 탭을 다시 시작할까요?");
      expect(dialogButton('다시 시작')).toBeDefined();
      press('취소');
      await settle();
      expect(writes()).toEqual([]);

      groupsStore.savedScreen = 't:zeta';
      groupScreen.openMenu('alpha');
      choose('탭 다시 시작');
      press('다시 시작');
      await settle();
      expect(writes()).toEqual(['POST /api/sessions/alpha/restart {"cols":100,"rows":28,"yoloMode":false}']);
      expect(groupsStore.screen).toEqual({ kind: 'group', id: 'a' });
      expect(groupsStore.focusedSlot).toBe(0);
    });

    it('실패하면 알리고 목록을 새로 읽는다(탭은 닫힌 채 그 영역에 남는다)', async () => {
      fails('POST /api/sessions/alpha/restart', 500, { error: 'boom' }, () => {
        daemonRows.find((s) => s.id === 'alpha')!.status = 'orphaned';
      });
      groupScreen.openMenu('alpha');
      choose('탭 다시 시작');
      press('다시 시작');
      await settle();
      expect(toastStore.message).toBe('탭 다시 시작 실패: boom');
      expect(refreshes()).toBe(1);
      expect(sessionsStore.sessions.find((s) => s.id === 'alpha')!.status).toBe('orphaned');
      expect(writes()).toEqual(['POST /api/sessions/alpha/restart {"cols":100,"rows":28,"yoloMode":false}']);
    });

    it('업데이트 중이라 거절돼도 알리고 목록을 새로 읽는다', async () => {
      fails('POST /api/sessions/alpha/restart', 409, { error: 'tool-updating', tool: 'claude' });
      groupScreen.openMenu('alpha');
      choose('탭 다시 시작');
      press('다시 시작');
      await settle();
      expect(toastStore.message).toContain('Claude 업데이트가 진행 중이라');
      expect(refreshes()).toBe(1);
    });

    it('묻는 사이 실행 중이 아니게 된 탭은 아무것도 하지 않는다', async () => {
      groupScreen.openMenu('alpha');
      choose('탭 다시 시작');
      sessionsStore.sessions.find((s) => s.id === 'alpha')!.status = 'orphaned';
      press('다시 시작');
      await settle();
      expect(writes()).toEqual([]);
      expect(toastStore.message).toBeNull();
    });
  });
});
