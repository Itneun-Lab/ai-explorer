// A terminal that stopped drawing: rebuilt once, then the user is told.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const h = vi.hoisted(() => ({ all: [] as { onStalled: (() => void) | null; disposed: boolean; focused: number; done: () => void }[] }));
vi.mock('../terminal/TerminalInstance', () => ({
  TerminalInstance: class {
    onStalled: (() => void) | null = null;
    disposed = false;
    focused = 0;
    done: () => void;
    constructor(_el: unknown, _ws: unknown, _sid: unknown, _sb: unknown, _cb: unknown, _ap: unknown, done: () => void) { this.done = done; h.all.push(this); }
    dispose(): void { this.disposed = true; }
    focus(): void { this.focused++; }
  },
}));
vi.mock('../stores/wsStore.svelte', () => ({ wsStore: { client: () => ({}) } }));

import TerminalView from './TerminalView.svelte';

let view: ReturnType<typeof mount>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.all.length = 0;
  view = mount(TerminalView, { target: document.body, props: { sid: 'sess-1' } });
  flushSync();
});
afterEach(() => { void unmount(view); document.body.innerHTML = ''; vi.useRealTimers(); vi.restoreAllMocks(); });

const bar = (): Element | null => document.querySelector('.broken-bar');
const stall = (): void => { h.all.at(-1)!.onStalled!(); flushSync(); };

describe('TerminalView: the terminal stopped drawing', () => {
  it('is rebuilt once; a second time soon after it says so, and the button tries again', () => {
    stall();
    expect(h.all.map((i) => i.disposed)).toEqual([true, false]);
    expect(bar()).toBeNull();
    stall();
    expect(h.all).toHaveLength(2);
    expect(bar()?.textContent).toContain('화면을 더 그리지 못하고');
    (bar()!.querySelector('button') as HTMLButtonElement).click();
    flushSync();
    expect(h.all).toHaveLength(3);
    expect(bar()).toBeNull();
  });

  it('a stall long after the last is rebuilt again', () => {
    stall();
    vi.advanceTimersByTime(11 * 60_000);
    stall();
    expect(h.all).toHaveLength(3);
    expect(bar()).toBeNull();
  });

  it('keeps the focus where it was', () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    stall();
    expect(document.activeElement).toBe(other);
    expect(h.all.map((i) => i.focused)).toEqual([0, 0]);
  });

  it('typed into: the new one takes the keyboard', () => {
    const box = document.createElement('textarea');
    document.querySelector('.terminal-container')!.appendChild(box);
    box.focus();
    stall();
    expect(h.all.map((i) => i.focused)).toEqual([0, 1]);
  });
});
