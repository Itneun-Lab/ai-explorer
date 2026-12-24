import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ExistingTabChoiceModal from './ExistingTabChoiceModal.svelte';
import { HttpClient } from '../api/httpClient';
import type { ClaudeNewConversation } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let ask: MockInstance<HttpClient['getClaudeNewConversation']>;
const onGoTo = vi.fn();
const onNew = vi.fn();
const onCancel = vi.fn();

const OK: ClaudeNewConversation = { available: true, reason: null };
const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const button = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((b) => b.textContent?.trim() === label);
const click = (b: HTMLButtonElement | undefined): void => { if (!b) throw new Error('no such button'); b.click(); flushSync(); };
const text = (): string => document.querySelector('.modal')?.textContent ?? '';
const key = (k: string, init: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  flushSync();
  return e;
};

async function open(answer: ClaudeNewConversation | Error = OK, name = 'proj-a'): Promise<void> {
  if (answer instanceof Error) ask.mockRejectedValue(answer); else ask.mockResolvedValue(answer);
  mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name, onGoTo, onNew, onCancel } });
  flushSync();
  await settle();
}

beforeEach(() => {
  document.body.innerHTML = '';
  for (const f of [onGoTo, onNew, onCancel]) f.mockReset();
  ask = vi.spyOn(HttpClient.prototype, 'getClaudeNewConversation');
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.restoreAllMocks();
});

describe('ExistingTabChoiceModal — what it says', () => {
  it('names the open tab and offers both ways', async () => {
    await open(OK, 'proj-a');
    expect(document.querySelector('h3')!.textContent).toBe("'proj-a'이(가) 이미 열려 있습니다.");
    expect(button('기존 탭으로 이동')).toBeDefined();
    expect(button('새 대화로 하나 더 열기')).toBeDefined();
    expect(document.querySelector('.reason')).toBeNull();
  });

  it('asks the daemon when it opens', async () => {
    await open();
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('ExistingTabChoiceModal — 새 대화로 하나 더 열기 only when the daemon can name the conversation', () => {
  it('available: the button works', async () => {
    await open(OK);
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(false);
    click(button('새 대화로 하나 더 열기'));
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onGoTo).not.toHaveBeenCalled();
  });

  it('claude too old or its version not known: disabled, with one line saying why', async () => {
    await open({ available: false, reason: 'version' });
    const b = button('새 대화로 하나 더 열기')!;
    expect(b.disabled).toBe(true);
    expect(document.querySelectorAll('.reason')).toHaveLength(1);
    expect(text()).toContain('Claude 버전을 아직 확인하지 못했거나 너무 낮아 새 대화로 열 수 없습니다.');
    click(b);
    expect(onNew).not.toHaveBeenCalled();
  });

  it('the user’s CLI 설정 choose the conversation: disabled, and it says so', async () => {
    await open({ available: false, reason: 'own-flags' });
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(true);
    expect(document.querySelector('.reason')!.textContent).toContain('CLI 설정에서 Claude가 대화를 직접 고르도록');
  });

  it('the request failed: disabled, not available by default', async () => {
    await open(new Error('HTTP 404'));
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(true);
    expect(document.querySelector('.reason')!.textContent).toContain('Claude 상태를 확인하지 못해');
  });

  it('until the answer comes the button is disabled and no reason is shown yet', async () => {
    ask.mockImplementation(() => new Promise<ClaudeNewConversation>(() => undefined));
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    flushSync();
    await settle();
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(true);
    expect(document.querySelector('.reason')).toBeNull();
    // 기존 탭으로 이동 works meanwhile.
    click(button('기존 탭으로 이동'));
    expect(onGoTo).toHaveBeenCalledTimes(1);
  });

  it('an answer that comes after it closed changes nothing (no error)', async () => {
    let resolve: (v: ClaudeNewConversation) => void = () => {};
    ask.mockImplementation(() => new Promise<ClaudeNewConversation>((r) => { resolve = r; }));
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    flushSync();
    unmount(mounted); mounted = null;
    resolve(OK);
    await settle();
    expect(document.querySelector('.modal')).toBeNull();
  });
});

describe('ExistingTabChoiceModal — the daemon does not know the version yet', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('asks again while it says version, and enables the button when it becomes available', async () => {
    vi.useFakeTimers();
    ask.mockResolvedValueOnce({ available: false, reason: 'version' }).mockResolvedValue(OK);
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    await vi.advanceTimersByTimeAsync(0); flushSync();
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1500); flushSync();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('gives up after 3 more asks', async () => {
    vi.useFakeTimers();
    ask.mockResolvedValue({ available: false, reason: 'version' });
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    await vi.advanceTimersByTimeAsync(20000); flushSync();
    expect(ask).toHaveBeenCalledTimes(4);
    expect(button('새 대화로 하나 더 열기')!.disabled).toBe(true);
  });

  it('does not ask again for another reason, or for an error', async () => {
    vi.useFakeTimers();
    ask.mockResolvedValue({ available: false, reason: 'own-flags' });
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    await vi.advanceTimersByTimeAsync(10000);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('stops asking when the window closes', async () => {
    vi.useFakeTimers();
    ask.mockResolvedValue({ available: false, reason: 'version' });
    mounted = mount(ExistingTabChoiceModal, { target: document.body, props: { name: 'p', onGoTo, onNew, onCancel } });
    await vi.advanceTimersByTimeAsync(0);
    expect(ask).toHaveBeenCalledTimes(1);
    unmount(mounted); mounted = null;
    await vi.advanceTimersByTimeAsync(20000);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('ExistingTabChoiceModal — keyboard and closing', () => {
  it('기존 탭으로 이동 has the focus, so Enter is the default', async () => {
    await open();
    expect(document.activeElement).toBe(button('기존 탭으로 이동'));
  });

  it('Enter with the focus on 새 대화로 하나 더 열기 is left to that button (not the default)', async () => {
    await open();
    button('새 대화로 하나 더 열기')!.focus();
    const e = key('Enter');
    expect(e.defaultPrevented).toBe(false);
    expect(onGoTo).not.toHaveBeenCalled();
  });

  it('Enter with the focus lost from the window still chooses 기존 탭으로 이동', async () => {
    await open();
    (document.activeElement as HTMLElement).blur();
    const e = key('Enter', {}, document.body);
    expect(e.defaultPrevented).toBe(true);
    expect(onGoTo).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it('Enter while an IME composes does nothing', async () => {
    await open();
    (document.activeElement as HTMLElement).blur();
    key('Enter', { isComposing: true }, document.body);
    expect(onGoTo).not.toHaveBeenCalled();
  });

  it('Esc cancels and reaches nothing behind', async () => {
    await open();
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    const e = key('Escape');
    document.removeEventListener('keydown', outer);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(onGoTo).not.toHaveBeenCalled();
    expect(onNew).not.toHaveBeenCalled();
  });

  it('other keys in the window do not reach the page (the terminal behind)', async () => {
    await open();
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    key('a');
    window.removeEventListener('keydown', outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it('Tab stays between the two buttons, and skips a disabled one', async () => {
    await open();
    const go = button('기존 탭으로 이동')!;
    const more = button('새 대화로 하나 더 열기')!;
    go.focus();
    expect(key('Tab').defaultPrevented).toBe(false); // the browser moves on to 새 대화…
    more.focus();
    expect(key('Tab').defaultPrevented).toBe(true); // …and from the last one it wraps
    expect(document.activeElement).toBe(go);
    expect(key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(more);

    unmount(mounted!); mounted = null; document.body.innerHTML = '';
    await open({ available: false, reason: 'version' });
    const only = button('기존 탭으로 이동')!;
    only.focus();
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(only);
  });

  it('a click on the backdrop cancels; a click inside, or a press that began inside, does not', async () => {
    await open();
    const overlay = document.querySelector<HTMLElement>('.overlay')!;
    document.querySelector<HTMLElement>('.modal')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onCancel).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>('.modal')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onCancel).not.toHaveBeenCalled();
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a click in it does not reach the page (the 새 탭 menu closes on a click anywhere else)', async () => {
    await open();
    const outer = vi.fn();
    window.addEventListener('click', outer);
    document.querySelector<HTMLElement>('.overlay')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.removeEventListener('click', outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it('is a dialog named by its message', async () => {
    await open();
    const dlg = document.querySelector('[role="dialog"]')!;
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dlg.getAttribute('aria-labelledby')!)!.textContent).toContain('이미 열려 있습니다');
  });
});
