import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ModelPickerModal from './ModelPickerModal.svelte';
import { HttpClient } from '../api/httpClient';
import { recentModels, rememberModel } from '../modelRecent';
import type { ModelList } from '../api/types';
import type { TabModel } from '../../../../shared/tabModel';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const NONE: TabModel = { model: null, effort: null };
const CLAUDE: ModelList = {
  tool: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  models: [{ id: 'fable', label: 'Fable' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }],
};
const CODEX: ModelList = {
  tool: 'codex', efforts: ['low', 'medium', 'high'],
  effortsByModel: { 'gpt-5.5': ['low', 'medium', 'high', 'xhigh'], 'gpt-5-mini': ['low', 'medium'] },
  models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
};

const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const text = (): string => document.querySelector('.modal')?.textContent ?? '';
const names = (): string[] => [...document.querySelectorAll('.list .row .name')].map((e) => e.textContent!.trim());
const row = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.list .row')].find((r) => r.querySelector('.name')?.textContent?.trim() === name);
const chips = (): string[] => [...document.querySelectorAll('.chip')].map((c) => c.textContent!.trim());
const chip = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.chip')].find((c) => c.textContent?.trim() === name);
const button = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((b) => b.textContent?.trim() === label);
const search = (): HTMLInputElement => document.querySelector<HTMLInputElement>('input.search')!;
const click = (b: HTMLButtonElement | undefined): void => { if (!b) throw new Error('no such button'); b.click(); flushSync(); };
function type(value: string): void {
  search().value = value;
  search().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}
const key = (k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  search().dispatchEvent(e);
  flushSync();
  return e;
};

let list: MockInstance<HttpClient['listModels']>;
const onApply = vi.fn();
const onClose = vi.fn();

interface Opts { tool?: string; current?: TabModel; mode?: 'new' | 'change'; running?: boolean }
function open(o: Opts = {}): void {
  mounted = mount(ModelPickerModal, {
    target: document.body,
    props: { tool: o.tool ?? 'claude', current: o.current ?? NONE, mode: o.mode ?? 'new', running: o.running ?? true, onApply, onClose },
  });
  flushSync();
}
/** Open and wait for the model list. */
async function openLoaded(o: Opts = {}): Promise<void> { open(o); await settle(); }

beforeEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  onApply.mockReset();
  onClose.mockReset();
  list = vi.spyOn(HttpClient.prototype, 'listModels').mockImplementation(async (tool: string) => (tool === 'codex' ? CODEX : CLAUDE));
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('ModelPickerModal — the list', () => {
  it('asks for the CLI’s list when it opens; the CLI’s default comes first and is chosen for a new tab', async () => {
    await openLoaded();
    expect(list).toHaveBeenCalledWith('claude', false);
    expect(names()).toEqual(['기본 (CLI 설정을 따름)', 'fable', 'opus', 'sonnet', 'haiku']);
    expect(row('기본 (CLI 설정을 따름)')!.getAttribute('aria-selected')).toBe('true');
    expect(text()).toContain('Opus');
  });

  it('its title names the CLI', async () => {
    await openLoaded({ tool: 'codex' });
    expect(document.querySelector('.modal')!.getAttribute('aria-label')).toBe('모델 선택 — Codex');
    expect(list).toHaveBeenCalledWith('codex', false);
  });

  it('opened on a tab’s value, that value is chosen', async () => {
    await openLoaded({ current: { model: 'sonnet', effort: 'high' }, mode: 'change' });
    expect(row('sonnet')!.getAttribute('aria-selected')).toBe('true');
    expect(row('기본 (CLI 설정을 따름)')!.getAttribute('aria-selected')).toBe('false');
    expect(chip('high')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('a value no list has is still shown, and chosen', async () => {
    await openLoaded({ current: { model: 'my-private-model', effort: null }, mode: 'change' });
    expect(row('my-private-model')!.getAttribute('aria-selected')).toBe('true');
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'my-private-model', effort: null });
  });
});

const press = (): void => click(button('적용'));

describe('ModelPickerModal — 최근', () => {
  it('lists the models picked last above the list, once each', async () => {
    rememberModel('claude', 'haiku');
    rememberModel('claude', 'opus');
    await openLoaded();
    const groups = [...document.querySelectorAll('.group')].map((g) => g.textContent);
    expect(groups).toEqual(['최근', '목록']);
    // opus (newest) first, then haiku; the list below keeps the rest.
    expect(names()).toEqual(['기본 (CLI 설정을 따름)', 'opus', 'haiku', 'fable', 'sonnet']);
  });

  it('can be used while the list is still loading', async () => {
    rememberModel('claude', 'opus');
    list.mockImplementation(() => new Promise<ModelList>(() => undefined));
    open();
    expect(text()).toContain('목록을 불러오는 중');
    expect(names()).toEqual(['기본 (CLI 설정을 따름)', 'opus']);
    click(row('opus'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'opus', effort: null });
  });

  it('applying a model puts it first among the recents; the default is not remembered', async () => {
    rememberModel('claude', 'opus');
    await openLoaded();
    click(row('sonnet'));
    press();
    expect(recentModels('claude')).toEqual(['sonnet', 'opus']);
    onApply.mockClear();
    click(row('기본 (CLI 설정을 따름)'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: null, effort: null });
    expect(recentModels('claude')).toEqual(['sonnet', 'opus']);
  });
});

describe('ModelPickerModal — search and typing a name', () => {
  it('filters by id or label, every word must match', async () => {
    await openLoaded({ tool: 'codex' });
    type('mini');
    expect(names()).toContain('gpt-5-mini');
    expect(names()).not.toContain('gpt-5.5');
    type('gpt 5.5');
    expect(names().filter((n) => n.startsWith('gpt'))).toEqual(['gpt-5.5']);
    type('GPT-5 MINI'); // the label, any case
    expect(names()).toContain('gpt-5-mini');
  });

  it('a name that is in no list is offered as it is, and used with 적용', async () => {
    await openLoaded();
    type('claude-opus-9');
    expect(names()).toContain('‘claude-opus-9’ 그대로 쓰기');
    click(row('‘claude-opus-9’ 그대로 쓰기'));
    // Now it is the chosen one (shown as a row of its own), no longer an offer.
    expect(row('claude-opus-9')!.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.row.custom')).toBeNull();
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'claude-opus-9', effort: null });
    expect(recentModels('claude')).toEqual(['claude-opus-9']);
  });

  it('a name that is in the list is not offered a second time', async () => {
    await openLoaded();
    type('opus');
    expect(names().filter((n) => n.includes('그대로 쓰기'))).toEqual([]);
  });

  it('Enter uses the typed name as it is only when nothing matches it (and remembers it)', async () => {
    await openLoaded();
    type('my-model.v2'); // nothing in the list matches it
    const e = key('Enter');
    expect(e.defaultPrevented).toBe(true);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ model: 'my-model.v2', effort: null });
    expect(recentModels('claude')).toEqual(['my-model.v2']);
  });

  it('Enter on a name that is in the list picks it', async () => {
    await openLoaded();
    type('sonnet');
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'sonnet', effort: null });
  });

  it('Enter picks the first name the search shows, even when the typed text is only part of it', async () => {
    await openLoaded();
    type('son');
    expect(names()).toContain('sonnet');
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'sonnet', effort: null });
    expect(recentModels('claude')).toEqual(['sonnet']);
  });

  it('Enter picks from 최근 before the list (the order the window shows)', async () => {
    rememberModel('claude', 'opus');
    await openLoaded();
    type('o'); // opus (최근) is shown above sonnet (the list)
    expect(names().filter((n) => !n.includes('그대로 쓰기'))).toEqual(['기본 (CLI 설정을 따름)', 'opus', 'sonnet']);
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'opus', effort: null });
  });

  it('Enter takes the name typed in full when the list has it, even after an earlier partial match', async () => {
    list.mockImplementation(async () => ({ tool: 'codex', efforts: [], models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }, { id: 'gpt-5', label: 'GPT-5' }] }));
    await openLoaded({ tool: 'codex' });
    type('gpt-5');
    expect(names().slice(1, 3)).toEqual(['gpt-5.5', 'gpt-5']);
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'gpt-5', effort: null });
  });

  it('Enter with several words picks the first match', async () => {
    await openLoaded({ tool: 'codex' });
    type('gpt mini');
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'gpt-5-mini', effort: null });
  });

  it('the offer to use the typed text as it is stays, and a click on it uses ‘son’', async () => {
    await openLoaded();
    type('son');
    expect(names()).toContain('‘son’ 그대로 쓰기');
    click(row('‘son’ 그대로 쓰기'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'son', effort: null });
  });

  it('Enter in an empty search applies what is chosen now, effort included', async () => {
    await openLoaded();
    click(row('opus'));
    click(chip('high'));
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'opus', effort: 'high' });
  });

  it('a name the app would refuse is told so, not used', async () => {
    await openLoaded();
    type('--dangerously-skip');
    expect(text()).toContain('모델 이름으로 쓸 수 없습니다');
    expect(names().some((n) => n.includes('그대로 쓰기'))).toBe(false);
    key('Enter');
    expect(onApply).not.toHaveBeenCalled();
    type('a&b');
    expect(text()).toContain('‘a&b’은(는) 모델 이름으로 쓸 수 없습니다');
    key('Enter');
    expect(onApply).not.toHaveBeenCalled();
  });

  it('Enter while an IME composes (한글 입력) does nothing', async () => {
    await openLoaded();
    type('opus');
    key('Enter', { isComposing: true });
    expect(onApply).not.toHaveBeenCalled();
  });
});

describe('ModelPickerModal — effort', () => {
  it('claude: 기본 and the levels the list gives; the one chosen is applied with the model', async () => {
    await openLoaded();
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(chip('기본')!.getAttribute('aria-pressed')).toBe('true');
    click(row('opus'));
    click(chip('xhigh'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'opus', effort: 'xhigh' });
  });

  it('claude: the fixed levels are there while the list loads and when it failed', async () => {
    list.mockImplementation(() => new Promise<ModelList>(() => undefined));
    open();
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('codex: only the levels of the chosen model; the common ones with no model chosen', async () => {
    await openLoaded({ tool: 'codex' });
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high']);
    click(row('gpt-5.5'));
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high', 'xhigh']);
    click(row('gpt-5-mini'));
    expect(chips()).toEqual(['기본', 'low', 'medium']);
  });

  it('codex: a level the next model does not have falls back to 기본', async () => {
    await openLoaded({ tool: 'codex' });
    click(row('gpt-5.5'));
    click(chip('xhigh'));
    expect(chip('xhigh')!.getAttribute('aria-pressed')).toBe('true');
    click(row('gpt-5-mini'));
    expect(chip('기본')!.getAttribute('aria-pressed')).toBe('true');
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'gpt-5-mini', effort: null });
  });

  it('codex: a typed model the list has no levels for gets the common ones', async () => {
    await openLoaded({ tool: 'codex' });
    type('newest-model');
    click(row('‘newest-model’ 그대로 쓰기'));
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high']);
    click(chip('high'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'newest-model', effort: 'high' });
  });

  it('opencode: no effort row, and no effort is applied even if the tab had one', async () => {
    list.mockImplementation(async () => ({ tool: 'opencode', efforts: [], models: [{ id: 'anthropic/claude-opus', label: 'anthropic/claude-opus' }] }));
    await openLoaded({ tool: 'opencode', current: { model: null, effort: 'high' }, mode: 'change' });
    expect(document.querySelector('.effort')).toBeNull();
    click(row('anthropic/claude-opus'));
    press();
    expect(onApply).toHaveBeenCalledWith({ model: 'anthropic/claude-opus', effort: null });
  });

  it('opencode: no effort row even when the answer lists levels', async () => {
    list.mockImplementation(async () => ({ tool: 'opencode', efforts: ['low', 'high'], models: [] }));
    await openLoaded({ tool: 'opencode' });
    expect(document.querySelector('.effort')).toBeNull();
  });

  it('no levels to offer, no row (the answer’s efforts is empty)', async () => {
    list.mockImplementation(async () => ({ tool: 'codex', efforts: [], models: [{ id: 'm1', label: 'm1' }] }));
    await openLoaded({ tool: 'codex' });
    expect(document.querySelector('.effort')).toBeNull();
  });
});

describe('ModelPickerModal — notes', () => {
  it('agy: its model names carry a level', async () => {
    list.mockImplementation(async () => ({ tool: 'agy', efforts: ['none', 'low', 'high'], models: [{ id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)' }] }));
    await openLoaded({ tool: 'agy' });
    expect(text()).toContain('agy는 모델 이름에 강도가 들어 있습니다');
    expect(chips()).toEqual(['기본', 'none', 'low', 'high']);
  });

  it('only agy has that note', async () => {
    await openLoaded();
    expect(text()).not.toContain('모델 이름에 강도가 들어 있습니다');
  });

  it('a running tab: applying restarts it on its conversation', async () => {
    await openLoaded({ mode: 'change' });
    expect(text()).toContain('적용하면 대화를 이어서 탭을 다시 시작합니다');
  });

  it('opencode: applying starts a new conversation', async () => {
    list.mockImplementation(async () => ({ tool: 'opencode', efforts: [], models: [] }));
    await openLoaded({ tool: 'opencode', mode: 'change' });
    expect(text()).toContain('적용하면 새 대화로 시작합니다');
    expect(text()).not.toContain('대화를 이어서');
  });

  it('a tab with no process only has the choice saved', async () => {
    await openLoaded({ mode: 'change', running: false });
    expect(text()).toContain('값만 저장하고 다음에 열 때 적용합니다');
    expect(text()).not.toContain('다시 시작합니다');
  });

  it('a new tab has no such note', async () => {
    await openLoaded({ mode: 'new' });
    expect(text()).not.toContain('다시 시작합니다');
    expect(text()).not.toContain('새 대화로 시작합니다');
  });
});

describe('ModelPickerModal — when the list is not there', () => {
  it('an error from the daemon is one line, with 새로 고침, which reads the list again', async () => {
    list.mockImplementationOnce(async () => ({ tool: 'agy', efforts: [], models: [], error: 'agy가 설치되지 않음' }));
    await openLoaded({ tool: 'agy' });
    expect(document.querySelector('.error-line')!.textContent).toContain('agy가 설치되지 않음');
    expect(names()).toEqual(['기본 (CLI 설정을 따름)']);

    list.mockImplementationOnce(async () => ({ tool: 'agy', efforts: ['low'], models: [{ id: 'gemini-pro', label: 'Gemini Pro' }] }));
    click(button('새로 고침'));
    await settle();
    expect(list).toHaveBeenLastCalledWith('agy', true);
    expect(document.querySelector('.error-line')).toBeNull();
    expect(names()).toContain('gemini-pro');
  });

  it('typing a name and the recents still work with the error', async () => {
    rememberModel('agy', 'gemini-old');
    list.mockImplementation(async () => ({ tool: 'agy', efforts: [], models: [], error: '시간 초과' }));
    await openLoaded({ tool: 'agy' });
    expect(text()).toContain('시간 초과');
    expect(names()).toContain('gemini-old');
    type('gemini-new');
    key('Enter');
    expect(onApply).toHaveBeenCalledWith({ model: 'gemini-new', effort: null });
  });

  it('a request that failed is told the same way, with 새로 고침', async () => {
    list.mockRejectedValueOnce(new Error('HTTP 404'));
    await openLoaded();
    expect(document.querySelector('.error-line')!.textContent).toContain('모델 목록을 불러오지 못했습니다: HTTP 404');
    expect(button('새로 고침')).toBeDefined();
    // The fixed levels are there all the same (claude).
    expect(chips()).toEqual(['기본', 'low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('ModelPickerModal — closing', () => {
  it('Esc closes it and does not go further (the terminal, the 새 탭 menu)', async () => {
    await openLoaded();
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    const e = key('Escape');
    document.removeEventListener('keydown', outer);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('other keys stay inside the window too', async () => {
    await openLoaded();
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    key('a');
    window.removeEventListener('keydown', outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it('취소 and a click on the backdrop close it; a click inside does not', async () => {
    await openLoaded();
    click(row('opus'));
    expect(onClose).not.toHaveBeenCalled();
    const overlay = document.querySelector<HTMLElement>('.overlay')!;
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    click(button('취소'));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onApply).not.toHaveBeenCalled();
  });

  it('a press that began inside the window and ended on the backdrop is not a click on it', async () => {
    await openLoaded();
    const overlay = document.querySelector<HTMLElement>('.overlay')!;
    search().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a click in it does not reach the page (the 새 탭 menu closes on a click anywhere else)', async () => {
    await openLoaded();
    const outer = vi.fn();
    window.addEventListener('click', outer);
    click(row('opus'));
    document.querySelector<HTMLElement>('.overlay')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.removeEventListener('click', outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it('the search field has the focus when it opens', async () => {
    await openLoaded();
    expect(document.activeElement).toBe(search());
  });
});
