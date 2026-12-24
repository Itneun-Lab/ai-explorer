/**
 * The 새 탭 menu's 모델 line and what it hands the screens: the choice for the
 * tab being opened (this opening only, cleared when the CLI tab changes), and
 * that the window it opens does not close the menu behind it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import NewTabMenu from './NewTabMenu.svelte';
import { HttpClient } from '../api/httpClient';
import { historyStore } from '../stores/historyStore.svelte';
import { recentModels } from '../modelRecent';
import type { HistoryEntry, ModelList, Tool } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const CLAUDE: ModelList = {
  tool: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
};
const entry = (tool: Tool, name: string): HistoryEntry => ({ tool, name, path: `D:\\work\\${name}`, usedAt: 5 });

const onCreateNew = vi.fn();
const onPickRecent = vi.fn();
const onOpenExisting = vi.fn();
const onClose = vi.fn();

const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const modelBtn = (): HTMLButtonElement | null => document.querySelector('.model-btn');
const picker = (): HTMLElement | null => document.querySelector('[role="dialog"][aria-label^="모델 선택"]');
const byText = (selector: string, label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>(selector)].find((b) => b.textContent?.trim() === label);
const click = (b: HTMLButtonElement | null | undefined): void => { if (!b) throw new Error('no such button'); b.click(); flushSync(); };
const row = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.modal .row')].find((r) => r.querySelector('.name')?.textContent?.trim() === name);

function show(paneTool: Tool | null): void {
  mounted = mount(NewTabMenu, { target: document.body, props: { paneTool, onCreateNew, onPickRecent, onOpenExisting, onClose } });
  flushSync();
}
/** Open the picker, choose, and apply. */
async function choose(model: string, effort?: string): Promise<void> {
  click(modelBtn());
  await settle();
  click(row(model));
  if (effort) click(byText('.modal .chip', effort));
  click(byText('.modal button', '적용'));
}

beforeEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  for (const f of [onCreateNew, onPickRecent, onOpenExisting, onClose]) f.mockReset();
  historyStore.entries = [entry('claude', 'proj-a'), entry('codex', 'proj-b')];
  vi.spyOn(HttpClient.prototype, 'listModels').mockImplementation(async (tool: string) => (tool === 'claude' ? CLAUDE : { tool, efforts: [], models: [] }));
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  historyStore.entries = [];
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('NewTabMenu — 모델 line', () => {
  it('shows 모델: 기본 ▾ under the CLI, and the choice replaces it', async () => {
    show('claude');
    expect(modelBtn()!.textContent!.replace(/\s+/g, ' ').trim()).toBe('모델: 기본 ▾');
    await choose('opus', 'high');
    expect(picker()).toBeNull();
    expect(modelBtn()!.textContent!.replace(/\s+/g, ' ').trim()).toBe('모델: opus·high ▾');
    expect(onClose).not.toHaveBeenCalled(); // the menu stays
  });

  it('is on the four AI CLIs and on neither shell nor Cursor', () => {
    for (const tool of ['claude', 'codex', 'agy', 'opencode'] as const) {
      show(tool);
      expect(modelBtn(), tool).not.toBeNull();
      unmount(mounted!); mounted = null; document.body.innerHTML = '';
    }
    for (const tool of ['shell', 'cursor'] as const) {
      show(tool);
      expect(modelBtn(), tool).toBeNull();
      unmount(mounted!); mounted = null; document.body.innerHTML = '';
    }
  });

  it('the choice goes to 새 프로젝트…, 기존 폴더 열기… and a recent folder', async () => {
    show('claude');
    await choose('opus', 'high');
    click(byText('.new-btn', '＋ 새 프로젝트…'));
    expect(onCreateNew).toHaveBeenCalledWith('claude', { model: 'opus', effort: 'high' });
    expect(onClose).toHaveBeenCalledTimes(1);

    click(byText('.open-btn', '📁 기존 폴더 열기…') ?? document.querySelector<HTMLButtonElement>('.open-btn'));
    expect(onOpenExisting).toHaveBeenCalledWith('claude', { model: 'opus', effort: 'high' });

    click(document.querySelector<HTMLButtonElement>('.recent'));
    expect(onPickRecent).toHaveBeenCalledWith('claude', expect.objectContaining({ name: 'proj-a' }), { model: 'opus', effort: 'high' });
  });

  it('Enter in the recent-folder search opens the first one with the choice', async () => {
    show('claude');
    await choose('sonnet');
    const input = document.querySelector<HTMLInputElement>('.filter-row input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(onPickRecent).toHaveBeenCalledWith('claude', expect.objectContaining({ name: 'proj-a' }), { model: 'sonnet', effort: null });
  });

  it('nothing chosen: the CLI’s defaults go along', () => {
    show('claude');
    click(byText('.new-btn', '＋ 새 프로젝트…'));
    expect(onCreateNew).toHaveBeenCalledWith('claude', { model: null, effort: null });
  });

  it('switching the CLI tab clears the choice; the same tab again does not', async () => {
    show(null);
    click(byText('.cli-tab', 'Claude'));
    await choose('opus');
    expect(modelBtn()!.textContent).toContain('opus');
    click(byText('.cli-tab', 'Claude'));
    expect(modelBtn()!.textContent).toContain('opus');
    click(byText('.cli-tab', 'Codex'));
    expect(modelBtn()!.textContent!.replace(/\s+/g, ' ').trim()).toBe('모델: 기본 ▾');
    click(byText('.new-btn', '＋ 새 프로젝트…'));
    expect(onCreateNew).toHaveBeenCalledWith('codex', { model: null, effort: null });
  });

  it('applying a model remembers it for the next time', async () => {
    show('claude');
    await choose('opus');
    expect(recentModels('claude')).toEqual(['opus']);
  });
});

describe('NewTabMenu — the window it opens', () => {
  it('clicks and Esc in the window do not close the menu', async () => {
    show('claude');
    click(modelBtn());
    await settle();
    expect(picker()).not.toBeNull();
    // A click on the window, the backdrop, then Esc: only the window goes.
    click(row('opus'));
    document.querySelector<HTMLElement>('.overlay')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.querySelector<HTMLElement>('.overlay')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(picker()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    click(modelBtn());
    await settle();
    document.querySelector<HTMLInputElement>('input.search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(picker()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(modelBtn()).not.toBeNull();
  });

  it('cancelling the window leaves the choice as it was', async () => {
    show('claude');
    await choose('opus');
    click(modelBtn());
    await settle();
    click(row('sonnet'));
    click(byText('.modal button', '취소'));
    expect(modelBtn()!.textContent).toContain('opus');
  });

  it('opened again, the window shows the choice made', async () => {
    show('claude');
    await choose('opus', 'max');
    click(modelBtn());
    await settle();
    expect(row('opus')!.getAttribute('aria-selected')).toBe('true');
    expect(byText('.modal .chip', 'max')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('a click elsewhere or Esc with no window open still closes the menu', () => {
    show('claude');
    window.dispatchEvent(new MouseEvent('click'));
    expect(onClose).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
