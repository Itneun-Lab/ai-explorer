import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { base64UrlToBytes, enablePush, pushCaveat, pushSupport, type PushBrowser, type PushEnv } from './push';

const env = (over: Partial<PushEnv> = {}): PushEnv => ({
  secure: true, hasNotification: true, hasServiceWorker: true, hasPushManager: true,
  permission: 'default', ios: false, standalone: false, ...over,
});

describe('base64UrlToBytes', () => {
  it('decodes base64url without padding', () => {
    expect([...base64UrlToBytes('AQID_-8')]).toEqual([1, 2, 3, 255, 239]);
    expect([...base64UrlToBytes('')]).toEqual([]);
  });
});

describe('pushSupport', () => {
  it('is fine on a secure page of a browser that can push', () => {
    expect(pushSupport(env())).toEqual({ ok: true });
  });

  it('asks for HTTPS on an insecure page', () => {
    expect(pushSupport(env({ secure: false }))).toEqual({ ok: false, reason: expect.stringContaining('HTTPS') });
  });

  it('tells an iPhone Safari tab to add the app to the home screen', () => {
    const r = pushSupport(env({ ios: true, hasPushManager: false }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('홈 화면에 추가');
  });

  it('says the browser cannot when push is missing', () => {
    const r = pushSupport(env({ hasPushManager: false }));
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('지원하지 않습니다') });
  });

  it('explains a blocked permission', () => {
    const r = pushSupport(env({ permission: 'denied' }));
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('차단') });
  });
});

describe('enablePush', () => {
  const sub = {
    options: { applicationServerKey: null as ArrayBuffer | null },
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint: 'https://push.example/x', keys: { p256dh: 'p', auth: 'a' } }),
  };
  let order: string[];
  let browser: PushBrowser;
  let fetchCalls: [string, RequestInit | undefined][];

  beforeEach(() => {
    order = [];
    fetchCalls = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push([url, init]);
      const body = url === '/api/push/key' ? { publicKey: 'AQID' } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    browser = {
      env: () => env(),
      requestPermission: vi.fn(async () => { order.push('permission'); return 'granted' as NotificationPermission; }),
      registration: vi.fn(async () => {
        order.push('register');
        return {
          pushManager: {
            getSubscription: async () => null,
            subscribe: vi.fn(async (o: PushSubscriptionOptionsInit) => {
              order.push(`subscribe ${[...new Uint8Array(o.applicationServerKey as ArrayBuffer)].join(',')}`);
              return sub;
            }),
          },
        };
      }),
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks permission first, then registers, subscribes with the server key and sends the subscription', async () => {
    const r = await enablePush(browser);
    expect(r).toEqual({ ok: true });
    expect(order).toEqual(['permission', 'register', 'subscribe 1,2,3']);
    const posted = fetchCalls.find(([u]) => u === '/api/push/subscribe');
    expect(JSON.parse(String(posted?.[1]?.body))).toEqual({ subscription: sub.toJSON() });
  });

  it('stops when permission is not granted', async () => {
    browser.requestPermission = vi.fn(async () => 'denied' as NotificationPermission);
    const r = await enablePush(browser);
    expect(r.ok).toBe(false);
    expect(browser.registration).not.toHaveBeenCalled();
  });

  it('does not ask permission where push cannot work', async () => {
    browser.env = () => env({ secure: false });
    const r = await enablePush(browser);
    expect(r.ok).toBe(false);
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it('turns a browser error into a Korean reason', async () => {
    browser.registration = vi.fn(async () => { throw new Error('Registration failed'); });
    const r = await enablePush(browser);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/^알림 등록에 실패했습니다/) });
  });
});

describe('pushCaveat', () => {
  const chrome = 'Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  it('tells Whale on Android to use Chrome', () => {
    expect(pushCaveat(`${chrome} Whale/4.29.282.14`)).toContain('크롬');
  });
  it('says nothing for Chrome, or Whale on a PC', () => {
    expect(pushCaveat(chrome)).toBeNull();
    expect(pushCaveat('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Whale/4.29.282.14 Safari/537.36')).toBeNull();
  });
});
