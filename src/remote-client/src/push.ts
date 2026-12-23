import * as api from './api';
import { isIos } from './device';

/** What the page can do about Web Push (read once per call, so tests can fake it). */
export interface PushEnv {
  secure: boolean;
  hasNotification: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  permission: NotificationPermission | null;
  ios: boolean;
  /** Opened from the home screen (installed web app). */
  standalone: boolean;
}

export type PushResult = { ok: true } | { ok: false; reason: string };

interface SubscriptionLike {
  options?: { applicationServerKey: ArrayBuffer | null };
  unsubscribe(): Promise<boolean>;
  toJSON(): PushSubscriptionJSON;
}

interface RegistrationLike {
  pushManager: {
    getSubscription(): Promise<SubscriptionLike | null>;
    subscribe(options: PushSubscriptionOptionsInit): Promise<SubscriptionLike>;
  };
}

export interface PushBrowser {
  env(): PushEnv;
  requestPermission(): Promise<NotificationPermission>;
  /** Registers /sw.js (scope /) and resolves once it is active. */
  registration(): Promise<RegistrationLike>;
}

export function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * A browser that subscribes fine but whose notices never show: Whale on
 * Android takes the subscription (an old FCM address), the push service
 * accepts every notice (201), and nothing reaches the phone (2026-12-11, a
 * real phone; Chrome on the same phone gets them). Registration stays
 * possible; the user is told to use Chrome.
 */
export function pushCaveat(userAgent: string): string | null {
  if (/\bWhale\//.test(userAgent) && /\bAndroid\b/.test(userAgent)) {
    return '웨일 브라우저에서는 알림이 휴대폰에 오지 않습니다. 알림은 크롬에서 이 주소를 열어 받으세요';
  }
  return null;
}

export function pushSupport(e: PushEnv): PushResult {
  if (!e.secure) {
    return { ok: false, reason: 'HTTPS 주소로 열어야 알림을 받을 수 있습니다 (https://<PC 이름>.<tailnet>.ts.net)' };
  }
  if (!e.hasPushManager || !e.hasServiceWorker || !e.hasNotification) {
    if (e.ios && !e.standalone) {
      return { ok: false, reason: 'iPhone·iPad는 공유 › 홈 화면에 추가로 설치한 뒤, 홈 화면 아이콘으로 열어야 알림을 받을 수 있습니다' };
    }
    return { ok: false, reason: '이 브라우저는 알림(Web Push)을 지원하지 않습니다' };
  }
  if (e.permission === 'denied') {
    return { ok: false, reason: '알림이 차단되어 있습니다. 브라우저의 사이트 설정에서 알림을 허용한 뒤 다시 누르세요' };
  }
  return { ok: true };
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export async function enablePush(browser: PushBrowser = realBrowser()): Promise<PushResult> {
  const support = pushSupport(browser.env());
  if (!support.ok) return support;
  try {
    // First, before any other await: browsers only show the prompt while the
    // tap that started this is still fresh.
    const permission = await browser.requestPermission();
    if (permission !== 'granted') {
      return {
        ok: false,
        reason: permission === 'denied'
          ? '알림이 차단되었습니다. 브라우저의 사이트 설정에서 알림을 허용하세요'
          : '알림을 허용해야 받을 수 있습니다',
      };
    }
    const reg = await browser.registration();
    const key = await api.getPushKey();
    if (!key.ok) return { ok: false, reason: key.reason };
    const keyBytes = base64UrlToBytes(key.data);

    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub.options?.applicationServerKey, keyBytes)) {
      // Subscribed for another server key (the PC's key changed): start over.
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });

    const sent = await api.subscribePush(sub.toJSON());
    if (!sent.ok) return { ok: false, reason: sent.reason };
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error && err.message ? ` (${err.message})` : '';
    return { ok: false, reason: `알림 등록에 실패했습니다${msg}` };
  }
}

/** After 연결 끊기: drop this browser's subscription too (best effort). */
export async function forgetPush(): Promise<void> {
  try {
    if (!('serviceWorker' in navigator)) return;
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = await reg?.pushManager?.getSubscription();
    await sub?.unsubscribe();
  } catch {
    /* nothing to do */
  }
}

export function currentEnv(): PushEnv {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    secure: window.isSecureContext,
    hasNotification: 'Notification' in window,
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    permission: 'Notification' in window ? Notification.permission : null,
    ios: isIos(navigator.userAgent, navigator.maxTouchPoints),
    standalone: nav.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true,
  };
}

function realBrowser(): PushBrowser {
  return {
    env: currentEnv,
    requestPermission: () => Notification.requestPermission(),
    registration: async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      return navigator.serviceWorker.ready as Promise<RegistrationLike>;
    },
  };
}
