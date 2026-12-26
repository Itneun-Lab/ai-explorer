// Where the keyboard goes once a menu item was clicked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ContextMenu from './ContextMenu.svelte';

let menu: ReturnType<typeof mount> | null = null;
const back = vi.fn();
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

function open(onSelect: () => void): HTMLButtonElement {
  menu = mount(ContextMenu, {
    target: document.body,
    props: {
      x: 1, y: 1, items: [{ label: '위로 이동', action: 'up' }], onSelect, onKeyboardBack: back,
      onClose: () => { if (menu) void unmount(menu); menu = null; },
    },
  });
  flushSync();
  return document.querySelector<HTMLButtonElement>('.menu button')!;
}
const click = (b: HTMLButtonElement, detail = 1): void => { b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })); };
const add = (html: string): HTMLElement => { document.body.insertAdjacentHTML('beforeend', html); return document.body.lastElementChild as HTMLElement; };

beforeEach(() => { document.body.innerHTML = ''; back.mockClear(); });
afterEach(() => { if (menu) void unmount(menu); menu = null; });

describe('ContextMenu: the keyboard after an item was clicked', () => {
  it('goes back to the terminal, once', async () => {
    const onSelect = vi.fn();
    click(open(onSelect));
    await settled();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('stays with what the item opened: a dialog, a menu of its own timeout, a name field', async () => {
    click(open(() => { add('<div role="dialog"></div>'); }));
    await settled();
    document.body.innerHTML = '';
    click(open(() => { setTimeout(() => add('<div role="menu"></div>'), 0); }));
    await settled();
    document.body.innerHTML = '';
    click(open(() => { add('<input>').focus(); }));
    await settled();
    expect(back).not.toHaveBeenCalled();
  });

  it('is left alone when picked with Enter: held, it would repeat into the CLI', async () => {
    click(open(() => {}), 0);
    await settled();
    expect(back).not.toHaveBeenCalled();
  });
});
