import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import TabInfoModal from './TabInfoModal.svelte';
import { HttpClient, HttpError } from '../api/httpClient';
import { tabInfoStore } from '../stores/tabInfoStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { toastStore } from '../stores/toastStore.svelte';
import type { SessionRow, TabInfo } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const U = '11111111-2222-4333-8444-555555555555';
const info: TabInfo = {
  id: 's-7', tabLabel: '로그인 작업', tool: 'claude', command: 'claude', profile: null, cwd: 'D:\\work\\proj',
  state: 'running', createdAt: new Date(2026, 11, 15, 9, 5, 7).getTime(), lastSeenAt: new Date(2026, 11, 15, 16, 30, 0).getTime(),
  logDir: 'D:\\data\\sessions\\s-7', conversation: { id: U, title: '로그인 고치기' },
};

const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const text = (): string => document.body.textContent ?? '';
const copyButton = (label: string): HTMLButtonElement | null =>
  document.querySelector(`button[aria-label="${label} 복사"]`);

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  writeText = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  tabInfoStore.close();
  toastStore.dismiss();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(sid = 's-7'): void {
  tabInfoStore.open(sid);
  mounted = mount(TabInfoModal, { target: document.body });
  flushSync();
}

describe('TabInfoModal', () => {
  it('shows what the daemon reports for the tab', async () => {
    const get = vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    expect(text()).toContain('불러오는 중');
    await settle();
    expect(get).toHaveBeenCalledWith('s-7');
    for (const want of ['로그인 작업', 'Claude', U, '로그인 고치기', 'D:\\work\\proj', '실행 중', '2026-12-15 09:05:07', '2026-12-15 16:30:00', 's-7', 'D:\\data\\sessions\\s-7']) {
      expect(text(), want).toContain(want);
    }
  });

  it('copy buttons put the id and the paths on the clipboard', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    copyButton('CLI 대화 id')!.click();
    await settle();
    expect(writeText).toHaveBeenLastCalledWith(U);
    expect(toastStore.message).toContain('CLI 대화 id');
    copyButton('작업 폴더')!.click();
    copyButton('세션 로그 폴더')!.click();
    copyButton('앱 세션 id')!.click();
    await settle();
    expect(writeText.mock.calls.map((c) => c[0])).toEqual([U, 'D:\\work\\proj', 'D:\\data\\sessions\\s-7', 's-7']);
  });

  it('열기 shows the work folder and the log folder; only those two rows have it', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    const folder = vi.spyOn(HttpClient.prototype, 'openFolder').mockResolvedValue();
    const logs = vi.spyOn(HttpClient.prototype, 'openLogFolder').mockRejectedValue(new HttpError(409, '/x', '', '{"error":"path does not exist"}'));
    open();
    await settle();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button.open')];
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['작업 폴더 열기', '세션 로그 폴더 열기']);
    buttons[0]!.click();
    await settle();
    expect(folder).toHaveBeenCalledWith('s-7');
    expect(toastStore.message).toBeNull();
    buttons[1]!.click();
    await settle();
    expect(logs).toHaveBeenCalledWith('s-7');
    expect(toastStore.message).toContain('폴더가 없습니다');
  });

  it('a value the tab does not have reads 없음 and has no copy button', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue({ ...info, tool: 'agy', conversation: { id: null, title: null } });
    open();
    await settle();
    expect(text()).toContain('Antigravity는 대화 제목을 제공하지 않습니다');
    expect(copyButton('CLI 대화 id')).toBeNull();
    expect(copyButton('CLI 대화 제목')).toBeNull();
    expect(copyButton('작업 폴더')).not.toBeNull();
  });

  it('a tab that is gone says so', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockRejectedValue(new HttpError(404, '/api/sessions/s-7/info', '', '{"error":"not found"}'));
    open();
    await settle();
    expect(text()).toContain('이 탭을 찾을 수 없습니다');
    expect(document.querySelector('button.copy')).toBeNull();
  });

  it('Esc closes it with the focus inside the window', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(tabInfoStore.sid).toBeNull();
  });

  it('Esc closes it with the focus outside the window, and the terminal behind never sees that key', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    // Stands for xterm's input: it has the focus and its own keydown handler.
    const terminal = document.createElement('textarea');
    const terminalSaw = vi.fn();
    terminal.addEventListener('keydown', terminalSaw);
    document.body.appendChild(terminal);
    open();
    await settle();
    terminal.focus();
    expect(document.activeElement).toBe(terminal);
    terminal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(tabInfoStore.sid).toBeNull();
    expect(terminalSaw).not.toHaveBeenCalled();
  });

  it('Esc on the page itself closes it too; other keys are left alone', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    const other = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    document.body.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
    expect(tabInfoStore.sid).toBe('s-7');
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(tabInfoStore.sid).toBeNull();
  });

  it('the 닫기 button and a click on the backdrop close it; a click inside does not', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    const overlay = document.querySelector('.overlay') as HTMLElement;
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    dialog.click();
    expect(tabInfoStore.sid).toBe('s-7');
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(tabInfoStore.sid).toBeNull();

    tabInfoStore.open('s-7');
    const close = [...document.querySelectorAll('.actions button')].find((b) => b.textContent === '닫기') as HTMLButtonElement;
    close.click();
    expect(tabInfoStore.sid).toBeNull();
  });

  it('selecting text and letting go outside the window does not close it', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    const overlay = document.querySelector('.overlay') as HTMLElement;
    const text = document.querySelector('.value .text') as HTMLElement;
    // Pressed on a value, released on the backdrop: the click lands on their common parent, the backdrop.
    text.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(tabInfoStore.sid).toBe('s-7');
    // The next, real click on the backdrop still closes it.
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(tabInfoStore.sid).toBeNull();
  });

  it('a tab with no name is titled by the tool’s name in the app, not its stored id', async () => {
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue({ ...info, tabLabel: null, tool: 'agy', conversation: { id: null, title: null } });
    open();
    await settle();
    expect(document.querySelector('h3')!.textContent).toBe('탭 정보 — Antigravity');
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('탭 정보 — Antigravity');
  });
});

describe('TabInfoModal — 모델·effort', () => {
  const valueOf = (label: string): string | undefined => {
    const labels = [...document.querySelectorAll('.rows .label')];
    const at = labels.findIndex((l) => l.textContent === label);
    return at < 0 ? undefined : document.querySelectorAll('.rows .value .text')[at]?.textContent ?? undefined;
  };

  it('shows the model and effort of the tab’s row', async () => {
    sessionsStore.sessions = [{ id: 's-7', tool: 'claude', model: 'opus', effort: 'high' } as unknown as SessionRow];
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    expect(valueOf('모델')).toBe('opus');
    expect(valueOf('effort')).toBe('high');
    sessionsStore.sessions = [];
  });

  it('a tab with none says CLI 기본값', async () => {
    sessionsStore.sessions = [{ id: 's-7', tool: 'claude', model: null, effort: null } as unknown as SessionRow];
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    expect(valueOf('모델')).toBe('CLI 기본값');
    expect(valueOf('effort')).toBe('CLI 기본값');
    sessionsStore.sessions = [];
  });

  it('a row from before the columns existed (no model, no effort) reads CLI 기본값 too', async () => {
    sessionsStore.sessions = [{ id: 's-7', tool: 'claude' } as unknown as SessionRow];
    vi.spyOn(HttpClient.prototype, 'getTabInfo').mockResolvedValue(info);
    open();
    await settle();
    expect(valueOf('모델')).toBe('CLI 기본값');
    sessionsStore.sessions = [];
  });
});
