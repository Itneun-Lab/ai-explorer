import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canInstall, closeInstallBar, install, installBarClosed, installedThisVisit, installPlace, isStandalone,
  onInstallChange, resetInstall, watchInstall,
} from './install';

function offer(outcome: 'accepted' | 'dismissed'): Event & { prompt: ReturnType<typeof vi.fn> } {
  const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & { prompt: ReturnType<typeof vi.fn>; userChoice: Promise<unknown> };
  e.prompt = vi.fn(async () => {});
  e.userChoice = Promise.resolve({ outcome });
  return e;
}

afterEach(() => resetInstall());

describe('install', () => {
  it('keeps the offer (no mini-infobar) and shows the dialog once on request', async () => {
    const w = new EventTarget();
    watchInstall(w as unknown as Window);
    const seen = vi.fn();
    onInstallChange(seen);
    expect(canInstall()).toBe(false);
    const e = offer('accepted');
    w.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(canInstall()).toBe(true);
    expect(await install()).toBe(true);
    expect(e.prompt).toHaveBeenCalledTimes(1);
    expect(canInstall()).toBe(false); // the event works once
    expect(await install()).toBe(false);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('a dismissed dialog is false; installing another way drops the offer', async () => {
    const w = new EventTarget();
    watchInstall(w as unknown as Window);
    w.dispatchEvent(offer('dismissed'));
    expect(await install()).toBe(false);
    w.dispatchEvent(offer('accepted'));
    w.dispatchEvent(new Event('appinstalled'));
    expect(canInstall()).toBe(false);
  });
});

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const EDGE_WIN = CHROME_WIN + ' Edg/131.0.0.0';
const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CHROME_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1';
const FIREFOX_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

describe('installPlace', () => {
  it('Chromium on a secure page: PC or Android', () => {
    expect(installPlace(CHROME_WIN)).toBe('pc');
    expect(installPlace(EDGE_WIN)).toBe('pc');
    expect(installPlace(CHROME_ANDROID, 5)).toBe('android');
  });

  it('none on iOS, Firefox, Safari or a plain http page', () => {
    expect(installPlace(CHROME_IOS, 5)).toBeNull();
    expect(installPlace(FIREFOX_WIN)).toBeNull();
    expect(installPlace(SAFARI_MAC)).toBeNull();
    expect(installPlace(CHROME_WIN, 0, false)).toBeNull();
  });
});

describe('isStandalone', () => {
  const fakeWindow = (modes: string[], standalone?: boolean): Window => ({
    navigator: { standalone } as unknown as Navigator,
    matchMedia: (q: string) => ({ matches: modes.some((m) => q === `(display-mode: ${m})`) }),
  }) as unknown as Window;

  it('true in the app window or from the iOS home screen', () => {
    expect(isStandalone(fakeWindow(['standalone']))).toBe(true);
    expect(isStandalone(fakeWindow(['window-controls-overlay']))).toBe(true);
    expect(isStandalone(fakeWindow([], true))).toBe(true);
  });

  it('false in a browser tab', () => {
    expect(isStandalone(fakeWindow(['browser']))).toBe(false);
  });
});

describe('install bar closed', () => {
  it('is remembered on this browser', () => {
    localStorage.clear();
    expect(installBarClosed()).toBe(false);
    closeInstallBar();
    expect(installBarClosed()).toBe(true);
    localStorage.clear();
  });

  it('appinstalled marks this visit as installed', () => {
    const w = new EventTarget();
    watchInstall(w as unknown as Window);
    expect(installedThisVisit()).toBe(false);
    w.dispatchEvent(new Event('appinstalled'));
    expect(installedThisVisit()).toBe(true);
  });
});
