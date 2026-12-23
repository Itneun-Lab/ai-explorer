import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Pair from './Pair.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const codeInput = (): HTMLInputElement => document.querySelector('input[name="code"]')!;

function type(value: string): void {
  codeInput().value = value;
  codeInput().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('Pair link prop', () => {
  it('refills when a new link arrives while mounted, even for the same code', () => {
    const props = $state<{ onPaired: () => void; link: { code: string } | null }>({ onPaired: vi.fn(), link: null });
    mounted = mount(Pair, { target: document.body, props });
    flushSync();
    expect(codeInput().value).toBe('');

    props.link = { code: '111111' };
    flushSync();
    expect(codeInput().value).toBe('111111');

    type('222');
    expect(codeInput().value).toBe('222');

    // Unrelated re-render keeps what the user typed.
    flushSync();
    expect(codeInput().value).toBe('222');

    // The same code scanned again is a new link.
    props.link = { code: '111111' };
    flushSync();
    expect(codeInput().value).toBe('111111');
  });

  it('does not clobber typed input when the link is cleared', () => {
    const props = $state<{ onPaired: () => void; link: { code: string } | null }>({ onPaired: vi.fn(), link: { code: '123456' } });
    mounted = mount(Pair, { target: document.body, props });
    flushSync();
    type('99');
    props.link = null;
    flushSync();
    expect(codeInput().value).toBe('99');
  });
});
