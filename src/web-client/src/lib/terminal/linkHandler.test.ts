import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { IBufferRange } from '@xterm/xterm';
import { createLinkHandler } from './linkHandler';
import { linkPromptStore } from '../stores/linkPromptStore.svelte';
import OpenLinkModal from '../components/OpenLinkModal.svelte';

const RANGE: IBufferRange = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
const URL_ = 'http://localhost:5173/';

describe('clicking a terminal link', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mounted: Record<string, any> | null = null;
  const host = vi.fn(async (_u: string) => undefined);
  const open = vi.fn();
  const ask = vi.fn();
  const refocus = vi.fn();
  /** What the terminal behind would see. */
  const behind = vi.fn();

  beforeEach(() => {
    document.body.innerHTML = '';
    for (const f of [host, open, ask, refocus, behind]) f.mockClear();
    vi.stubGlobal('confirm', ask);
    vi.stubGlobal('open', open);
    vi.stubGlobal('aiExplorerHost', { app: { openExternal: host } });
    createLinkHandler(refocus).activate(new MouseEvent('mouseup'), URL_, RANGE);
    mounted = mount(OpenLinkModal, { target: document.body });
    flushSync();
    document.body.addEventListener('keydown', behind);
  });
  afterEach(() => {
    document.body.removeEventListener('keydown', behind);
    if (mounted) { unmount(mounted); mounted = null; }
    linkPromptStore.pending = null;
    vi.unstubAllGlobals();
  });

  const button = (label: string): HTMLButtonElement =>
    [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const key = (type: string, k: string, init: KeyboardEventInit = {}): void => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...init }));
  };

  it('asks in the app with the whole address, and opens nothing yet', () => {
    expect(document.querySelector('.url')!.textContent).toBe(URL_);
    expect(document.activeElement).toBe(button('열기'));
    expect(ask).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
    expect(refocus).not.toHaveBeenCalled();
  });

  it('열기 hands the address to the browser, once, and gives the keyboard back', () => {
    button('열기').click();
    button('열기').click();
    expect(host.mock.calls).toEqual([[URL_]]);
    // xterm's way (an empty window first) is what the app refuses.
    expect(open).not.toHaveBeenCalled();
    expect(refocus).toHaveBeenCalledOnce();
    expect(linkPromptStore.pending).toBeNull();
  });

  it('취소 opens nothing', () => {
    button('취소').click();
    expect(host).not.toHaveBeenCalled();
    expect(refocus).toHaveBeenCalledOnce();
  });

  it('Esc cancels, stays out of the terminal, and gives the keyboard back when released', () => {
    key('keydown', 'Escape');
    expect(linkPromptStore.pending).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    expect(refocus).not.toHaveBeenCalled();
    key('keyup', 'Escape');
    expect(refocus).toHaveBeenCalledOnce();
    expect(host).not.toHaveBeenCalled();
  });

  it('Enter opens also when the focus was lost; a held Enter does not answer', () => {
    (document.activeElement as HTMLElement).blur();
    key('keydown', 'Enter', { repeat: true });
    expect(host).not.toHaveBeenCalled();
    key('keydown', 'Enter');
    expect(host.mock.calls).toEqual([[URL_]]);
    expect(behind).not.toHaveBeenCalled();
  });

  it('a click outside cancels', () => {
    document.querySelector<HTMLElement>('.overlay')!.click();
    expect(linkPromptStore.pending).toBeNull();
    expect(host).not.toHaveBeenCalled();
  });
});
