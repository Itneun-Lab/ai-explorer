import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  getMe: vi.fn(),
  poke: vi.fn(),
}));

vi.mock('./api', () => ({
  getMe: h.getMe,
  getTabs: vi.fn(async () => ({ ok: true, data: [] })),
  onUnauthorized: vi.fn(() => () => {}),
  wsUrl: vi.fn(() => 'ws://test/api/events'),
  pair: vi.fn(),
  logout: vi.fn(),
}));
vi.mock('./tabsFeed', () => ({
  TabsFeed: class {
    start(): void {}
    stop(): void {}
    poke(): void { h.poke(); }
  },
}));

import App from './App.svelte';
import { resetInstall, watchInstall } from './install';

// main.ts does this once per page.
watchInstall(window);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const codeInput = (): HTMLInputElement | null => document.querySelector('input[name="code"]');
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
};

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  resetInstall();
  history.replaceState(null, '', '#/');
});
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('App pairing link', () => {
  it('takes the code out of the address bar while still loading', () => {
    h.getMe.mockReturnValue(new Promise(() => {})); // never answers
    history.replaceState(null, '', '#/pair/246810');
    mounted = mount(App, { target: document.body });
    flushSync();
    expect(location.hash).toBe('#/');
  });

  it('takes it out while offline too, and fills Pair once unpaired', async () => {
    h.getMe.mockResolvedValueOnce({ ok: false, kind: 'offline', reason: 'down' });
    history.replaceState(null, '', '#/pair/246810');
    mounted = mount(App, { target: document.body });
    await settle();
    expect(location.hash).toBe('#/');
    expect(codeInput()).toBeNull();

    h.getMe.mockResolvedValueOnce({ ok: false, kind: 'unauthorized', reason: '' });
    document.querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    expect(codeInput()?.value).toBe('246810');
  });

  it('refills an open Pair when a new link only changes the hash', async () => {
    h.getMe.mockResolvedValue({ ok: false, kind: 'unauthorized', reason: '' });
    mounted = mount(App, { target: document.body });
    await settle();
    expect(codeInput()?.value).toBe('');

    location.hash = '#/pair/135790';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    flushSync();
    expect(location.hash).toBe('#/');
    expect(codeInput()?.value).toBe('135790');
  });

  it('drops the code for an already paired user', async () => {
    h.getMe.mockResolvedValue({ ok: true, data: { id: 'd', name: '폰', push: false } });
    history.replaceState(null, '', '#/pair/246810');
    mounted = mount(App, { target: document.body });
    await settle();
    expect(location.hash).toBe('#/');
    expect(codeInput()).toBeNull();

    location.hash = '#/pair/111111';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    flushSync();
    expect(location.hash).toBe('#/');
    expect(codeInput()).toBeNull();
  });
});

function offerInstall(): { prompt: ReturnType<typeof vi.fn> } {
  const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
    prompt: ReturnType<typeof vi.fn>;
    userChoice: Promise<unknown>;
  };
  e.prompt = vi.fn(async () => {});
  e.userChoice = Promise.resolve({ outcome: 'accepted' });
  window.dispatchEvent(e);
  return e;
}

const bar = (): HTMLElement | null => document.querySelector('.install-bar');
const barButton = (label: string): HTMLButtonElement | undefined =>
  [...(bar()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);

describe('App live list', () => {
  it('retries the list connection at once when the network comes back', async () => {
    h.getMe.mockResolvedValue({ ok: true, data: { id: 'd', name: '폰', push: false } });
    mounted = mount(App, { target: document.body });
    await settle();
    expect(h.poke).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    expect(h.poke).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('visibilitychange')); // jsdom: visible
    expect(h.poke).toHaveBeenCalledTimes(2);
    unmount(mounted);
    mounted = null;
    window.dispatchEvent(new Event('online'));
    expect(h.poke).toHaveBeenCalledTimes(2);
  });
});

describe('App install bar', () => {
  it('shows on the pairing screen as soon as the browser offers it; 설치 opens the dialog once', async () => {
    h.getMe.mockResolvedValue({ ok: false, kind: 'unauthorized', reason: '' });
    mounted = mount(App, { target: document.body });
    await settle();
    expect(bar()).toBeNull(); // jsdom is no Chromium: nothing to point at yet

    const e = offerInstall();
    flushSync();
    expect(bar()).not.toBeNull();
    barButton('설치')!.click();
    await settle();
    await settle();
    expect(e.prompt).toHaveBeenCalledTimes(1);
    expect(bar()?.textContent).toContain('설치했습니다');
  });

  it('shows above the tab list once paired', async () => {
    h.getMe.mockResolvedValue({ ok: true, data: { id: 'd', name: 'PC', push: true } });
    offerInstall();
    mounted = mount(App, { target: document.body });
    await settle();
    expect(document.querySelector('.side .install-bar')).not.toBeNull();
  });

  it('stays closed after ✕, also on the next visit', async () => {
    h.getMe.mockResolvedValue({ ok: false, kind: 'unauthorized', reason: '' });
    offerInstall();
    mounted = mount(App, { target: document.body });
    await settle();
    barButton('설치 안내 닫기')!.click();
    flushSync();
    expect(bar()).toBeNull();

    unmount(mounted);
    mounted = mount(App, { target: document.body });
    await settle();
    expect(bar()).toBeNull();
  });

  it('goes once the browser moves this page into the app window (right after an install)', async () => {
    const before = window.matchMedia;
    let app = false;
    const changeListeners: (() => void)[] = [];
    window.matchMedia = ((q: string) => ({
      get matches() { return app && q === '(display-mode: standalone)'; },
      addEventListener(_t: string, cb: () => void) { changeListeners.push(cb); },
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      h.getMe.mockResolvedValue({ ok: false, kind: 'unauthorized', reason: '' });
      offerInstall();
      mounted = mount(App, { target: document.body });
      await settle();
      barButton('설치')!.click();
      await settle();
      await settle();
      expect(bar()?.textContent).toContain('설치했습니다');

      app = true;
      for (const cb of changeListeners) cb();
      flushSync();
      expect(bar()).toBeNull();
    } finally {
      window.matchMedia = before;
    }
  });

  it('never shows inside the installed app', async () => {
    const before = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q === '(display-mode: standalone)',
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      h.getMe.mockResolvedValue({ ok: false, kind: 'unauthorized', reason: '' });
      offerInstall();
      mounted = mount(App, { target: document.body });
      await settle();
      expect(bar()).toBeNull();
    } finally {
      window.matchMedia = before;
    }
  });
});
