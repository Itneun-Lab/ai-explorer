import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Pair from './Pair.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let onPaired: ReturnType<typeof vi.fn>;
let bodies: unknown[];

function respond(status: number, body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(body), { status });
  }));
}

const codeInput = (): HTMLInputElement => document.querySelector('input[name="code"]')!;
const nameInput = (): HTMLInputElement => document.querySelector('input[name="device"]')!;
const connect = (): HTMLButtonElement => document.querySelector('button[type="submit"]')!;

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = '';
  bodies = [];
  onPaired = vi.fn();
  mounted = mount(Pair, { target: document.body, props: { onPaired } });
  flushSync();
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.unstubAllGlobals();
});

describe('Pair', () => {
  it('suggests a device name and waits for six digits', () => {
    expect(nameInput().value).toBe('PC 브라우저'); // jsdom's user agent
    expect(connect().disabled).toBe(true);
    type(codeInput(), '12a3');
    expect(codeInput().value).toBe('123');
    expect(connect().disabled).toBe(true);
    type(codeInput(), '1234567');
    expect(codeInput().value).toBe('123456');
    expect(connect().disabled).toBe(false);
  });

  it('shows the server reason on 400 and stays on the screen', async () => {
    respond(400, { ok: false, reason: '코드가 만료되었습니다. PC에서 새 코드를 만드세요' });
    type(codeInput(), '123456');
    connect().click();
    await vi.waitFor(() => {
      flushSync();
      expect(document.querySelector('[role="alert"]')?.textContent).toBe('코드가 만료되었습니다. PC에서 새 코드를 만드세요');
    });
    expect(onPaired).not.toHaveBeenCalled();
    expect(connect().disabled).toBe(false);
  });

  it('pairs with the code and the chosen name', async () => {
    respond(200, { ok: true, name: '내 휴대폰' });
    type(codeInput(), '654321');
    type(nameInput(), '  내 휴대폰 ');
    connect().click();
    await vi.waitFor(() => expect(onPaired).toHaveBeenCalledWith('내 휴대폰'));
    expect(bodies).toEqual([{ code: '654321', name: '내 휴대폰' }]);
  });

  it('prefills the code from the link prop, leaves the address bar alone and does not submit', () => {
    unmount(mounted!);
    document.body.innerHTML = '';
    history.replaceState(null, '', '#/');
    mounted = mount(Pair, { target: document.body, props: { onPaired, link: { code: '246810' } } });
    flushSync();
    expect(codeInput().value).toBe('246810');
    expect(location.hash).toBe('#/');
    expect(connect().disabled).toBe(false);
    expect(bodies).toEqual([]);
    expect(onPaired).not.toHaveBeenCalled();
  });

  it('leaves the code empty without a pairing link', () => {
    expect(codeInput().value).toBe('');
  });

  it('needs a device name', () => {
    type(codeInput(), '123456');
    type(nameInput(), '   ');
    expect(connect().disabled).toBe(true);
  });
});
